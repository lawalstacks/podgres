# Podgres Read Replicas — Engineering Spec (Production-Grade)

**Status**: Production-grade ✅ — 53/57 production e2e passing, DDL/DML/DCL/TCL verified, per-replica queues with push consumer  
**Date**: 2026-07-25  
**Updated**: 2026-08-01 — WS DDL replication gap found + fixed (Router DO shares `src/replication.ts` with REST); DML stall diagnosed → fix plan in `WAL_AGENT_RELIABILITY_SPEC.md` (A–E + keep-alive, pending); prior: 2026-07-30 DDL direct path, per-replica queue consumer tuned, 8 bugs fixed total, production test at 53/57  
**Author**: Miiglu LTD  
**Related Phases**: Phase 6 (Read Replicas), Phase 8 (WAL CDC foundation)  
**Research companion**: `REPLICATION_RESEARCH_REPORT.md`  
**Open follow-up**: [`WAL_AGENT_RELIABILITY_SPEC.md`](./WAL_AGENT_RELIABILITY_SPEC.md) — live diagnosis + fix plan for the DML stall (two wal-agents → 55006, slot/WAL loss on restore, no backfill, sequence desync)

---

## 1. Background

Podgres currently runs a single PostgreSQL instance per customer inside a Cloudflare Container DO:

```
User / App
    ↓ PostgreSQL wire protocol over WebSocket
Worker
    ↓ WebSocket
sql-bridge (Go binary inside Container DO)
    ↓ TCP/localhost
PostgreSQL
    ↓ WAL archival
pgBackRest → R2 (podgres-archive/clients/{clientId})
```

This works for cold start, backup, and single-region workloads. As Podgres grows, customers need:

- **Low-latency reads** from a region close to their users
- **Read scaling** by offloading `SELECT` traffic from the primary
- **Deployment safety** by testing against near-real-time data copies
- **Cloud branching** by creating writable clones from production

This spec defines Podgres read replicas using **WAL-based logical replication** with a durability-first design.

---

## 2. Decision Log: Which Replication Method?

| Method | How It Works | Verdict |
|---|---|---|
| **pgBackRest R2 restore** | Primary archives WAL to R2; replica restores every 60s | ❌ Same as cold start; 60s lag; not a real replica |
| **Query interception** | Worker duplicates every write SQL to both primary and replica | ❌ Brittle: serial IDs diverge, UUIDs differ, triggers fire twice |
| **Physical streaming** | Replica streams raw WAL bytes directly from primary PG | ❌ CF Container DOs cannot accept inbound TCP from other containers |
| **WAL logical replication proxy** | Primary decodes WAL into row changes; Queue routes them to replica | ✅ Correct: source-of-truth WAL, near-zero lag, works on CF |

**Selected: WAL logical replication proxy.** This is the same pattern used by Xata, Supabase, and Neon.

---

## 3. Durability-First Design Principle

**WebSocket is the fast lane. Cloudflare Queue is the durability boundary.**

WAL events are written to Queue before delivery is considered successful. The replica records its applied LSN in D1 after each commit. If any component restarts, it resumes from the last durable checkpoint.

---

## 4. Architecture

### 4.1 High-Level Flow

```
Application / User
    ↓ same URL for reads and writes
Worker / Router
    ├── SELECT → Replica DO
    └── INSERT/UPDATE/DELETE/DDL/TRANSACTION → Primary DO

Primary DO:
    PostgreSQL (rw)
    sql-bridge (WS←→TCP) — app queries
    wal-agent (publisher) — reads logical slot
        ↓ wss://
Worker WAL Ingest Endpoint (/v1/databases/:clientId/wal)
    ↓ writes to
Cloudflare Queue (one queue per replica)
    ↓ batch pull
Queue Consumer Worker
    ↓ forwards via RPC
Replica DO:
    wal-agent (consumer) — applies events
    PostgreSQL (ro)
    sql-bridge (WS←→TCP) — app queries
```

