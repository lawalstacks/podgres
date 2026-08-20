package applier

import (
	"context"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
)

type Applier struct {
	conn *pgx.Conn
}

func New(ctx context.Context, connStr string) (*Applier, error) {
	conn, err := pgx.Connect(ctx, connStr)
	if err != nil {
		return nil, fmt.Errorf("pgx connect: %w", err)
	}
	if err := conn.Ping(ctx); err != nil {
		return nil, fmt.Errorf("pgx ping: %w", err)
	}
	return &Applier{conn: conn}, nil
}

func (a *Applier) Close() {
	a.conn.Close(context.Background())
}

type Column struct {
	Name      string      `json:"name"`
	Type      string      `json:"type"`
	Value     interface{} `json:"value"`
	Unchanged bool        `json:"unchanged,omitempty"`
}

type Event struct {
	Schema string   `json:"schema"`
	Table  string   `json:"table"`
	Op     string   `json:"op"`
	OldKey []Column `json:"oldKey,omitempty"`
	NewRow []Column `json:"newRow,omitempty"`
}

type ApplyRequest struct {
	CommitLSN string  `json:"commitLsn"`
	Events    []Event `json:"events"`
}

type ApplyResult struct {
	Applied   int    `json:"applied"`
	CommitLSN string `json:"commitLsn"`
}

func (a *Applier) Apply(ctx context.Context, req ApplyRequest) (*ApplyResult, error) {
	if len(req.Events) == 0 {
		return &ApplyResult{Applied: 0, CommitLSN: req.CommitLSN}, nil
	}

	tx, err := a.conn.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("begin: %w", err)
	}
	defer tx.Rollback(ctx)

	applied := 0
	for _, ev := range req.Events {
		sql := a.buildSQL(ev)
		if sql == "" {
			continue
		}
		if _, err := tx.Exec(ctx, sql); err != nil {
			// Fail fast: in PostgreSQL any statement error aborts the whole
			// transaction, so swallowing and continuing poisons every later
			// statement and COMMIT returns "commit unexpectedly resulted in
			// rollback" — the publisher then re-sends the same batch forever.
			return nil, fmt.Errorf("exec: %w (sql=%s)", err, sql)
		}
		applied++
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("commit: %w", err)
	}

	return &ApplyResult{Applied: applied, CommitLSN: req.CommitLSN}, nil
}

func (a *Applier) buildSQL(ev Event) string {
	table := fmt.Sprintf("%s.%s", ev.Schema, ev.Table)

	switch ev.Op {
	case "INSERT":
		if len(ev.NewRow) == 0 {
			return ""
		}
		cols := make([]string, len(ev.NewRow))
		vals := make([]string, len(ev.NewRow))
		for i, c := range ev.NewRow {
			cols[i] = fmt.Sprintf(`"%s"`, c.Name)
			vals[i] = escapeValue(c.Value)
		}
		// Idempotent apply: after a restore the replica's data already contains
		// rows whose WAL is replayed again — ON CONFLICT DO NOTHING turns the
		// resulting duplicate-key (23505) into a no-op instead of aborting the
		// batch and looping the publisher forever.
		return fmt.Sprintf(`INSERT INTO %s (%s) VALUES (%s) ON CONFLICT DO NOTHING`,
			table, strings.Join(cols, ", "), strings.Join(vals, ", "))

	case "UPDATE":
		if len(ev.NewRow) == 0 || len(ev.OldKey) == 0 {
			return ""
		}
		setClauses := make([]string, len(ev.NewRow))
		for i, c := range ev.NewRow {
			setClauses[i] = fmt.Sprintf(`"%s" = %s`, c.Name, escapeValue(c.Value))
		}
		whereClauses := make([]string, len(ev.OldKey))
		for i, c := range ev.OldKey {
			whereClauses[i] = escapeWhere(c)
		}
		return fmt.Sprintf(`UPDATE %s SET %s WHERE %s`,
			table, strings.Join(setClauses, ", "), strings.Join(whereClauses, " AND "))

	case "DELETE":
		if len(ev.OldKey) == 0 {
			return ""
		}
		// Skip unchanged TOAST columns from WHERE — we don't have their values
		var whereClauses []string
		for _, c := range ev.OldKey {
			if c.Unchanged {
				continue
			}
			whereClauses = append(whereClauses, escapeWhere(c))
		}
		if len(whereClauses) == 0 {
			return ""
		}
		return fmt.Sprintf(`DELETE FROM %s WHERE %s`,
			table, strings.Join(whereClauses, " AND "))

	case "TRUNCATE":
		return fmt.Sprintf(`TRUNCATE TABLE %s`, table)

	default:
		return ""
	}
}

func escapeValue(v interface{}) string {
	if v == nil {
		return "NULL"
	}
	switch val := v.(type) {
	case float64:
		return fmt.Sprintf("%g", val)
	case int:
		return fmt.Sprintf("%d", val)
	case int64:
		return fmt.Sprintf("%d", val)
	case bool:
		if val {
			return "TRUE"
		}
		return "FALSE"
	case string:
		escaped := strings.ReplaceAll(val, "'", "''")
		escaped = strings.ReplaceAll(escaped, "\\", "\\\\")
		return fmt.Sprintf("'%s'", escaped)
	default:
		escaped := strings.ReplaceAll(fmt.Sprintf("%v", val), "'", "''")
		escaped = strings.ReplaceAll(escaped, "\\", "\\\\")
		return fmt.Sprintf("'%s'", escaped)
	}
}

func escapeWhere(c Column) string {
	if c.Value == nil {
		return fmt.Sprintf(`"%s" IS NULL`, c.Name)
	}
	return fmt.Sprintf(`"%s" = %s`, c.Name, escapeValue(c.Value))
}
