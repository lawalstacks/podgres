-- Per-Replica Queue Support
-- Adds queue_id to podgres_replicas for tracking per-replica CF Queues.

ALTER TABLE podgres_replicas ADD COLUMN queue_id TEXT;

-- Existing replicas keep their existing queue_name = 'podgres-wal-events'
-- which continues routing through the shared queue consumer (fallback).
-- New replicas get queue_id set at creation time.
