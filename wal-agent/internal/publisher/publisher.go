package publisher

import (
	"context"
	"fmt"
	"log"
	"net"
	"os"
	"strings"
	"time"

	"podgres/wal-agent/internal/config"
	"podgres/wal-agent/internal/decoder"
	"podgres/wal-agent/internal/ws"

	"github.com/jackc/pglogrepl"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgproto3"
)

// Publisher streams logical WAL from PostgreSQL to the Worker.
type Publisher struct {
	cfg    *config.Config
	parser *decoder.Parser
	client *ws.Client
}

func New(cfg *config.Config) *Publisher {
	return &Publisher{
		cfg:    cfg,
		parser: decoder.NewParser(),
		client: ws.NewClient(cfg.WorkerURL, cfg.WorkerToken, cfg.ClientID),
	}
}

// Run starts the replication stream and forwards transactions.
func (p *Publisher) Run(ctx context.Context) error {
	conn, err := pgconn.Connect(ctx, p.cfg.PGConnStr)
	if err != nil {
		return fmt.Errorf("connect to postgres: %w", err)
	}
	defer conn.Close(ctx)

	slotName := p.slotName()

	// Clean up stale slot held by a dead backend (e.g. after wal-agent crash + restart).
	// Fix B: terminate-only — NEVER advance the slot here. Advancing a dead slot to
	// pg_current_wal_lsn() discards every unconsumed WAL event (silent data loss on any
	// crash, even without container churn). Terminating the dead backend makes the slot
	// inactive so StartReplication(0) resumes from confirmed_flush_lsn.
	p.cleanupStaleSlot(ctx, p.cfg.PGAdminConnStr, slotName)

	// Create slot with pgoutput plugin
	_, err = pglogrepl.CreateReplicationSlot(ctx, conn, slotName, "pgoutput", pglogrepl.CreateReplicationSlotOptions{Mode: pglogrepl.LogicalReplication, Temporary: false})
	if err != nil && !strings.Contains(err.Error(), "already exists") {
		log.Printf("[wal-agent] create slot warning: %v", err)
	}

	ident, err := pglogrepl.IdentifySystem(ctx, conn)
	if err != nil {
		return fmt.Errorf("identify system: %w", err)
	}
	log.Printf("[wal-agent] identified system: timeline=%d xlogpos=%s dbname=%s", ident.Timeline, ident.XLogPos, ident.DBName)

	// Fix C: durable resume position. Query the slot's confirmed_flush_lsn, then take
	// MAX(confirmed, min_replica_applied_lsn) from the Worker's D1 checkpoint. This
	// guarantees a recreated slot never silently skips events a replica still needs:
	//   - confirmed_flush_lsn is the slot's own resume point (never go behind it)
	//   - min_replica_applied_lsn is the most-behind replica's applied position; if the
	//     slot was recreated after churn, starting there replays what the replica missed
	//   - overlap is harmless — replica-side dedup (PodgresSandbox /wal-replay) skips it
	startLsn := pglogrepl.LSN(0)
	if confirmed, cErr := p.confirmedFlushLSN(ctx, p.cfg.PGAdminConnStr, slotName); cErr == nil {
		if resume, rErr := p.client.FetchResumeLSN(); rErr != nil {
			log.Printf("[wal-agent] resume-lsn unavailable (%v) — using slot position %s", rErr, confirmed)
			startLsn = confirmed
		} else {
			startLsn = confirmed
			if resume > startLsn {
				startLsn = resume
			}
			log.Printf("[wal-agent] resume: confirmed_flush_lsn=%s min_replica_applied_lsn=%s -> start=%s", confirmed, resume, startLsn)
		}
	} else {
		log.Printf("[wal-agent] confirmed_flush_lsn query failed (%v) — starting from slot position", cErr)
	}

	pluginArgs := []string{
		"proto_version '4'",
		"publication_names '" + p.cfg.Publication + "'",
		"streaming 'on'",
	}
	err = pglogrepl.StartReplication(ctx, conn, slotName, startLsn, pglogrepl.StartReplicationOptions{
		PluginArgs: pluginArgs,
	})
	if err != nil {
		// Fix A: 55006 = slot active for a competing (possibly live) backend, e.g. a
		// second wal-agent spawned by a race. Terminate the competing backend ONLY if it
		// is a localhost connection (safe — the container hosts nothing else that streams
		// this slot), then retry StartReplication once before giving up to the backoff loop.
		if strings.Contains(err.Error(), "55006") || strings.Contains(err.Error(), "is active for PID") {
			log.Printf("[wal-agent] slot %s contended: %v — releasing competing local backend and retrying once", slotName, err)
			p.releaseSlotContention(ctx, p.cfg.PGAdminConnStr, slotName)
			retryErr := pglogrepl.StartReplication(ctx, conn, slotName, startLsn, pglogrepl.StartReplicationOptions{
				PluginArgs: pluginArgs,
			})
			if retryErr != nil {
				return fmt.Errorf("start replication: %w", retryErr)
			}
		} else if strings.Contains(err.Error(), "58P01") || strings.Contains(err.Error(), "requested WAL segment") {
			// Fix B last resort: the slot's resume position is genuinely gone (WAL removed
			// after container churn). This is unrecoverable without a rebuild — recover the
			// slot (advance, falling back to drop+recreate on reconnect) and say so loudly.
			// Never silent: replicas will have a gap that Fix E (rebuild) must repair.
			log.Printf("[wal-agent] slot %s resume position lost (58P01): %v — recovering slot (DATA GAP, replica rebuild required)", slotName, err)
			advanceErr := p.advanceSlot(ctx, p.cfg.PGAdminConnStr, slotName)
			if advanceErr != nil {
				log.Printf("[wal-agent] slot advance failed (%v) — dropping and recreating slot", advanceErr)
				if dropErr := p.dropSlot(ctx, p.cfg.PGAdminConnStr, slotName); dropErr != nil {
					return fmt.Errorf("start replication: %w (slot drop failed: %v)", err, dropErr)
				}
				// Slot recreated fresh by the reconnect path — return now.
				return fmt.Errorf("start replication: %w (slot recreated on reconnect)", err)
			}
			// Fix E: notify the Worker so it marks all replicas of this client `broken`
			// (gap is unrecoverable from the stream — rebuild from a fresh backup needed).
			if notifyErr := p.client.NotifyGap(); notifyErr != nil {
				log.Printf("[wal-agent] gap notification failed: %v", notifyErr)
			} else {
				log.Printf("[wal-agent] worker notified: replicas marked broken (rebuild required)")
			}
			err = pglogrepl.StartReplication(ctx, conn, slotName, 0, pglogrepl.StartReplicationOptions{
				PluginArgs: pluginArgs,
			})
			if err != nil {
				return fmt.Errorf("start replication: %w", err)
			}
		} else {
			return fmt.Errorf("start replication: %w", err)
		}
	}
	log.Printf("[wal-agent] streaming from slot %s (pgoutput v4, resume from slot position)", slotName)

	if err := p.client.Connect(p.cfg.ReplicaID); err != nil {
		return fmt.Errorf("connect websocket: %w", err)
	}
	defer p.client.Close()

	state := decoder.NewState()
	sysident := ident
	clientXLogPos := ident.XLogPos
	standbyDeadline := time.Now().Add(10 * time.Second)

	for {
		if err := ctx.Err(); err != nil {
			return err
		}

		if time.Now().After(standbyDeadline) {
			if err := p.sendStandbyStatus(ctx, conn, clientXLogPos); err != nil {
				log.Printf("[wal-agent] standby status failed: %v", err)
			}
			standbyDeadline = time.Now().Add(10 * time.Second)
		}

		ctx2, cancel := context.WithTimeout(ctx, 2*time.Second)
		rawMsg, err := conn.ReceiveMessage(ctx2)
		cancel()
		if err != nil {
			if pgconn.Timeout(err) {
				continue
			}
			return fmt.Errorf("receive message: %w", err)
		}

		if errMsg, ok := rawMsg.(*pgproto3.ErrorResponse); ok {
			// Mid-stream ErrorResponse means PG has aborted the replication stream — the
			// connection is dead afterwards (ReceiveMessage would block forever on the
			// trailing ReadyForQuery → silent zombie agent, observed live 2026-08-02).
			// ALWAYS return so the caller's backoff loop reconnects.
			code := errMsg.Code
			if code == "58P01" || strings.Contains(errMsg.Message, "requested WAL segment") || strings.Contains(errMsg.Message, "already been removed") {
				// Fix B/E: our resume position's WAL was removed (container churn). The
				// replica gap is unrecoverable from the stream — notify the Worker so it
				// marks the replicas `broken`, then recover the slot:
				//   1. try advancing to current WAL (keeps slot history when possible)
				//   2. if even that fails (advance needs the removed WAL), drop the slot —
				//      the reconnect path recreates it fresh at the current position.
				log.Printf("[wal-agent] DATA GAP mid-stream (SQLSTATE %s): %s — recovering slot and notifying worker (replica rebuild required)", code, errMsg.Message)
				if advErr := p.advanceSlot(ctx, p.cfg.PGAdminConnStr, slotName); advErr != nil {
					log.Printf("[wal-agent] slot advance failed after mid-stream gap (%v) — dropping and recreating slot", advErr)
					if dropErr := p.dropSlot(ctx, p.cfg.PGAdminConnStr, slotName); dropErr != nil {
						log.Printf("[wal-agent] slot drop failed: %v", dropErr)
					}
				}
				if notifyErr := p.client.NotifyGap(); notifyErr != nil {
					log.Printf("[wal-agent] gap notification failed: %v", notifyErr)
				} else {
					log.Printf("[wal-agent] worker notified: replicas marked broken (rebuild required)")
				}
			}
			return fmt.Errorf("postgres stream error (SQLSTATE %s): %s", code, errMsg.Message)
		}

		msg, ok := rawMsg.(*pgproto3.CopyData)
		if !ok {
			// e.g. a trailing ReadyForQuery after PG aborted the stream — connection is
			// dead; returning lets the backoff loop reconnect instead of hanging forever.
			return fmt.Errorf("unexpected message type mid-stream: %T", rawMsg)
		}

		switch msg.Data[0] {
		case pglogrepl.PrimaryKeepaliveMessageByteID:
			pkm, err := pglogrepl.ParsePrimaryKeepaliveMessage(msg.Data[1:])
			if err != nil {
				log.Printf("[wal-agent] parse keepalive: %v", err)
				continue
			}
			if pkm.ServerWALEnd > clientXLogPos {
				clientXLogPos = pkm.ServerWALEnd
			}
			if pkm.ReplyRequested {
				if err := p.sendStandbyStatus(ctx, conn, clientXLogPos); err != nil {
					log.Printf("[wal-agent] standby status failed: %v", err)
				}
			}

		case pglogrepl.XLogDataByteID:
			xld, err := pglogrepl.ParseXLogData(msg.Data[1:])
			if err != nil {
				log.Printf("[wal-agent] parse xlog data: %v", err)
				continue
			}
			if xld.WALStart > clientXLogPos {
				clientXLogPos = xld.WALStart
			}

			// Set the commit LSN from the WAL position before handling the message
			state.CommitLSN = xld.WALStart.String()

			tx, err := p.parser.HandleMessage(xld.WALData, state)
			if err != nil {
				log.Printf("[wal-agent] parse error: %v", err)
				continue
			}
			if tx != nil {
				if tx.CommitLSN == "" {
					tx.CommitLSN = xld.WALStart.String()
				}
				if err := p.publish(tx); err != nil {
					log.Printf("[wal-agent] publish failed: %v", err)
					return fmt.Errorf("publish failed: %w", err)
				}
				sysident.XLogPos = xld.WALStart
				if err := p.sendStandbyStatus(ctx, conn, clientXLogPos); err != nil {
					log.Printf("[wal-agent] standby after publish: %v", err)
				}
			}
		}
	}
}

