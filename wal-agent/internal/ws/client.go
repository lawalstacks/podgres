package ws

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/jackc/pglogrepl"
)

// Client publishes WAL transactions to the Worker WebSocket ingest endpoint.
type Client struct {
	workerURL string
	token     string
	clientID  string
	conn      *websocket.Conn
	mu        sync.Mutex
	ackCh     chan Ack
}

// Ack is returned by the Worker once a batch has been durably written to Queue.
type Ack struct {
	CommitLSN string `json:"commitLsn"`
	Error   string `json:"error,omitempty"`
}

// Message is the envelope sent to the Worker.
type Message struct {
	ClientID  string      `json:"clientId"`
	ReplicaID string      `json:"replicaId,omitempty"`
	Timestamp int64       `json:"timestamp"`
	Type      string      `json:"type"`
	Payload   interface{} `json:"payload"`
}

func NewClient(workerURL, token, clientID string) *Client {
	return &Client{
		workerURL: workerURL,
		token:     token,
		clientID:  clientID,
		ackCh:     make(chan Ack, 64),
	}
}

// FetchResumeLSN (Fix C) asks the Worker for the durable resume position: the minimum
// applied_lsn across all replicas of this client (D1 replica_state). The publisher uses
// it before START_REPLICATION so a recreated slot never silently skips events the
// replicas have not applied yet. Any failure returns 0/0 + err — the publisher then
// falls back to the slot's own confirmed_flush_lsn (current behavior).
func (c *Client) FetchResumeLSN() (pglogrepl.LSN, error) {
	u, err := url.Parse(c.workerURL)
	if err != nil {
		return 0, err
	}
	u.Path = fmt.Sprintf("/v1/databases/%s/wal/resume-lsn", c.clientID)

	req, err := http.NewRequest(http.MethodGet, u.String(), nil)
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)

	httpClient := &http.Client{Timeout: 10 * time.Second}
	resp, err := httpClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("resume-lsn status %d", resp.StatusCode)
	}

	var body struct {
		ResumeLSN string `json:"resumeLsn"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return 0, err
	}
	if body.ResumeLSN == "" {
		return 0, fmt.Errorf("empty resumeLsn")
	}

	lsn, err := pglogrepl.ParseLSN(body.ResumeLSN)
	if err != nil {
		return 0, fmt.Errorf("parse resumeLsn %q: %w", body.ResumeLSN, err)
	}
	return lsn, nil
}

// NotifyGap (Fix E) tells the Worker that the primary slot's resume position was lost
// (58P01 last resort after container churn) — the replicas now have an unrecoverable
// data gap and must be marked `broken` and rebuilt from a fresh backup.
func (c *Client) NotifyGap() error {
	u, err := url.Parse(c.workerURL)
	if err != nil {
		return err
	}
	u.Path = fmt.Sprintf("/v1/databases/%s/wal/gap", c.clientID)

	req, err := http.NewRequest(http.MethodPost, u.String(), nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)

	httpClient := &http.Client{Timeout: 10 * time.Second}
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("gap notify status %d", resp.StatusCode)
	}
	return nil
}

// Connect opens the WebSocket and starts the ack reader.
func (c *Client) Connect(replicaID string) error {
	u, err := url.Parse(c.workerURL)
	if err != nil {
		return err
	}
	if u.Scheme == "https" {
		u.Scheme = "wss"
	} else {
		u.Scheme = "ws"
	}
	u.Path = fmt.Sprintf("/v1/databases/%s/wal", c.clientID)
	if replicaID != "" {
		q := u.Query()
		q.Set("replicaId", replicaID)
		u.RawQuery = q.Encode()
	}

	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+c.token)

	conn, _, err := websocket.DefaultDialer.Dial(u.String(), headers)
	if err != nil {
		return fmt.Errorf("dial %s: %w", u.String(), err)
	}
	c.mu.Lock()
	c.conn = conn
	c.mu.Unlock()

	go c.readAcks()
	return nil
}

// SendTransaction sends a complete transaction and blocks until an ACK or timeout.
func (c *Client) SendTransaction(replicaID string, payload interface{}) (*Ack, error) {
	msg := Message{
		ClientID:  c.clientID,
		ReplicaID: replicaID,
		Timestamp: time.Now().UnixMilli(),
		Type:      "transaction",
		Payload:   payload,
	}

	c.mu.Lock()
	conn := c.conn
	c.mu.Unlock()
	if conn == nil {
		return nil, fmt.Errorf("websocket not connected")
	}

	data, err := json.Marshal(msg)
	if err != nil {
		return nil, err
	}

	if err := conn.WriteMessage(websocket.TextMessage, data); err != nil {
		return nil, fmt.Errorf("write: %w", err)
	}

	select {
	case ack := <-c.ackCh:
		if ack.Error != "" {
			return &ack, fmt.Errorf("worker error: %s", ack.Error)
		}
		return &ack, nil
	case <-time.After(30 * time.Second):
		return nil, fmt.Errorf("ack timeout")
	}
}

// SendStandbyStatus sends a standby update with the flushed LSN.
func (c *Client) SendStandbyStatus(status interface{}) error {
	c.mu.Lock()
	conn := c.conn
	c.mu.Unlock()
	if conn == nil {
		return fmt.Errorf("websocket not connected")
	}
	data, err := json.Marshal(status)
	if err != nil {
		return err
	}
	return conn.WriteMessage(websocket.TextMessage, data)
}

func (c *Client) readAcks() {
	for {
		c.mu.Lock()
		conn := c.conn
		c.mu.Unlock()
		if conn == nil {
			return
		}

		_, data, err := conn.ReadMessage()
		if err != nil {
			// Connection closed or error — exit; caller will reconnect.
			return
		}

		var ack Ack
		if err := json.Unmarshal(data, &ack); err == nil {
			select {
			case c.ackCh <- ack:
			default:
			}
		}
	}
}

// Close terminates the connection.
func (c *Client) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn != nil {
		return c.conn.Close()
	}
	return nil
}
