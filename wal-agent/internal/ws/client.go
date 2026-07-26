package ws

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/gorilla/websocket"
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