### 4.2 Write Path

```
App → Worker → Primary DO → sql-bridge → PG primary
                ↓
            wal-agent publisher reads logical slot
                ↓
            WebSocket to Worker
                ↓
            Worker writes to Cloudflare Queue (durable)
                ↓
            Queue Consumer Worker pulls batch
                ↓
            Forward to Replica DO
                ↓
            wal-agent consumer applies transaction
                ↓
            Replica PG commits
                ↓
            Applied LSN written to D1
                ↓
            Queue batch ACKed
```

### 4.3 Read Path

```
App → Worker → classifies as read → Replica DO → sql-bridge → PG replica
```

### 4.4 Cold Start / Restart Replica

```
Replica DO boots
  → restoreFromBackup() from R2 (baseline snapshot)
  → read last applied LSN from D1
  → start wal-agent consumer
  → resume from Queue at last applied LSN
  → catch up
```

### 4.5 Role of sql-bridge vs wal-agent

| | sql-bridge | wal-agent |
|---|---|---|
| **Purpose** | Accept PG wire protocol from Worker, forward to local PG | Stream logical replication changes out of primary, apply on replica |
| **Lifespan** | Request-driven / per-connection | Long-running continuous stream |
| **Protocol** | PostgreSQL wire protocol over WebSocket | PostgreSQL logical replication (`pgoutput`) |
| **Failure mode** | Query fails → return error | Stream drops → reconnect, resume from LSN |
| **Changes for replicas** | None — runs on both primary and replica | New Go sidecar process |

Do **not** extend `sql-bridge` for WAL. A dedicated sidecar is cleaner and safer.

---

## 5. Production Bulletproofing Principles

1. **Queue is the durability boundary.** WebSocket is fast but not durable.
2. **LSN checkpoints live in D1, not container memory.** Replicas resume from durable state.
3. **Idempotent apply.** Duplicate events after reconnect must be harmless.
4. **One queue per replica.** Isolates lag, retries, dead-letter handling.
5. **Automatic rebuild.** Slot lost or WAL gone → `broken` state → rebuild.
6. **Primary lease + fencing.** Prevents split-brain during failover.
7. **Read-after-write safety.** Session pinning routes reads to primary after any write.
8. **Schema migrations orchestrated.** DDL is not captured automatically.
9. **ANALYZE on replicas.** Logical replay does not update statistics.

---

## 6. Technical Design

### 6.1 PostgreSQL Settings

Add to `generatePostgresConf()`:

```
wal_level = logical
max_replication_slots = 4
max_wal_senders = 4
max_slot_wal_keep_size = 10GB
```

`max_replication_slots = 4` allows:
- 1 slot for read replica
- 1 slot for WAL CDC (Phase 8)
- 2 slots headroom for PITR / additional replicas

`max_slot_wal_keep_size = 10GB` protects primary disk from a lagging replica.

### 6.2 Publication

```sql
CREATE PUBLICATION podgres_replica_pub FOR ALL TABLES;
```

Default is `FOR ALL TABLES`. Selective replication can be opt-in via config.

### 6.3 Replication Slot

One named slot per replica:

```sql
SELECT pg_create_logical_replication_slot('replica_slot_<replicaId>', 'pgoutput');
```

Slots are **never temporary**. Slot name is persisted in D1.

### 6.4 wal-agent Publisher

A Go process inside the primary container connects to the local replication slot and decodes `pgoutput` messages.

```go
conn.StartReplication(ctx, pglogrepl.StartReplicationOptions{
    PluginArgs: []string{
        "proto_version '2'",
        "publication_names 'podgres_replica_pub'",
        "streaming 'on'",
    },
})
```

Events are batched by transaction and sent over WebSocket to the Worker.

### 6.5 Worker WAL Ingest Endpoint

`WebSocket /v1/databases/:clientId/wal`

**Auth:** Short-lived JWT signed with a DO/Worker shared secret. Contains `clientId`, `replicaId`, `exp`.

