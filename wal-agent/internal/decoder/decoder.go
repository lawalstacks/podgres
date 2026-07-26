package decoder

import (
	"fmt"
	"regexp"
	"strings"
)

// ChangeType is the kind of DML operation.
type ChangeType string

const (
	Insert ChangeType = "INSERT"
	Update ChangeType = "UPDATE"
	Delete ChangeType = "DELETE"
)

// Column holds a decoded column value from test_decoding output.
type Column struct {
	Name  string      `json:"name"`
	Type  string      `json:"type"`
	Value interface{} `json:"value"`
}

// Event is a single row-level change.
type Event struct {
	Schema string     `json:"schema"`
	Table  string     `json:"table"`
	Op     ChangeType `json:"op"`
	OldKey []Column   `json:"oldKey,omitempty"`
	NewRow []Column   `json:"newRow,omitempty"`
}

// Transaction is a batch of events that share a transaction boundary.
type Transaction struct {
	XID      int64   `json:"xid"`
	CommitLSN string `json:"commitLsn"`
	Events   []Event `json:"events"`
}

// Parser converts test_decoding text output into structured transactions.
type Parser struct{}

func NewParser() *Parser { return &Parser{} }

var (
	beginRE  = regexp.MustCompile(`^BEGIN\s+(\d+)`)
	commitRE = regexp.MustCompile(`^COMMIT\s+(\d+)`)
	tableRE  = regexp.MustCompile(`^table\s+([^.]+)\.([^:]+):\s*(INSERT|UPDATE|DELETE):`)
)

// ParseMessage parses a single line of test_decoding output.
// It accumulates state across a transaction and returns the transaction
// when a COMMIT line is seen.
func (p *Parser) ParseMessage(line string, state *State) (*Transaction, error) {
	line = strings.TrimSpace(line)
	if line == "" {
		return nil, nil
	}

	if m := beginRE.FindStringSubmatch(line); m != nil {
		state.Reset()
		state.XID = parseInt(m[1])
		return nil, nil
	}

	if m := commitRE.FindStringSubmatch(line); m != nil {
		tx := Transaction{XID: state.XID, CommitLSN: state.CommitLSN, Events: state.Events}
		state.Reset()
		return &tx, nil
	}

	if m := tableRE.FindStringSubmatch(line); m != nil {
		op := ChangeType(m[3])
		event := Event{Schema: m[1], Table: m[2], Op: op}

		rest := tableRE.ReplaceAllString(line, "")
		rest = strings.TrimPrefix(rest, " ")

		switch op {
		case Insert:
			event.NewRow = parseColumns(rest)
		case Delete:
			event.OldKey = parseColumns(rest)
		case Update:
			oldKey, newRow := splitUpdate(rest)
			event.OldKey = parseColumns(oldKey)
			event.NewRow = parseColumns(newRow)
		}
		state.Events = append(state.Events, event)
		return nil, nil
	}

	// Unknown line — best-effort ignore
	return nil, nil
}

// State holds the transaction being accumulated.
type State struct {
	XID       int64
	CommitLSN string
	Events    []Event
}

func (s *State) Reset() {
	s.XID = 0
	s.CommitLSN = ""
	s.Events = nil
}

func splitUpdate(s string) (oldKey, newRow string) {
	oldIdx := strings.Index(s, "old-key:")
	newIdx := strings.Index(s, "new-tuple:")
	if oldIdx == -1 || newIdx == -1 {
		return "", s
	}
	return s[oldIdx+len("old-key:") : newIdx], s[newIdx+len("new-tuple:"):]
}

func parseColumns(s string) []Column {
	var cols []Column
	parts := splitColumns(s)
	for _, p := range parts {
		col := parseColumn(p)
		if col != nil {
			cols = append(cols, *col)
		}
	}
	return cols
}

// splitColumns splits a column list on top-level whitespace, respecting quoted strings.
func splitColumns(s string) []string {
	var parts []string
	var buf strings.Builder
	inQuote := false
	skip := false
	previous := ' '
	for _, ch := range s {
		if skip {
			skip = false
			continue
		}
		if ch == '\'' && previous != '\\' {
			inQuote = !inQuote
			buf.WriteRune(ch)
			previous = ch
			continue
		}
		if ch == '\\' && inQuote {
			buf.WriteRune(ch)
			previous = ch
			skip = true
			continue
		}
		if ch == ' ' && !inQuote {
			if buf.Len() > 0 {
				parts = append(parts, buf.String())
				buf.Reset()
			}
			previous = ch
			continue
		}
		buf.WriteRune(ch)
		previous = ch
	}
	if buf.Len() > 0 {
		parts = append(parts, buf.String())
	}
	return parts
}

var columnRE = regexp.MustCompile(`^([^[]+)\[([^\]]+)\]:(.*)$`)

func parseColumn(s string) *Column {
	m := columnRE.FindStringSubmatch(strings.TrimSpace(s))
	if m == nil {
		return nil
	}
	name := strings.TrimSpace(m[1])
	colType := strings.TrimSpace(m[2])
	val := strings.TrimSpace(m[3])
	return &Column{Name: name, Type: colType, Value: parseValue(val)}
}

func parseValue(v string) interface{} {
	if v == "null" {
		return nil
	}
	if len(v) >= 2 && v[0] == '\'' && v[len(v)-1] == '\'' {
		return strings.ReplaceAll(v[1:len(v)-1], "\\'", "'")
	}
	return v
}

func parseInt(s string) int64 {
	var v int64
	fmt.Sscanf(s, "%d", &v)
	return v
}
