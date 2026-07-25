-- Migration: Add read replica metadata + state tables
-- Run: wrangler d1 execute podgres-meta --file=./db/migrations/0003_replicas.sql

CREATE TABLE IF NOT EXISTS podgres_replicas (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  replica_id TEXT NOT NULL UNIQUE,
  region TEXT NOT NULL,
  tier TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'provisioning',
  mode TEXT NOT NULL DEFAULT 'read_only',
  slot_name TEXT,
  queue_name TEXT NOT NULL DEFAULT 'podgres-wal-events',
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch()),
  deleted_at INTEGER
);

CREATE TABLE IF NOT EXISTS podgres_replica_state (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  replica_id TEXT NOT NULL UNIQUE,
  applied_lsn TEXT NOT NULL DEFAULT '0/0',
  received_lsn TEXT NOT NULL DEFAULT '0/0',
  primary_client_id TEXT NOT NULL,
  last_heartbeat INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_replicas_client ON podgres_replicas(client_id);
CREATE INDEX IF NOT EXISTS idx_replicas_status ON podgres_replicas(status);
CREATE INDEX IF NOT EXISTS idx_replica_state_client ON podgres_replica_state(client_id);
CREATE INDEX IF NOT EXISTS idx_replica_state_replica ON podgres_replica_state(replica_id);
