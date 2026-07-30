package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"time"

	"github.com/fsnotify/fsnotify"

	"podgres/replicator/internal/applier"
)

const (
	watchDir = "/tmp/wal_queue"
	doneDir  = "/tmp/wal_queue/done"
)

type Batch struct {
	CommitLSN string          `json:"commitLsn"`
	Events    []applier.Event `json:"events"`
}

type Result struct {
	Applied   int    `json:"applied"`
	CommitLSN string `json:"commitLsn"`
	Error     string `json:"error,omitempty"`
}

func main() {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	log.SetPrefix("[replicator] ")
	log.SetFlags(log.Ltime)

	host := firstEnv("PGHOST", "127.0.0.1")
	port := firstEnv("PGPORT", "5433")
	user := firstEnv("PGUSER", "postgres")
	pass := os.Getenv("PGPASSWORD")
	pgdb := firstEnv("PGDATABASE", "podgres")

	if pass == "" {
		log.Fatal("PGPASSWORD is required")
	}

	connStr := fmt.Sprintf("postgres://%s:%s@%s:%s/%s", user, pass, host, port, pgdb)

	os.MkdirAll(watchDir, 0755)
	os.MkdirAll(doneDir, 0755)

	a, err := applier.New(ctx, connStr)
	if err != nil {
		log.Fatalf("connect: %v", err)
	}
	defer a.Close()
	log.Printf("connected to PG %s:%s/%s", host, port, pgdb)

	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		log.Fatalf("watcher: %v", err)
	}
	defer watcher.Close()

	if err := watcher.Add(watchDir); err != nil {
		log.Fatalf("watch %s: %v", watchDir, err)
	}

	processExistingFiles(a)

	for {
		select {
		case event, ok := <-watcher.Events:
			if !ok {
				return
			}
			if event.Op&(fsnotify.Create|fsnotify.Write) != 0 {
				if filepath.Ext(event.Name) == ".json" {
					processFile(a, event.Name)
				}
			}
		case err, ok := <-watcher.Errors:
			if !ok {
				return
			}
			log.Printf("watcher error: %v", err)
		case <-ctx.Done():
			return
		}
	}
}

func processExistingFiles(a *applier.Applier) {
	files, _ := filepath.Glob(filepath.Join(watchDir, "*.json"))
	sort.Strings(files)
	for _, f := range files {
		processFile(a, f)
	}
}

func processFile(a *applier.Applier, fpath string) {
	time.Sleep(10 * time.Millisecond)

	data, err := os.ReadFile(fpath)
	if err != nil {
		log.Printf("read error %s: %v", fpath, err)
		return
	}

	var batch Batch
	if err := json.Unmarshal(data, &batch); err != nil {
		log.Printf("parse error %s: %v", fpath, err)
		moveToDone(fpath, Result{Error: fmt.Sprintf("parse: %v", err)})
		return
	}

	if len(batch.Events) == 0 {
		moveToDone(fpath, Result{Applied: 0, CommitLSN: batch.CommitLSN})
		return
	}

	result, err := a.Apply(context.Background(), applier.ApplyRequest{
		CommitLSN: batch.CommitLSN,
		Events:    batch.Events,
	})
	if err != nil {
		log.Printf("apply error %s: %v", fpath, err)
		moveToDone(fpath, Result{Error: fmt.Sprintf("apply: %v", err)})
		return
	}

	log.Printf("applied %d/%d events commitLsn=%s", result.Applied, len(batch.Events), batch.CommitLSN)
	moveToDone(fpath, Result{Applied: result.Applied, CommitLSN: result.CommitLSN})
}

func moveToDone(src string, result Result) {
	resultJSON, _ := json.Marshal(result)
	base := filepath.Base(src)
	dst := filepath.Join(doneDir, base+".result")
	os.WriteFile(dst, resultJSON, 0644)
	os.Remove(src)
}

func firstEnv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