**Behavior:**
1. Verify JWT.
2. Write every WAL event to Cloudflare Queue immediately.
3. Send keepalive ACKs back to `wal-agent`.
4. Never block the WebSocket waiting for replica apply.

**Queue message schema:**

```json
{
  "clientId": "test-prisma",
  "replicaId": "rep-apac-001",
  "xid": 12345,
  "commitLsn": "0/1234ABCD",
  "type": "transaction",
  "events": [
    { "op": "I", "table": "users", "columns": { "id": 101, "name": "Kazeem" } },
    { "op": "U", "table": "orders", "columns": { "id": 50, "status": "shipped" } }
  ]
}
```

**Rules:**
- One pgoutput transaction must not be split across multiple Queue messages.
- Messages include LSN for ordering and idempotency.

### 6.6 Queue Consumer Worker

```
Cloudflare Queue (per replica)
    ↓ batch pull
Queue Consumer Worker
    ↓ forward via DO RPC
Replica DO wal-agent (consumer)
    ↓ apply
Replica PostgreSQL commits
    ↓
Applied LSN written to D1
    ↓
Queue batch ACKed
```

**Ack semantics:** Worker ACKs a Queue batch only after the replica returns a confirmed applied LSN.

**Dead-letter handling:** After N retries, poison messages go to a DLQ. Replica enters `broken` state.

### 6.7 wal-agent Consumer

A Go process inside the replica container:

```go
lastLSN := readLastAppliedLSNFromD1()

for event := range events {
  switch event.Op {
    case "B": beginTransaction()
    case "I": bufferInsert(event)
    case "U": bufferUpdate(event)
    case "D": bufferDelete(event)
    case "C":
      commitBufferedTransaction()
      recordAppliedLSN(event.LSN)
  }
}
```

**Consumer rules:**
- Buffer all DML inside a transaction; commit only on `Commit`/`Stream Commit`.
- Use text-format `pgoutput` initially.
- Apply idempotently with `ON CONFLICT` upserts.
- Build a relation cache keyed by OID.
- Report applied LSN to Worker after successful `COMMIT`.
- Resume from `replica_state.applied_lsn` in D1 on restart.

### 6.8 Idempotent Apply

Example for inserts:

```sql
INSERT INTO users (id, name) VALUES (101, 'Kazeem')
ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name;
```

Updates and deletes use primary-key predicates. Every replicated table must have a primary key or unique index.

---

## 7. DDL Replication and Schema Management

Native logical replication does **not** replicate DDL. Podgres uses an orchestrated migration runner.

**Flow:**
```
podgres migrate --apply
    ↓
CLI sends migration to primary DO → applies DDL
    ↓
CLI sends same migration to each replica DO → applies DDL
    ↓
Replication resumes
```

**Runtime interception (as built):** the WAL stream cannot carry DDL — the wal-agent
decoder emits DML change types only (`INSERT`/`UPDATE`/`DELETE`/`TRUNCATE`,
`wal-agent/internal/decoder/decoder.go:13`). Schema DDL issued by a client is instead
intercepted at the query layer and forwarded to every active replica's per-replica queue
(or the legacy `WAL_EVENTS_QUEUE`). This interception now happens on **both transports**:

- **REST** — `PodgresSandbox.handleQuery` (the original path; `PER_REPLICA_QUEUE_SPEC.md` §1.2).
- **WebSocket** — the Router DO (`WS_ROUTING_SPEC.md` §6.9, shipped 2026-08-01). Discovery
  from live testing: WS-issued `CREATE TABLE` never reached replicas (`42P01` on replica
  read) because interception existed only in `handleQuery`. The router now inspects
  client→primary `Q`/`P` messages with `QueryInspector` and fire-and-forget replicates DDL.

