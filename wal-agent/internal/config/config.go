package config

import (
	"fmt"
	"os"
)

// Config holds all runtime settings for the wal-agent sidecar.
//
// ENVIRONMENT:
//   PODGRES_CLIENT_ID     - Database clientId this sidecar is attached to.
//   PODGRES_WORKER_URL    - Base URL of the Podgres Worker, e.g. https://podgres.example.workers.dev
//   PODGRES_WORKER_TOKEN  - JWT or shared secret used to authenticate the publisher WebSocket.
//   PODGRES_REPLICA_ID    - Optional. If set, only send WAL for this replica; otherwise the
//                           Worker routes events to all replicas of this primary.
//   PGDATABASE            - Local PostgreSQL database/streamed database (default: podgres)
//   PGHOST / PGPORT       - Local PG host:port (defaults: 127.0.0.1:5433)
//   PGUSER / PGPASSWORD   - Superuser credentials for logical replication
//   WAL_PUBLICATION       - Publication name to use/create (default: podgres_replica_pub)
type Config struct {
	ClientID    string
	WorkerURL   string
	WorkerToken string
	ReplicaID   string
	PGConnStr   string
	// PGAdminConnStr is a plain (non-replication) connection string for administrative
	// queries (slot cleanup, contention release, confirmed_flush_lsn, slot advance).
	// pgx's extended query protocol is rejected on replication connections (08P01), so
	// those queries MUST NOT use PGConnStr — otherwise every helper silently no-ops.
	PGAdminConnStr string
	Publication    string
}

func Load() (*Config, error) {
	clientID := os.Getenv("PODGRES_CLIENT_ID")
	if clientID == "" {
		return nil, fmt.Errorf("PODGRES_CLIENT_ID is required")
	}

	workerURL := os.Getenv("PODGRES_WORKER_URL")
	if workerURL == "" {
		return nil, fmt.Errorf("PODGRES_WORKER_URL is required")
	}

	workerToken := os.Getenv("PODGRES_WORKER_TOKEN")
	if workerToken == "" {
		return nil, fmt.Errorf("PODGRES_WORKER_TOKEN is required")
	}

	publication := os.Getenv("WAL_PUBLICATION")
	if publication == "" {
		publication = "podgres_replica_pub"
	}

	host := first(os.Getenv("PGHOST"), "127.0.0.1")
	port := first(os.Getenv("PGPORT"), "5433")
	user := first(os.Getenv("PGUSER"), "postgres")
	pass := os.Getenv("PGPASSWORD")
	postgresDB := first(os.Getenv("PGDATABASE"), "podgres")

	connStr := fmt.Sprintf("postgres://%s:%s@%s:%s/%s?replication=database", user, pass, host, port, postgresDB)
	// Plain connection for admin queries (slot cleanup, advance, confirmed_flush_lsn).
	// Replication connections reject extended-protocol SQL (08P01), so these queries
	// must never run on PGConnStr.
	adminConnStr := fmt.Sprintf("postgres://%s:%s@%s:%s/%s", user, pass, host, port, postgresDB)

	return &Config{
		ClientID:       clientID,
		WorkerURL:      workerURL,
		WorkerToken:    workerToken,
		ReplicaID:      os.Getenv("PODGRES_REPLICA_ID"),
		PGConnStr:      connStr,
		PGAdminConnStr: adminConnStr,
		Publication:    publication,
	}, nil
}

func first(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}
