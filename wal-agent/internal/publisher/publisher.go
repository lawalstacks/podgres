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
	// Connect to PG replication connection
	conn, err := pgconn.Connect(ctx, p.cfg.PGConnStr)
	if err != nil {
		return fmt.Errorf("connect to postgres: %w", err)
	}
	defer conn.Close(ctx)

	slotName := p.slotName()
	// Create slot
	_, err = pglogrepl.CreateReplicationSlot(ctx, conn, slotName, "test_decoding", pglogrepl.CreateReplicationSlotOptions{Mode: pglogrepl.LogicalReplication, Temporary: false})
	if err != nil && !strings.Contains(err.Error(), "already exists") {
		log.Printf("[wal-agent] create slot warning: %v", err)
	}

	// Identify system
	ident, err := pglogrepl.IdentifySystem(ctx, conn)
	if err != nil {
		return fmt.Errorf("identify system: %w", err)
	}
	log.Printf("[wal-agent] identified system: timeline=%d xlogpos=%s dbname=%s", ident.Timeline, ident.XLogPos, ident.DBName)

	// Start logical replication
	err = pglogrepl.StartReplication(ctx, conn, slotName, ident.XLogPos, pglogrepl.StartReplicationOptions{Mode: pglogrepl.LogicalReplication})
	if err != nil {
		return fmt.Errorf("start replication: %w", err)
	}
	log.Printf("[wal-agent] streaming from slot %s starting at %s", slotName, ident.XLogPos)

	// Connect WebSocket to Worker
	if err := p.client.Connect(p.cfg.ReplicaID); err != nil {
		return fmt.Errorf("connect websocket: %w", err)
	}
	defer p.client.Close()

	state := &decoder.State{}
	sysident := ident
	clientXLogPos := ident.XLogPos
	standbyDeadline := time.Now().Add(10 * time.Second)

	buf := make([]byte, 0, 1024)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}

		// Send periodic standby status updates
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
			log.Printf("[wal-agent] server keepalive: walEnd=%s replyRequested=%v", pkm.ServerWALEnd, pkm.ReplyRequested)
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
			// Decode the test_decoding text
			text := string(xld.WALData)
			for _, line := range splitLines(text) {
				buf = append(buf, []byte(line)...)
				if strings.HasSuffix(line, "COMMIT") || strings.HasPrefix(line, "COMMIT") {
					// test_decoding lines are single-line; keep full buffer
				}
				// If line is complete (has no dangling partial tuple), parse it
				if isCompleteLine(line) {
					tx, err := p.parser.ParseMessage(string(buf), state)
					if err != nil {
						log.Printf("[wal-agent] parse: %v", err)
					}
					buf = buf[:0]
					if tx != nil {
						if tx.CommitLSN == "" {
							tx.CommitLSN = xld.WALStart.String()
						}
						if err := p.publish(tx); err != nil {
							log.Printf("[wal-agent] publish failed: %v", err)
							return fmt.Errorf("publish failed: %w", err)
						} else {
							sysident.XLogPos = xld.WALStart
							if err := p.sendStandbyStatus(ctx, conn, clientXLogPos); err != nil {
								log.Printf("[wal-agent] standby after publish: %v", err)
							}
						}
					}
				} else {
					buf = append(buf, '\n')
				}
			}
		}
	}
}

func (p *Publisher) slotName() string {
	// Each replica gets its own slot, or a shared slot if no replica ID is given.
	if p.cfg.ReplicaID != "" {
		return fmt.Sprintf("replica_slot_%s", p.cfg.ReplicaID)
	}
	return fmt.Sprintf("wal_agent_%s", p.cfg.ClientID)
}

func (p *Publisher) publish(tx *decoder.Transaction) error {
	ack, err := p.client.SendTransaction(p.cfg.ReplicaID, tx)
	if err != nil {
		return err
	}
	if ack != nil && ack.CommitLSN != "" {
		log.Printf("[wal-agent] worker acked up to %s", ack.CommitLSN)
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

func splitLines(s string) []string {
	return strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
}

func isCompleteLine(line string) bool {
	line = strings.TrimSpace(line)
	if line == "" {
		return false
	}
	// Simple heuristic: test_decoding lines start with known prefixes.
	return strings.HasPrefix(line, "BEGIN") ||
		strings.HasPrefix(line, "COMMIT") ||
		strings.HasPrefix(line, "table ") ||
		strings.HasPrefix(line, "preparing ")
}

// SetLogger enables log output if not already configured.
func SetLogger() {
	log.SetOutput(os.Stdout)
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
}

// ValidateConnStr is a small helper to avoid exposing passwords in logs.
func redact(s string) string {
	if i := strings.Index(s, "://"); i >= 0 {
		prefix := s[:i+3]
		rest := s[i+3:]
		if at := strings.Index(rest, "@"); at >= 0 {
			return prefix + "***@" + rest[at+1:]
		}
	}
	return s
}

// ResolveLocalhost replaces 127.0.0.1 with a real IP where needed.
func ResolveLocalhost(host string) string {
	if host == "localhost" {
		return "127.0.0.1"
	}
	return host
}

// IsNetworkError returns true for transient network errors.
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