Both paths share `src/replication.ts` (`DDL_PATTERN` =
`/^\s*(CREATE|ALTER|DROP|TRUNCATE|COMMENT|GRANT|REVOKE)\b/i`, `sendDdlToReplicas`,
`replicateDdl`) so the two transports cannot drift. DDL over an `ro` WS connection is **not**
replicated (it always fails at the read-only replica, so replicating it would be wrong).

**Rules:**
- Migrations should be backward-compatible and additive.
- New nullable columns with defaults are safe.
- Non-nullable columns without defaults require replica-first application.
- Dropped columns must remain on replicas until the WAL stream no longer references them.
- Type changes require planned rebuild.

**Future:** Trigger-based DDL capture via `pg_logical_emit_message()` in `ddl_command_end`. Out of scope for Phase 1.

---

## 8. LSN Checkpoint Protocol

### 8.1 D1 Schema

```sql
CREATE TABLE replica_state (
  client_id TEXT NOT NULL,
  replica_id TEXT NOT NULL,
  slot_name TEXT,
  applied_lsn TEXT DEFAULT '0/0',
  received_lsn TEXT DEFAULT '0/0',
  status TEXT DEFAULT 'provisioning',
  primary_client_id TEXT,
  last_heartbeat INTEGER,
  created_at INTEGER,
  updated_at INTEGER,
  PRIMARY KEY (client_id, replica_id)
);
```

### 8.2 Runtime LSN Flow

```
Primary PostgreSQL
    ↓ WAL
wal-agent publisher
    ↓ commitLsn = L1
Worker WAL endpoint
    ↓ Queue
Cloudflare Queue
    ↓ batch
Queue Consumer Worker
    ↓
Replica wal-agent consumer
    ↓ applies transaction
Replica PG COMMIT
    ↓
applied_lsn = L1 written to D1
    ↓
Return L1 to Worker
    ↓
Queue batch ACKed up to L1
```

### 8.3 Rules

- Do **not** rely solely on `pg_replication_origin_progress()` for applied LSN. It is lost on rebuild.
- Do **not** advance the primary slot until the event is durably queued.
- On publisher reconnect, PostgreSQL may replay earlier messages; idempotent apply handles this.

---

## 9. Initial Sync and Rebuild

### 9.1 New Replica Creation

1. Create logical slot with `SNAPSHOT 'export'`:
   ```sql
   SELECT * FROM pg_create_logical_replication_slot('replica_slot_<id>', 'pgoutput', false, true);
   ```
2. The exported snapshot defines the consistent baseline.
3. Take a base backup to R2 using `pgBackRest` or `pg_basebackup` with the snapshot.
4. Store slot name, snapshot LSN, R2 path in D1.
5. Provision replica DO and restore from R2.
6. Start consumer at snapshot LSN.
7. Mark replica as `catchup` until lag is healthy.

### 9.2 Automatic Rebuild

Triggers for `broken` state:
- Slot dropped with unconsumed WAL.
- `pg_replication_slots.wal_status` = `lost`.
- `max_slot_wal_keep_size` exceeded.
- Schema mismatch prevents apply.
- Poison message fails repeatedly.

**Rebuild flow:**
1. Stop old wal-agent publisher.
2. Drop old slot.
3. Create fresh exported snapshot slot.
4. Take fresh base backup to R2.
5. Provision new replica DO.
6. Start new consumer from snapshot LSN.
7. Update D1 routing metadata.

---

## 10. Replication State Machine

| State | Meaning |
|---|---|
| `provisioning` | DO being created; base backup restored |
| `catchup` | Applying backlog from Queue/slot |
| `active` | Healthy; lag below threshold |
| `lagging` | Lag above warning threshold but catching up |
| `paused` | Intentionally asleep; slot dropped (free/micro tier) |
| `broken` | Slot lost / WAL missing / schema mismatch — needs rebuild |
| `reconfiguring` | Primary changed; replica being repointed |
| `promoting` | Replica being promoted to primary |