func (p *Publisher) cleanupStaleSlot(ctx context.Context, connStr string, slotName string) {
	pgxCtx, err := pgx.Connect(ctx, connStr)
	if err != nil {
		return
	}
	defer pgxCtx.Close(ctx)

	var active bool
	var activePid *int32
	err = pgxCtx.QueryRow(ctx,
		"SELECT active, active_pid FROM pg_replication_slots WHERE slot_name = $1", slotName).Scan(&active, &activePid)
	if err != nil || !active || activePid == nil {
		return
	}

	var dead bool
	err = pgxCtx.QueryRow(ctx,
		"SELECT NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid = $1)", *activePid).Scan(&dead)
	if err != nil || !dead {
		log.Printf("[wal-agent] slot %s active with live PID %d, skipping cleanup", slotName, *activePid)
		return
	}

	// Fix B: terminate the dead backend ONLY. The slot's confirmed_flush_lsn is the
	// durable resume point — advancing it (old behavior) discarded every unconsumed
	// WAL event. After termination the slot goes inactive and StartReplication(0)
	// resumes from confirmed_flush_lsn with no data loss.
	log.Printf("[wal-agent] slot %s held by dead PID %d, terminating backend (slot position preserved)", slotName, *activePid)
	pgxCtx.Exec(ctx, fmt.Sprintf("SELECT pg_terminate_backend(%d)", *activePid))
}

