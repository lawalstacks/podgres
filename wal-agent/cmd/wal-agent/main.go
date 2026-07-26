package main

import (
	"context"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"

	"podgres/wal-agent/internal/config"
	"podgres/wal-agent/internal/publisher"
)

func main() {
	cfg, err := config.Load()
	if err != nil {
		log.Fatalf("[wal-agent] config error: %v", err)
	}

	log.Printf("[wal-agent] starting clientId=%s worker=%s", cfg.ClientID, cfg.WorkerURL)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sigCh
		log.Println("[wal-agent] shutting down")
		cancel()
	}()

	pub := publisher.New(cfg)

	// Simple reconnect loop
	backoff := time.Second
	for {
		if err := pub.Run(ctx); err != nil {
			if ctx.Err() != nil {
				return
			}
			log.Printf("[wal-agent] run error: %v", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
			backoff *= 2
			if backoff > 60*time.Second {
				backoff = 60 * time.Second
			}
			log.Printf("[wal-agent] reconnecting in %v", backoff)
		}
	}
}