**Transitions:**
- `provisioning` → `catchup` once backup restored and consumer starts
- `catchup` → `active` after lag < 1s for 60s
- `active` → `lagging` when lag > 10s or 100 MB
- `lagging` → `broken` when recovery is infeasible
- `broken` → `provisioning` via rebuild

---

## 11. Scale-to-Zero and Serverless Replicas

Logical replication needs a live slot. A sleeping replica causes WAL accumulation and eventual slot failure.

### 11.1 Paid Tiers (starter+)

Keep the replica container awake. Compute cost applies. Replica consumer runs continuously.

### 11.2 Free / Micro Tier

Use **pause-and-rebuild**:
1. On sleep: drop slot, stop consumer, persist last safe LSN to D1.
2. On wake: rebuild from latest R2 baseline and catch up.

**Tradeoff:** multi-minute catch-up on first query after sleep. Document this clearly.

---

## 12. Failover and Promotion

### 12.1 Manual Promotion

```
POST /v1/databases/:clientId/replicas/:replicaId/promote
```

**Steps:**
1. Verify old primary is unhealthy or user requested promotion.
2. **Fence old primary** — stop writes and confirm via D1 lease.
3. Update D1: old primary → `retiring`, replica → `promoting`.
4. Stop consumer on promoted replica.
5. Set `default_transaction_read_only = off` on promoted replica.
6. Update routing: promoted replica becomes primary.
7. Alert user.
8. Rebuild old primary as replica from new primary when recovered.

### 12.2 Split-Brain Prevention

- **Primary lease in D1:** primary renews lease every N seconds.
- **D1 single source of truth:** containers reject writes if not D1-designated primary.
- **Fencing:** old primary is shut down before promotion completes.

### 12.3 Automated Failover

Manual promotion only in Phase 1. After stability is proven, add health-check-based auto-promotion of the most-caught-up replica.

---

## 13. Query Routing on Worker

> **Implementation spec**: see [`WS_ROUTING_SPEC.md`](./WS_ROUTING_SPEC.md) — the
> Router DO (PG-protocol-aware WebSocket proxy), modes, session/transaction pinning,
> multi-replica selection, and the phased rollout plan.

### 13.1 Classification Rules

```typescript
function routeQuery(sql: string, mode: 'rw' | 'ro' | 'wo'): Target {
  if (mode === 'ro') return Target.Replica;
  if (mode === 'wo') return Target.Primary;
  if (inTransaction(sql)) return Target.Primary;
  if (isDDL(sql)) return Target.Primary;
  if (isWrite(sql)) return Target.Primary;
  return Target.Replica;
}
```

### 13.2 Connection String Modes

| Mode | Connection String | Use Case |
|---|---|---|
| `rw` | `postgresql://apiKey@podgres.../test` | Default. Auto-route reads to replica, writes to primary |
| `ro` | `.../test?options=-c%20read-only` | Analytics, reporting — force replica |
| `wo` | `.../test?options=-c%20write-only` | Background workers — force primary |

### 13.3 Read-After-Write Safety

In `rw` mode, after any write on a connection, route subsequent reads to primary for a configurable window (default 1000 ms). This prevents users from seeing stale data immediately after their own writes.

### 13.4 LSN-Based Opt-In

Advanced clients can pass `min_lsn` in the connection options. The router waits or redirects until the replica has applied at least that LSN.

---

## 14. Failure Scenarios