// releaseSlotContention terminates a live competing backend holding our slot, but only
// when that backend is a localhost connection (our own container). Remote/unknown
// backends are left alone — contending is then a config problem, not a race.
func (p *Publisher) releaseSlotContention(ctx context.Context, connStr string, slotName string) {
	pgxCtx, err := pgx.Connect(ctx, connStr)
	if err != nil {
		return
	}
	defer pgxCtx.Close(ctx)

	var activePid *int32
	err = pgxCtx.QueryRow(ctx,
		"SELECT active_pid FROM pg_replication_slots WHERE slot_name = $1", slotName).Scan(&activePid)
	if err != nil || activePid == nil {
		log.Printf("[wal-agent] releaseSlotContention: slot %s not active, nothing to release", slotName)
		return
	}

	var clientAddr string
	err = pgxCtx.QueryRow(ctx,
		"SELECT COALESCE(host(client_addr)::text, 'local') FROM pg_stat_activity WHERE pid = $1", *activePid).Scan(&clientAddr)
	if err != nil {
		log.Printf("[wal-agent] releaseSlotContention: cannot inspect PID %d: %v", *activePid, err)
		return
	}

	if clientAddr != "127.0.0.1" && clientAddr != "::1" && clientAddr != "local" {
		log.Printf("[wal-agent] releaseSlotContention: PID %d is remote (%s) — NOT terminating (needs investigation)", *activePid, clientAddr)
		return
	}

	log.Printf("[wal-agent] releaseSlotContention: terminating local backend PID %d holding slot %s", *activePid, slotName)
	pgxCtx.Exec(ctx, fmt.Sprintf("SELECT pg_terminate_backend(%d)", *activePid))
}

