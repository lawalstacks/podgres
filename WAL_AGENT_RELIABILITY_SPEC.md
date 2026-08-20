# wal-agent Reliability — Diagnosis & Fix Spec

**Status**: Diagnosis complete (2026-08-01); fixes A–E + keep-alive planned, not yet implemented
**Date**: 2026-08-01
**Author**: Miiglu LTD
**Related**: [`REPLICA_SPEC.md`](./REPLICA_SPEC.md) (§8 LSN checkpoint, §9 rebuild, §10 state machine, §11 scale-to-zero), [`PER_REPLICA_QUEUE_SPEC.md`](./PER_REPLICA_QUEUE_SPEC.md), [`WS_ROUTING_SPEC.md`](./WS_ROUTING_SPEC.md)

---

## 1. Background

Fix #1 (WS DDL replication) shipped 2026-08-01 and was verified live: `CREATE TABLE` and
`ALTER TABLE` issued over a `wo` WS connection replicate to the replica via the Router DO's
`QueryInspector` → `src/replication.ts` → per-replica queue → `/wal-ddl`.

During verification of DML replication, the wal-agent feed was found **stalled**: replica
`appliedLsn` frozen at `0/38000560`, `lastHeartbeat` stale, new INSERTs (posts 34, 37)
missing on the replica while older rows (user 67, posts 35/36) arrived. This document
records the live diagnosis, maps it to gaps in `REPLICA_SPEC.md`, and defines the fix plan
(fixes A–E + keep-alive). **Decision (2026-08-01): fix all.**

---

## 2. Live Diagnosis (2026-08-01)

### 2.1 What was observed

```
replica status:    appliedLsn=0/38000560 (frozen)  lastHeartbeat=1785617611 (20:53:31 UTC, stale)
replica rows:      posts 1,2,35,36  |  missing: 34 (created 20:55) and 37 (created 21:03)
primary rows:      posts 1,2,34,35,36 (+37 after setval repair) — primary has everything
INSERTs:           POST /users → 23505 duplicate key (users_id_seq behind max(id) after restore)
```

### 2.2 wal-agent log (via `/admin/wal-debug`, POST + Bearer `ADMIN_TOKEN`)

```
21:13:26 [wal-agent] starting clientId=router-dbg-1785505572      ← TWO "starting" lines = two processes
21:13:26 [wal-agent] run error: connect to postgres: connection refused   ← PG was down (churn)
21:13:33 [wal-agent] ... FATAL: the database system is starting up (57P03)  ← restore in progress
21:13:57 [wal-agent] identified system: timeline=27 xlogpos=0/260000D8
21:13:57 [wal-agent] start replication: ERROR: replication slot
                    "replica_slot_router_dbg_1785505572" is active for PID 837 (55006)
21:13:58 [wal-agent] create slot warning: ERROR: requested WAL segment
                    0000001C0000000000000026 has already been removed (58P01)
21:13:58 [wal-agent] identified system: timeline=29 xlogpos=0/2700B370
21:13:58 [wal-agent] start replication: ERROR: replication slot ... does not exist (42704)
21:14:29 [wal-agent] streaming from slot ... (pgoutput v4, resume from slot position)   ← OK, process A
21:14:30 [wal-agent] start replication: ERROR: replication slot ... is active for PID 1576 (55006)  ← process B
21:15:30 [wal-agent] start replication: ERROR: replication slot ... is active for PID 1576 (55006)  ← loop forever
```

`kill-wal` (POST `/admin/kill-wal`) → `check: ALL_DEAD` → lazy-start relaunched ONE wal-agent →
`streaming from slot` → DML flowed again (user 68 inserted 21:18 → on replica, LSN advancing).

### 2.3 Root causes (layered)

1. **Container churn** (Sandbox eviction/cold-start): PG dies, PGDATA restored from pgBackRest
   (slots not preserved — `pg_replslot/` excluded from backup), timelines jump (27→29→45),
   old WAL segments removed (`58P01`).