| Scenario | Effect | Mitigation |
|---|---|---|
| Replica disconnects | Primary retains WAL via slot | Resume from last durable LSN |
| WebSocket drop from primary | Queue still holds events | wal-agent reconnects and resumes from slot |
| Replica far behind | WAL bloats primary | Alert; `max_slot_wal_keep_size` forces rebuild when needed |
| wal-agent publisher crashes | Replica stops receiving events | Auto-restart; slot remains |
| wal-agent consumer crashes | Events stay in Queue | Container restart; resume from D1 checkpoint |
| Queue Consumer Worker fails | Events retry automatically | At-least-once delivery; idempotent apply |
| Primary DO restarts | wal-agent reconnects | No data loss if slot and WAL retained |
| Replica DO restarts | Consumer reads LSN from D1 | Resumes from checkpoint |
| Slot dropped | Replica cannot resume | Enter `broken`; rebuild |
| WAL removed before apply | Slot invalid | Enter `broken`; rebuild |
| DDL only on primary | Schema mismatch | Migration runner applies to both |
| Schema mismatch event | Apply fails | Pause; mark `broken`; alert; rebuild |
| Poison message | Consumer crash-loop | DLQ; mark `broken`; investigate |
| Replica promoted to primary | Old primary becomes replica | Fence old primary; rebuild |
| Clock skew | Timestamps unreliable | Use LSN, not clock, for ordering |

---

## 15. Monitoring and Observability

### 15.1 Replica Status Endpoint

`GET /v1/databases/:clientId/replicas/:replicaId/status`

```json
{
  "replicaId": "rep-apac-001",
  "status": "active",
  "region": "apac",
  "lagBytes": 12345,
  "lagSeconds": 0.5,
  "appliedLsn": "0/1234ABCD",
  "receivedLsn": "0/1234ABCE",
  "slotActive": true,
  "walStatus": "reserved",
  "safeWalSize": 1073741824,
  "queueDepth": 0,
  "lastHeartbeat": 1784965348,
  "errorCount": 0
}
```

### 15.2 Alert Thresholds

| Level | Condition |
|---|---|
| P0 | `wal_status = lost`, slot inactive > 15 min, primary disk > 85% |
| P1 | lag > 60s or 1 GB, queue depth > 10K |
| P2 | lag > 10s or 100 MB, queue depth > 1K |
| Info | lag > 1s sustained for 5 min |

### 15.3 Metrics

- `podgres_replica_lag_bytes`
- `podgres_replica_lag_seconds`
- `podgres_replica_applied_lsn`
- `podgres_replica_received_lsn`
- `podgres_replica_queue_depth`
- `podgres_replica_conflict_count`
- `podgres_primary_slot_wal_keep_size`

---

## 16. Production Bulletproofing Checklist

### Protocol
- [ ] `wal_level = logical`
- [ ] Sized `max_replication_slots` and `max_wal_senders`
- [ ] Named, persistent, per-replica slots
- [ ] `pgoutput` protocol v2+ with `streaming=on`
- [ ] Initial sync via `SNAPSHOT 'export'`
- [ ] Durable applied LSN in D1
- [ ] Advance slot only after durable Queue write

### Resilience
- [ ] Exponential backoff reconnect in publisher and consumer
- [ ] WebSocket failures never drop the slot
- [ ] Queue is the durability boundary
- [ ] Idempotent apply with `ON CONFLICT`
- [ ] Duplicate message handling after reconnect
- [ ] Heartbeat / keepalive detection

### Consistency and Routing
- [ ] Documented eventual consistency
- [ ] Session pinning for read-after-write
- [ ] DDL and transactions routed to primary
- [ ] `ro`, `wo`, `rw` modes supported

### Operations
- [ ] Lag monitoring (bytes, seconds, slot activity, WAL status)
- [ ] WAL bloat alerts before disk full
- [ ] Automatic rebuild on slot loss
- [ ] Centralized schema migration runner
- [ ] Dead-letter queue for poison messages

### Cloudflare-Specific
- [ ] One Queue per replica
- [ ] Scale-to-zero policy per tier
- [ ] Replication state persisted in D1/R2, never container memory
- [ ] State machine exposed in API
- [ ] Primary lease and fencing for failover

---

## 17. Implementation Phases

### Phase A: Foundation (Week 1)
- [x] Add `wal_level = logical`, `max_replication_slots`, `max_wal_senders`, `max_slot_wal_keep_size`
- [x] Add `replicas` and `replica_state` tables to D1 schema
- [x] Create `POST /v1/databases/:clientId/replicas`
- [x] Create `DELETE /v1/databases/:clientId/replicas/:replicaId`
- [x] Create `GET /v1/databases/:clientId/replicas/:replicaId/status`
- [x] Implement read-only replica DO boot path