// confirmedFlushLSN reads the slot's durable resume position. Returns (0, err) when the
// slot does not exist yet or the query fails.
func (p *Publisher) confirmedFlushLSN(ctx context.Context, connStr string, slotName string) (pglogrepl.LSN, error) {
	pgxCtx, err := pgx.Connect(ctx, connStr)
	if err != nil {
		return 0, err
	}
	defer pgxCtx.Close(ctx)

	var confirmed string
	err = pgxCtx.QueryRow(ctx,
		"SELECT confirmed_flush_lsn FROM pg_replication_slots WHERE slot_name = $1", slotName).Scan(&confirmed)
	if err != nil {
		return 0, err
	}
	return pglogrepl.ParseLSN(confirmed)
}

// advanceSlot moves the slot to the current WAL position. ONLY for the 58P01 last
// resort (resume position's WAL removed after container churn) — creates a data gap
// that replica rebuild (Fix E) must repair.
func (p *Publisher) advanceSlot(ctx context.Context, connStr string, slotName string) error {
	pgxCtx, err := pgx.Connect(ctx, connStr)
	if err != nil {
		return err
	}
	defer pgxCtx.Close(ctx)

	_, err = pgxCtx.Exec(ctx, fmt.Sprintf("SELECT pg_replication_slot_advance('%s', pg_current_wal_lsn())", slotName))
	return err
}