2. **Two wal-agent processes** fought over one slot: the fetch hook (`PodgresSandbox.ts:222-230`)
   and provisioning both call `startWALAgent`; the `wal_agent_proc_id` read-then-act check
   (`PodgresSandbox.ts:635-641`) is racy across concurrent `fetch()` invocations → both
   spawned → loser loops forever on `55006`. `cleanupStaleSlot` cannot fix it because the
   competing PID is *alive* (it's the other wal-agent) so the dead-PID guard bails
   (`publisher.go:184-190`).
3. **No recovery path**: `55006`/`58P01`/`42704` all fall through to `run error` → reconnect
   with backoff → same failure forever. Nothing drops/recreates the slot, and nothing
   terminates a competing live backend.
4. **`cleanupStaleSlot` discards events**: on a dead PID it runs
   `pg_replication_slot_advance(slot, pg_current_wal_lsn())` (`publisher.go:192-194`),
   skipping every unconsumed WAL event — silent data loss on *any* crash, even without churn.
5. **Sequence desync after restore** (`23505`): restored backups replay table data but
   `users_id_seq`/`posts_id_seq` `last_value` lags `max(id)`; nothing repairs sequences.
   Workaround used live: `SELECT setval('users_id_seq', (SELECT max(id) FROM users), true)`.
6. **No backfill/resume**: D1 `replica_state.applied_lsn` is written by `/wal-replay`
   (`PodgresSandbox.ts:1656-1678`) but used **only for dedup**
   (`PodgresSandbox.ts:1522-1530`). Nothing resumes the publisher from it; missed events
   are permanently lost. `REPLICA_SPEC.md` §9.1–9.2 (snapshot-export slot + rebuild
   state machine) is designed but **not implemented**.

### 2.4 Why the flow is lossy today (summary)

```
sleep/evict  →  PG down, wal-agent dead, slot state lost with PGDATA
wake         →  pgbackrest --delta restore (RPO = last archived WAL, archive_timeout=30s)
             →  wal-agent creates FRESH slot at current position
             →  everything between restore-point and slot-creation is never streamed
             →  replica permanently behind, no catch-up, sequences desynced on primary
```

---

## 3. Gap Analysis vs REPLICA_SPEC.md

| Spec section | Spec says | Implemented? | Gap |
|---|---|---|---|
| §8.3 | "Do **not** advance the primary slot until the event is durably queued" | ❌ | `cleanupStaleSlot` advances dead slot to current WAL on *every* crash; standby status advances slot to *received* (not acked/queued) position |
| §9.1 | New replica via `SNAPSHOT 'export'` slot + base backup | ❌ | Not implemented at all |
| §9.2 | Automatic rebuild on slot loss/WAL-gone → `broken` → rebuild | ❌ | Not implemented; no `broken` state, no rebuild trigger |
| §10 | State machine incl. `broken`, `catchup`, `lagging` | ❌ | `status` column exists in D1 but transitions are not enforced |
| §11.1 | Paid tiers: keep replica container awake | ❌ | No keep-alive; DO sleeps, full restore on every wake |
| §11.2 | Free tier: pause-and-rebuild with last safe LSN in D1 | ❌ | Not implemented |
| §6.7/8 | Resume consumer from `replica_state.applied_lsn` | Partial | Applied LSN written + used for dedup, never to resume streaming |
| §14 | "WAL removed before apply → `broken`; rebuild" | ❌ | No such path |

---

## 4. Fix Plan (all to be implemented, then live-verified)

### Fix A — wal-agent single-instance guard

**Problem**: two processes, slot contention, permanent `55006` loop.

- `startWALAgent` (`PodgresSandbox.ts:633-665`): wrap the check-and-start in
  `this.doState.blockConcurrencyWhile(...)` so concurrent `fetch()` invocations serialize;
  also set an in-flight marker (`wal_agent_starting`) in DO storage, delete on completion,
  skip if present.
- Publisher (`wal-agent/internal/publisher/publisher.go`): on `55006` (slot active for a
  **live** PID), do **not** loop forever — if the active PID's backend is our own
  replication user, terminate it and retry StartReplication once; otherwise wait for a
  randomized backoff window before retrying (competitor should exit due to Fix A).
- Log clearly when skipping cleanup because PID is live.

### Fix B — stop discarding events in cleanupStaleSlot

**Problem**: dead-PID cleanup advances the slot to current WAL, dropping unconsumed events.

- Remove the `pg_replication_slot_advance(..., pg_current_wal_lsn())` call
  (`publisher.go:194`). Dead backend → `pg_terminate_backend(pid)` only → slot becomes
  inactive → `StartReplication(0)` resumes from `confirmed_flush_lsn` (no data loss).
- **Last-resort fallback**: if `StartReplication` fails with `58P01` (WAL segment removed —
  genuinely unrecoverable), only then advance/drop-and-recreate the slot **and** signal the
  worker to mark affected replicas `broken`/stale (see Fix E). Never silent.

### Fix C — resume from replica applied_lsn

**Problem**: D1 `applied_lsn` exists but never drives the stream position.

- New worker endpoint (or WS control message on `/wal` connect): publisher asks for the
  resume LSN before `StartReplication`.
  - Source: `SELECT MIN(applied_lsn) FROM replica_state WHERE client_id = ?` (min across
    replicas = most-behind replica defines the required retention point).
  - Publisher computes `startLsn = MAX(slot_confirmed_flush_lsn, min_replica_applied_lsn)`
    and passes it to `StartReplication` instead of `0` (`publisher.go:63`).
  - Replica-side dedup (`PodgresSandbox.ts:1522-1530`) already makes overlap harmless.
- Slot keeps a small margin behind the min applied LSN (standby status continues to use
  received position) so a queue/worker gap can never exceed one 10s window.

### Fix D — auto sequence repair after restore

**Problem**: `23505` duplicate-key on primary after every restore.

- After `restoreFromBackup` + promotion in `ensurePostgres` (`PodgresSandbox.ts:1066-1128`),
  run a repair pass on both primary **and** replica:
  ```sql
  -- per sequence owned by a table column:
  SELECT setval(pg_get_serial_sequence(quote_ident(n.nspname)||'.'||quote_ident(c.relname), a.attname),
                (SELECT max(a.attname) FROM ...), true);
  ```
  Generic implementation: iterate `pg_class s` where `s.relkind='S'`, resolve owning
  table/column via `pg_depend`, `setval` from `max()` of that column (skip empty tables).
- Wrap in try/catch — best-effort, never blocks boot.

### Fix E — stale marking + rebuild from backup

**Problem**: replica permanently behind after slot loss; nothing enters `broken`/rebuild.

- When the publisher hits the `58P01` last resort (Fix B), it POSTs a control message to the
  worker → worker sets `replica_state.status = 'broken'` for all replicas of that client.
- Replica DO gets a `/rebuild` route: run the same restore path as cold-start
  (`restoreFromBackup` + promote, `PodgresSandbox.ts:971-1163`), reset `applied_lsn` to the
  new base position, restart replicator, mark `status='catchup'` → `active` once
  `applied_lsn` catches up to the primary's current position.
- Worker triggers `/rebuild` automatically when a replica is `broken` and the primary has a
  fresh backup (route already exists: `POST /databases/:clientId/backup`).
- This implements the minimal viable version of `REPLICA_SPEC.md` §9.2 (drop old slot →
  fresh base backup → restore → stream from snapshot position). Snapshot-export slot
  (§9.1 step 1) stays a future refinement; the initial `broken`-rebuild uses the same
  pgBackRest baseline the primary itself restores from, so primary and replica converge.

### Fix F — keep-alive (pilot tier policy)

**Problem**: sleeping container → full restore per wake (slow, lossy).

- Wire a keep-alive so paid-tier primaries/replicas never sleep:
  - Worker cron (wrangler `triggers.crons`, e.g. `*/2 * * * *`) → `GET /status` on each
    active client's DO → container stays warm, PG + wal-agent stay up, no restore path.
  - Do **not** gate on keep-alive: fixes A–E must still be correct on eviction (they are).
- Keep-alive is a **frequency reduction**, not a correctness fix. Document this explicitly
  (addresses REPLICA_SPEC §11.1 "keep the replica container awake").

---

## 5. Verification Plan (per fix)

1. `npm run typecheck` clean; `npm test` (57 checks) green; add regression tests:
   - Fix A: two concurrent `startWALAgent` calls → one process (unit-level via DO test).
   - Fix B: dead-PID cleanup does NOT advance slot (publisher logic unit test in Go, if
     harness exists; else manual log verification).
   - Fix C: resume LSN endpoint returns MIN(applied_lsn); publisher passes it.
   - Fix D: after restore, `INSERT` succeeds (no 23505) without manual `setval`.
   - Fix E: kill wal-agent → drop slot manually → worker marks `broken` → `/rebuild` runs →
     replica converges (user 67/posts 35/36 restored, 34/37 recovered from new baseline).
2. Live (demo endpoints only, no crafted links):
   - Insert → replica row present, LSN advancing, heartbeat fresh.
   - DDL via `wo` WS → replica schema matches (regression for Fix #1).
   - Simulated churn (user deploys / `kill-wal`) → wal-agent recovers, no `55006` loop.
   - Sequence repair: insert after churn, no `23505`.

---

## 6. Version History

| Date | Change |
|---|---|
| 2026-08-01 | Initial spec: live diagnosis of DML stall (two wal-agents, 55006/58P01, sequence desync, no backfill); fix plan A–E + keep-alive mapped against REPLICA_SPEC gaps |

---

## 7. References

1. `REPLICA_SPEC.md` §8–§11, §14 — LSN protocol, rebuild, state machine, scale-to-zero, failure scenarios.
2. `wal-agent/internal/publisher/publisher.go` — slot lifecycle, `cleanupStaleSlot` (:169-196), `StartReplication(0)` (:63).
3. `podgres/src/do/PodgresSandbox.ts` — `startWALAgent` (:633-665), fetch hook (:222-230), `ensurePostgres` (:1066-1163), `restoreFromBackup` (:971-1031), `handleWalReplay` (:1484-1681), `/admin/wal-debug` (:380-401), `/admin/kill-wal` (:403-414).
4. `podgres/src/index.ts` — `handleWALIngest` (:78-215), per-replica queue consumer (:278-312).
5. `wal-agent/cmd/wal-agent/main.go` — reconnect loop with backoff (:36-55).