### Phase B: wal-agent Publisher (Week 2)
- [x] Create `podgres/wal-agent/` Go project
- [x] Implement logical slot reader using `pgx`
- [x] Decode `pgoutput` v2 messages to JSON events
- [x] Open outbound WebSocket from primary container to Worker
- [x] Batch by transaction and send with LSN

### Phase C: Worker WAL Ingest + Queue (Week 3)
- [x] Add `WebSocket /v1/databases/:clientId/wal` endpoint
- [x] API key auth for wal-agent (Bearer token from DO)
- [x] Write events to Cloudflare Queue immediately
- [x] Add per-replica push consumer queue handler
- [x] Forward batches to replica DO via per-replica queue + push consumer

### Phase D: wal-agent Consumer (Week 4)
- [x] Implement consumer mode (Go replicator sidecar)
- [x] Buffer per transaction and commit on Commit
- [x] Apply INSERT/UPDATE/DELETE idempotently
- [x] Build relation cache by OID
- [x] Report applied LSN to Worker; write to D1
- [x] Auto-restart and reconnect logic

### Phase E: Query Routing (Week 5)
- [x] Implement query classification
- [x] Route reads to replica, writes to primary
- [ ] Support `ro`, `wo`, `rw` modes
- [ ] Transaction detection and session pinning
- [ ] LSN-based read-your-writes opt-in

### Phase F: Hardening (Week 6)
- [x] End-to-end test: INSERT primary → visible on replica <1s (e2e-replica-full.sh, 27/27)
- [ ] Test disconnect/reconnect
- [ ] Test automatic rebuild on slot loss
- [ ] Test DDL migration orchestration
- [ ] Test manual failover/promotion
- [x] Load test: 500 rows in batch, matching counts

---

## 18. Cloud Branching Reuse

The same WAL streaming infrastructure enables cloud branching:

```
podgres branch create feature-x --from main
```

1. Create replica DO from `main`.
2. Start logical replication consumer.
3. Once caught up, detach from primary.
4. Set replica to read-write.
5. Branch diverges from `main`.

Difference from `podgres dev --branch`:
- Cloud branch is fully writable PostgreSQL, not PGlite WASM.
- Lives in a CF region.
- Can be merged back via logical replication in reverse.

---

## 19. Cost Considerations

| Component | Cost Impact |
|---|---|
| Replica DO | Compute + memory + active time |
| wal-agent CPU | Negligible |
| Worker WS | Included in DO lifecycle |
| Cloudflare Queue | Per-operation; events are small |
| Cross-region replication | No CF cross-region data transfer cost |
| Storage | Replica needs same disk as primary |

Free tier: replicas disabled or pause-and-rebuild only.

---

## 20. Competitive Position

| Provider | Read Replicas | Same-URL Auto-Routing | Edge Replicas | Open Source |
|---|---|---|---|---|
| Podgres | ✅ Planned | ✅ Planned | ✅ Via CF regions | ✅ |
| Neon | ✅ | ✅ | ⚠️ Same-region only | Partial |
| Supabase | ✅ | ✅ | ✅ Via Supavisor | ✅ |
| PlanetScale | ✅ | ❌ Manual | ✅ | ❌ |
| Xata | ✅ | ✅ | ✅ | ✅ |

---

## 21. How This Connects to Phase 8 (WAL CDC + Realtime SDK)

`wal-agent` publisher is the foundation for Phase 8:

```
Primary DO wal-agent
    │
    ├──→ Worker → Queue → Replica DO (read replica)
    │
    └──→ Worker → Queue → AI / Search / Webhook consumers (CDC)
```

Both read replicas and CDC consume from the same logical replication infrastructure.

---

## 22. Open Questions

