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

	// Clean up stale slot held by a dead backend (e.g. after wal-agent crash + restart)
	p.cleanupStaleSlot(ctx, p.cfg.PGConnStr, slotName)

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

	// Pass LSN 0 so PG uses the slot's confirmed_flush_lsn — resumes from last ack, no data loss
	err = pglogrepl.StartReplication(ctx, conn, slotName, 0, pglogrepl.StartReplicationOptions{
		PluginArgs: []string{
			"proto_version '4'",
			"publication_names '" + p.cfg.Publication + "'",
			"streaming 'on'",
		},
	})
	if err != nil {
		return fmt.Errorf("start replication: %w", err)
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
			log.Printf("[wal-agent] postgres error: %s", errMsg.Message)
			continue
		}

		msg, ok := rawMsg.(*pgproto3.CopyData)
		if !ok {
			log.Printf("[wal-agent] unexpected message type: %T", rawMsg)
			continue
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

	log.Printf("[wal-agent] slot %s held by dead PID %d, cleaning up", slotName, *activePid)
	pgxCtx.Exec(ctx, fmt.Sprintf("SELECT pg_terminate_backend(%d)", *activePid))
	pgxCtx.Exec(ctx, fmt.Sprintf("SELECT pg_replication_slot_advance('%s', pg_current_wal_lsn())", slotName))
	log.Printf("[wal-agent] slot %s advanced to current WAL position", slotName)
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
