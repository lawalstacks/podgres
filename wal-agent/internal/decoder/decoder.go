package decoder

import (
	"encoding/binary"
	"fmt"

	"github.com/jackc/pglogrepl"
)

// ChangeType is the kind of DML operation.
type ChangeType string

const (
	Insert  ChangeType = "INSERT"
	Update  ChangeType = "UPDATE"
	Delete  ChangeType = "DELETE"
	Truncate ChangeType = "TRUNCATE"
)

// Column holds a decoded column value from pgoutput text format.
type Column struct {
	Name      string      `json:"name"`
	Type      string      `json:"type"`
	Value     interface{} `json:"value"`
	Unchanged bool        `json:"unchanged,omitempty"` // true if pgoutput sent 'u' (unchanged TOAST)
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

// RelationInfo caches column metadata from pgoutput Relation messages.
type RelationInfo struct {
	Namespace string
	TableName string
	Columns   []RelationColumnInfo
}

// RelationColumnInfo holds column metadata for a relation.
type RelationColumnInfo struct {
	Name string
	OID  uint32
}

// State accumulates events across a pgoutput transaction.
type State struct {
	XID       int64
	CommitLSN string
	Events    []Event
	Relations map[uint32]*RelationInfo // OID → relation metadata
}

func NewState() *State {
	return &State{
		Relations: make(map[uint32]*RelationInfo),
	}
}

func (s *State) Reset() {
	s.XID = 0
	s.CommitLSN = ""
	s.Events = nil
}

// Parser processes pgoutput binary messages and produces transactions.
type Parser struct{}

func NewParser() *Parser { return &Parser{} }

// HandleMessage processes a single pgoutput logical replication message.
// data is the WALData extracted from CopyData (pgoutput message bytes, no WAL framing).
// Returns a Transaction when a Commit is received, nil otherwise.
func (p *Parser) HandleMessage(data []byte, state *State) (*Transaction, error) {
	firstByte := data[0]

	// Handle pgoutput streaming messages (proto_version '4') before pglogrepl.Parse
	// since pglogrepl.Parse doesn't recognize these message types.
	switch firstByte {
	case 'S': // StreamStart
		return nil, nil
	case 'E': // StreamStop
		return nil, nil
	case 'A': // StreamAbort
		state.Reset()
		return nil, nil
	case 'c': // StreamCommit — extract LSN from payload (doc: 'c' + Xid(4) + Flags(1) + CommitLSN(8) + EndLSN(8) + Timestamp(8))
		commitLSN := state.CommitLSN
		if len(data) >= 14 {
			lsn := pglogrepl.LSN(binary.BigEndian.Uint64(data[6:14]))
			commitLSN = lsn.String()
		}
		tx := Transaction{
			XID:       state.XID,
			CommitLSN: commitLSN,
			Events:    state.Events,
		}
		state.Reset()
		return &tx, nil
	}

	msg, err := pglogrepl.Parse(data)
	if err != nil {
		return nil, fmt.Errorf("pglogrepl parse: %w", err)
	}

	switch m := msg.(type) {
	case *pglogrepl.BeginMessage:
		state.Reset()
		state.XID = int64(m.Xid)

	case *pglogrepl.RelationMessage:
		info := &RelationInfo{
			Namespace: m.Namespace,
			TableName: m.RelationName,
			Columns:   make([]RelationColumnInfo, len(m.Columns)),
		}
		for i, col := range m.Columns {
			info.Columns[i] = RelationColumnInfo{
				Name: col.Name,
				OID:  col.DataType,
			}
		}
		state.Relations[m.RelationID] = info

	case *pglogrepl.InsertMessage:
		info := state.Relations[m.RelationID]
		if info == nil {
			return nil, fmt.Errorf("unknown relation OID %d", m.RelationID)
		}
		row, err := decodeTupleText(m.Tuple, info)
		if err != nil {
			return nil, fmt.Errorf("decode insert tuple: %w", err)
		}
		state.Events = append(state.Events, Event{
			Schema: info.Namespace,
			Table:  info.TableName,
			Op:     Insert,
			NewRow: row,
		})

	case *pglogrepl.UpdateMessage:
		info := state.Relations[m.RelationID]
		if info == nil {
			return nil, fmt.Errorf("unknown relation OID %d", m.RelationID)
		}
		event := Event{
			Schema: info.Namespace,
			Table:  info.TableName,
			Op:     Update,
		}
		if m.OldTuple != nil {
			oldKey, err := decodeTupleText(m.OldTuple, info)
			if err != nil {
				return nil, fmt.Errorf("decode update old tuple: %w", err)
			}
			event.OldKey = oldKey
		}
		if m.NewTuple != nil {
			newRow, err := decodeTupleText(m.NewTuple, info)
			if err != nil {
				return nil, fmt.Errorf("decode update new tuple: %w", err)
			}
			event.NewRow = newRow
		}
		// Fill unchanged TOAST columns in oldKey from newRow values
		for i := range event.OldKey {
			if event.OldKey[i].Unchanged {
				for _, nc := range event.NewRow {
					if nc.Name == event.OldKey[i].Name {
						event.OldKey[i].Value = nc.Value
						event.OldKey[i].Unchanged = false
						break
					}
				}
			}
		}
		state.Events = append(state.Events, event)

	case *pglogrepl.DeleteMessage:
		info := state.Relations[m.RelationID]
		if info == nil {
			return nil, fmt.Errorf("unknown relation OID %d", m.RelationID)
		}
		key, err := decodeTupleText(m.OldTuple, info)
		if err != nil {
			return nil, fmt.Errorf("decode delete key: %w", err)
		}
		state.Events = append(state.Events, Event{
			Schema: info.Namespace,
			Table:  info.TableName,
			Op:     Delete,
			OldKey: key,
		})

	case *pglogrepl.TruncateMessage:
		for _, relID := range m.RelationIDs {
			info := state.Relations[relID]
			if info == nil {
				return nil, fmt.Errorf("truncate: unknown relation OID %d", relID)
			}
			state.Events = append(state.Events, Event{
				Schema: info.Namespace,
				Table:  info.TableName,
				Op:     Truncate,
			})
		}

	case *pglogrepl.CommitMessage:
		tx := Transaction{
			XID:       state.XID,
			CommitLSN: state.CommitLSN,
			Events:    state.Events,
		}
		// CommitLSN is set from XLogData WALStart in the publisher
		state.Reset()
		return &tx, nil
	}

	return nil, nil
}

// decodeTupleText decodes a pgoutput text-format tuple into Columns.
func decodeTupleText(tuple *pglogrepl.TupleData, info *RelationInfo) ([]Column, error) {
	if tuple == nil {
		return nil, nil
	}
	cols := make([]Column, 0, len(tuple.Columns))
	for i, col := range tuple.Columns {
		var colName string
		if i < len(info.Columns) {
			colName = info.Columns[i].Name
		} else {
			colName = fmt.Sprintf("col%d", i)
		}

		switch col.DataType {
		case 'n': // NULL
			cols = append(cols, Column{Name: colName, Value: nil})
		case 't': // text value
			cols = append(cols, Column{Name: colName, Value: string(col.Data)})
		case 'u': // unchanged TOAST
			// Include column with Unchanged=true; value must be filled from NewTuple elsewhere
			cols = append(cols, Column{Name: colName, Value: nil, Unchanged: true})
		default:
			return nil, fmt.Errorf("unsupported tuple data type: %c", col.DataType)
		}
	}
	return cols, nil
}
