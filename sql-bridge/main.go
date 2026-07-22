package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
	"github.com/jackc/pgx/v5"
)

var upgrader = websocket.Upgrader{
	CheckOrigin: func(r *http.Request) bool { return true },
}

func main() {
	wsMode := flag.Bool("ws", false, "Run in WebSocket daemon mode")
	wsPort := flag.Int("ws-port", 5434, "WebSocket listen port")

	sql := flag.String("sql", "", "SQL to execute")
	paramsJSON := flag.String("params", "[]", "JSON array of parameters")
	file := flag.String("file", "", "Path to JSON file with {sql, params} (overrides -sql and -params)")
	db := flag.String("db", "podgres", "Database name")
	host := flag.String("host", "127.0.0.1", "Host")
	port := flag.String("port", "5433", "Port")
	user := flag.String("user", "postgres", "User")
	pass := flag.String("pass", "", "Database password")
	apiKey := flag.String("api-key", "", "Expected API key (validated from Authorization header)")
	idleTimeout := flag.Int("idle-timeout", 300, "Idle ws connection timeout in seconds")
	timeoutSec := flag.Int("timeout", 30, "Query timeout in seconds")
	flag.Parse()

	if *wsMode {
		runWS(*wsPort, *host, *port, *user, *db, *pass, *apiKey, *idleTimeout)
		return
	}

	if *file != "" {
		data, err := os.ReadFile(*file)
		if err != nil {
			die("error: read file: %v", err)
		}
		var req struct {
			SQL    string `json:"sql"`
			Params []any  `json:"params"`
		}
		if err := json.Unmarshal(data, &req); err != nil {
			die("error: parse file JSON: %v", err)
		}
		*sql = req.SQL
		*paramsJSON = "[]"
		if req.Params != nil {
			b, _ := json.Marshal(req.Params)
			*paramsJSON = string(b)
		}
	}

	if *sql == "" {
		die("error: -sql is required (or -file with {sql, params})")
	}

	var params []any
	if err := json.Unmarshal([]byte(*paramsJSON), &params); err != nil {
		die("error: invalid params JSON: %v", err)
	}

	connStr := fmt.Sprintf(
		"postgres://%s:%s@%s:%s/%s?sslmode=disable&connect_timeout=5",
		*user, *pass, *host, *port, *db,
	)

	if *pass == "" {
		connStr = fmt.Sprintf(
			"postgres://%s@%s:%s/%s?sslmode=disable&connect_timeout=5",
			*user, *host, *port, *db,
		)
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(*timeoutSec)*time.Second)
	defer cancel()

	conn, err := pgx.Connect(ctx, connStr)
	if err != nil {
		die("error: connect: %v", err)
	}
	defer conn.Close(ctx)

	query := strings.TrimSpace(*sql)
	if hasMultipleStatements(query) {
		if len(params) > 0 {
			die("error: multi-statement queries with params not supported")
		}
		execMulti(ctx, conn, query)
	} else {
		execSingle(ctx, conn, query, params)
	}
}

func runWS(wsPort int, dbHost, dbPort, dbUser, dbName, dbPass, apiKey string, idleTimeout int) {
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if apiKey != "" {
			auth := r.Header.Get("Authorization")
			if !strings.HasPrefix(auth, "Bearer ") || auth[len("Bearer "):] != apiKey {
				log.Printf("api key validation failed")
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			log.Printf("upgrade error: %v", err)
			return
		}
		go bridgeWS(conn, dbHost, dbPort, dbUser, dbName, dbPass, idleTimeout)
	})

	addr := fmt.Sprintf(":%d", wsPort)
	log.Printf("sql-bridge ws mode listening on %s (backend=%s:%s user=%s db=%s)", addr, dbHost, dbPort, dbUser, dbName)

	srv := &http.Server{Addr: addr}
	go func() {
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Printf("serve error: %v", err)
		}
	}()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig
	log.Println("shutting down ws bridge")
	srv.Shutdown(context.Background())
}

