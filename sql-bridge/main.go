package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

func main() {
	sql := flag.String("sql", "", "SQL to execute")
	paramsJSON := flag.String("params", "[]", "JSON array of parameters")
	file := flag.String("file", "", "Path to JSON file with {sql, params} (overrides -sql and -params)")
	db := flag.String("db", "podgres", "Database name")
	host := flag.String("host", "127.0.0.1", "Host")
	port := flag.String("port", "5433", "Port")
	user := flag.String("user", "postgres", "User")
	timeoutSec := flag.Int("timeout", 30, "Query timeout in seconds")
	flag.Parse()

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
		"postgres://%s@%s:%s/%s?sslmode=disable&connect_timeout=5",
		*user, *host, *port, *db,
	)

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

func hasMultipleStatements(s string) bool {
	if strings.HasPrefix(s, "BEGIN") || strings.HasPrefix(s, "START") {
		return true
	}
	idx := strings.LastIndex(s, ";")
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
		fieldNames := make([]string, len(fields))
		for i, fd := range fields {
			fieldNames[i] = string(fd.Name)
		}

		var allRows []map[string]any
		for rows.Next() {
			values, err := rows.Values()
			if err != nil {
				die("error: scan: %v", err)
			}
			row := make(map[string]any, len(fields))
			for i, v := range values {
				row[fieldNames[i]] = v
			}
			allRows = append(allRows, row)
		}

		out["rows"] = allRows
		out["rowCount"] = len(allRows)
		out["fields"] = fieldNames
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
