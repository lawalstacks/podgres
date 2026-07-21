-- Migration: Add billing tables (balances, computeHours)
-- Run: wrangler d1 execute podgres-meta --file=./db/migrations/0002_billing.sql

CREATE TABLE IF NOT EXISTS podgres_balances (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL UNIQUE,
  balance_usd REAL NOT NULL DEFAULT 0,
  total_deposited REAL NOT NULL DEFAULT 0,
  total_spent REAL NOT NULL DEFAULT 0,
  free_hours_used INTEGER NOT NULL DEFAULT 0,
  free_hours_reset_month TEXT NOT NULL DEFAULT '',
  day_pass_active INTEGER,
  tier TEXT NOT NULL DEFAULT 'free',
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS podgres_compute_hours (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  tier TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  duration_ms INTEGER,
  cost_usd REAL,
  charged_to_balance INTEGER
);

CREATE INDEX IF NOT EXISTS idx_balances_client ON podgres_balances(client_id);
CREATE INDEX IF NOT EXISTS idx_compute_hours_client ON podgres_compute_hours(client_id);
CREATE INDEX IF NOT EXISTS idx_compute_hours_tier ON podgres_compute_hours(tier);