func bridgeWS(ws *websocket.Conn, dbHost, dbPort, dbUser, dbName, dbPass string, idleTimeout int) {
	defer ws.Close()

	addr := net.JoinHostPort(dbHost, dbPort)
	tcpConn, err := net.DialTimeout("tcp", addr, 10*time.Second)
	if err != nil {
		log.Printf("tcp dial %s: %v", addr, err)
		msg := websocket.FormatCloseMessage(websocket.CloseInternalServerErr, "connect failed")
		ws.WriteMessage(websocket.CloseMessage, msg)
		return
	}
	defer tcpConn.Close()

	if idleTimeout > 0 {
		deadline := time.Now().Add(time.Duration(idleTimeout) * time.Second)
		tcpConn.SetDeadline(deadline)
	}

	errChan := make(chan error, 2)

	go func() {
		for {
			_, msg, err := ws.ReadMessage()
			if err != nil {
				errChan <- err
				return
			}
			if _, err := tcpConn.Write(msg); err != nil {
				errChan <- err
				return
			}
		}
	}()

	go func() {
		buf := make([]byte, 32768)
		for {
			n, err := tcpConn.Read(buf)
			if err != nil {
				errChan <- err
				return
			}
			if err := ws.WriteMessage(websocket.BinaryMessage, buf[:n]); err != nil {
				errChan <- err
				return
			}
		}
	}()

	err = <-errChan
	if err != nil && err != io.EOF {
		if websocket.IsCloseError(err, websocket.CloseNormalClosure, websocket.CloseGoingAway) {
			return
		}
		log.Printf("bridge error: %v", err)
	}
}

func hasMultipleStatements(s string) bool {
	if strings.HasPrefix(s, "BEGIN") || strings.HasPrefix(s, "START") {
		return true
	}
	idx := strings.Index(s, ";")
	if idx < 0 {
		return false
	}
	rest := strings.TrimSpace(s[idx+1:])
	return rest != ""
}

func execSingle(ctx context.Context, conn *pgx.Conn, sql string, params []any) {
	rows, err := conn.Query(ctx, sql, params...)
	if err != nil {
		die("error: query: %v", err)
	}

	out := map[string]any{}
	fields := rows.FieldDescriptions()
	if len(fields) == 0 {
		rows.Close()
		if err := rows.Err(); err != nil {
			die("error: query: %v", err)
		}
		tag := rows.CommandTag()
		if tag.Insert() || tag.Update() || tag.Delete() {
			out["command"] = tag.String()
			affected := tag.RowsAffected()
			out["affectedRows"] = affected
			out["rowCount"] = affected
		} else {
			out["command"] = tag.String()
			out["affectedRows"] = tag.RowsAffected()
		}
	} else {
		defer rows.Close()

		type fieldInfo struct {
			Name                 string `json:"name"`
			TableOID             uint32 `json:"tableOID"`
			TableAttributeNumber int16  `json:"tableAttributeNumber"`
			DataTypeOID          uint32 `json:"dataTypeOID"`
			DataTypeSize         int16  `json:"dataTypeSize"`
			TypeModifier         int32  `json:"typeModifier"`
			Format               int16  `json:"format"`
		}
		fieldInfos := make([]fieldInfo, len(fields))
		for i, fd := range fields {
			fieldInfos[i] = fieldInfo{
				Name:                 string(fd.Name),
				TableOID:             fd.TableOID,
				TableAttributeNumber: int16(fd.TableAttributeNumber),
				DataTypeOID:          fd.DataTypeOID,
				DataTypeSize:         fd.DataTypeSize,
				TypeModifier:         fd.TypeModifier,
				Format:               fd.Format,
			}
		}

		var allRows []map[string]any
		for rows.Next() {
			values, err := rows.Values()
			if err != nil {
				die("error: scan: %v", err)
			}
			row := make(map[string]any, len(fields))
			for i, v := range values {
				row[fieldInfos[i].Name] = v
			}
			allRows = append(allRows, row)
		}

		if err := rows.Err(); err != nil {
			die("error: query: %v", err)
		}

		out["rows"] = allRows
		out["rowCount"] = len(allRows)
		out["fields"] = fieldInfos
	}

	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(out); err != nil {
		die("error: encode: %v", err)
	}
}

func execMulti(ctx context.Context, conn *pgx.Conn, sql string) {
	mrr := conn.PgConn().Exec(ctx, sql)
	defer mrr.Close()

	results, err := mrr.ReadAll()
	if err != nil {
		die("error: multi-stmt: %v", err)
	}

	out := make([]map[string]any, 0, len(results))
	for _, res := range results {
		item := map[string]any{
			"command":      res.CommandTag.String(),
			"affectedRows": res.CommandTag.RowsAffected(),
		}
		if res.Err != nil {
			item["error"] = res.Err.Error()
		}
		out = append(out, item)
	}

	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(out); err != nil {
		die("error: encode: %v", err)
	}
}

func die(format string, args ...any) {
	fmt.Fprintf(os.Stderr, format+"\n", args...)
	os.Exit(1)
}