1. **Conflict resolution:** For writable cloud branches, how do we merge divergent writes back?
2. **Free tier limits:** Zero replicas, or one pause-and-rebuild replica?
3. **Regional pricing:** Should replica compute cost match primary?
4. **Multi-replica fan-out:** One queue per replica is mandated; confirm Cloudflare Queue limits per account.

---

## 23. Version History

| Date | Change |
|---|---|---|
| 2026-07-25 | Initial spec |
| 2026-07-25 | Production bulletproofing: Queue durability, LSN protocol, state machine, failover, monitoring, rebuild |
| 2026-07-29 | Per-replica queues with push consumer (`type: "worker"`) instead of HTTP pull + alarm |
| 2026-07-29 | Fresh diff backup before replica provisioning (avoids gap between backup time and DML) |
| 2026-07-29 | Bugfix: all pgBackRest commands run as `postgres` user (not root) |
| 2026-07-29 | Bugfix: per-replica queue handler routes to replica DO using `body.replicaId` |
| 2026-07-29 | Bugfix: DDL forwarding via shared queue includes `replicaId` for correct routing |
| 2026-07-29 | e2e-replica-full.sh: 27/27 passing — DML, DDL, bulk, JOIN, LSN checkpoint |
| 2026-07-30 | DDL direct path: `handleQuery` sends DDL directly to per-replica queues, bypassing shared queue backlog |
| 2026-07-30 | Bugfix: shared queue DDL handler filters to legacy-only to prevent double-delivery |
| 2026-07-30 | Per-replica queue consumer: `batch_size: 100`, `max_wait_time_ms: 0` (match shared queue) |
| 2026-07-30 | Bugfix: `query()` JSON encoding broken for SQL with `"` chars — uses Python `json.dumps` now |
| 2026-07-30 | e2e-replica-production.sh: 53/57 — production scenario with 15 steps (transactions, complex aggregations, VIEW, JSONB, indexes, TRUNCATE, data types, batch) |
| 2026-07-30 | Identified: D1 replica routing bottleneck — `handleWALIngest` queries D1 per event. Fix: cache in DO memory post-migration |
| 2026-08-01 | WS DDL replication gap found + fixed: DDL interception was REST-only (`handleQuery`); Router DO now replicates DDL over WS via shared `src/replication.ts` (§7, WS_ROUTING_SPEC §6.9) |
| 2026-08-01 | DML stall diagnosed live (two wal-agents fighting a slot → 55006 loop; slot/WAL loss after restore; no backfill; sequence desync). Fix plan A–E + keep-alive documented in [`WAL_AGENT_RELIABILITY_SPEC.md`](./WAL_AGENT_RELIABILITY_SPEC.md) — §9.1/9.2, §10, §11.1/11.2 remain unimplemented until those fixes ship |

---

## 24. References

1. **[PostgreSQL 54.5 — Logical Streaming Replication Protocol](https://www.postgresql.org/docs/current/protocol-logical-replication.html)** — message flow, START_REPLICATION parameters (proto_version, streaming, two_phase), Begin/Commit/StreamStart/StreamStop/StreamCommit/StreamAbort lifecycle.
2. **[PostgreSQL 54.9 — Logical Replication Message Formats](https://www.postgresql.org/docs/current/protocol-logicalrep-message-formats.html)** — exact byte layout of every pgoutput message: Insert, Update, Delete, Relation, Type, Origin, Truncate, Begin, Commit, StreamStart (`'S'`), StreamStop (`'E'`), StreamCommit (`'c'`), StreamAbort (`'A'`), StreamPrepare, etc.
3. **[pglogrepl Go library](https://github.com/jackc/pglogrepl)** — Go client for the logical replication protocol. Handles Begin/Commit/Relation/Insert/Update/Delete but does **not** handle streaming messages (StreamStart, StreamStop, StreamCommit, StreamAbort). These must be intercepted before `pglogrepl.Parse()` in our decoder.