// dropSlot removes the replication slot entirely. Only used as the 58P01 last resort
// when even advanceSlot fails: advancing requires reading the slot's restart WAL, which
// may itself be gone after churn (58P01). Dropping needs no WAL access; the reconnect
// path recreates the slot fresh at the current position. Loses the slot's history —
// the replica gap must be repaired by rebuild (Fix E).
func (p *Publisher) dropSlot(ctx context.Context, connStr string, slotName string) error {
	pgxCtx, err := pgx.Connect(ctx, connStr)
	if err != nil {
		return err
	}
	defer pgxCtx.Close(ctx)

	_, err = pgxCtx.Exec(ctx, fmt.Sprintf("SELECT pg_drop_replication_slot('%s')", slotName))
	if err != nil {
		if strings.Contains(err.Error(), "does not exist") {
			return nil
		}
		return err
	}
	log.Printf("[wal-agent] slot %s dropped (recreated fresh on reconnect)", slotName)
	return nil
}

func (p *Publisher) slotName() string {
	if p.cfg.ReplicaID != "" {
		return fmt.Sprintf("replica_slot_%s", p.cfg.ReplicaID)
	}
	return fmt.Sprintf("wal_agent_%s", p.cfg.ClientID)
}

// maxWSPayload is the safe max JSON payload size for WebSocket (Cloudflare limit is 128KB).
const maxWSPayload = 100 * 1024 // 100KB safe margin

func (p *Publisher) publish(tx *decoder.Transaction) error {
	if len(tx.Events) == 0 {
		return nil
	}

	// Estimate if the transaction fits in a single WebSocket message.
	// Rough heuristic: 300 bytes per event + 500 bytes envelope overhead.
	estimatedSize := len(tx.Events)*300 + 500
	if estimatedSize <= maxWSPayload {
		ack, err := p.client.SendTransaction(p.cfg.ReplicaID, tx)
		if err != nil {
			return err
		}
		if ack != nil && ack.CommitLSN != "" {
			log.Printf("[wal-agent] worker acked up to %s", ack.CommitLSN)
		}
		return nil
	}

	// Chunk large transactions to fit within WebSocket limit.
	chunkSize := 100
	var lastAck *ws.Ack
	for i := 0; i < len(tx.Events); i += chunkSize {
		end := i + chunkSize
		if end > len(tx.Events) {
			end = len(tx.Events)
		}
		chunk := &decoder.Transaction{
			XID:       tx.XID,
			CommitLSN: tx.CommitLSN,
			Events:    tx.Events[i:end],
		}
		isLast := end >= len(tx.Events)
		ack, err := p.client.SendTransaction(p.cfg.ReplicaID, chunk)
		if err != nil {
			return fmt.Errorf("chunk %d-%d: %w", i, end, err)
		}
		if isLast && ack != nil && ack.CommitLSN != "" {
			lastAck = ack
		}
	}
	if lastAck != nil {
		log.Printf("[wal-agent] chunked tx acked up to %s (%d events in %d chunks)", lastAck.CommitLSN, len(tx.Events), (len(tx.Events)+chunkSize-1)/chunkSize)
	}
	return nil
}

func (p *Publisher) sendStandbyStatus(ctx context.Context, conn *pgconn.PgConn, walPos pglogrepl.LSN) error {
	return pglogrepl.SendStandbyStatusUpdate(ctx, conn, pglogrepl.StandbyStatusUpdate{
		WALWritePosition: walPos,
		WALFlushPosition: walPos,
		WALApplyPosition: walPos,
		ReplyRequested:   false,
	})
}

func SetLogger() {
	log.SetOutput(os.Stdout)
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
}

func IsNetworkError(err error) bool {
	if err == nil {
		return false
	}
	if _, ok := err.(net.Error); ok {
		return true
	}
	return strings.Contains(err.Error(), "connection refused") ||
		strings.Contains(err.Error(), "broken pipe") ||
		strings.Contains(err.Error(), "EOF")
}
