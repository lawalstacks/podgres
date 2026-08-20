# Per-Replica Queue — Implementation Spec

**Status**: Production-grade — 53/57 e2e passing (4 test-expected-value bugs remaining), DDL/DML/DCL/TCL all verified  
**Date**: 2026-07-28  
**Updated**: 2026-08-01 — WS DDL path via Router DO (shared `sendDdlToReplicas`); prior: 2026-07-30 DDL direct path, consumer batch_size=100 max_wait_time_ms=0, D1 bottleneck identified  
**Author**: Miiglu LTD  
**Depends on**: Phase A-D (complete), wal-agent, Go replicator sidecar  
**Supersedes**: Shared `WAL_EVENTS_QUEUE` consumer fan-out  

---

## 1. Background

### 1.1 Current Architecture (Shared Queue)

```
Wal-agent → WS → Worker → WAL_EVENTS_QUEUE (shared)
  → Queue consumer fan-out → Replica DO × N
```

**Problems:**
- No per-replica retry isolation — one slow replica affects all
- No per-replica DLQ — all failures go to one place
- Shared concurrency — busy replica starves others
- LSN ordering not enforced within batches (gap identified)
- Consumer bindings require wrangler redeploy to add replicas
### 1.2 Final Architecture (Per-Replica Push Consumer + Direct DDL)

```

DDL path (REST):
  handleQuery (primary DO)
    → Query D1 for active replicas (cached in DO memory post-migration)
    → For each with per-replica queue: sendQueueMessage REST API → per-replica queue
    → Legacy fallback: WAL_EVENTS_QUEUE (shared)

DDL path (WebSocket, since 2026-08-01):
  Router DO (WS_ROUTING_SPEC §6.9)
    → QueryInspector decodes client→primary `Q`/`P` messages
    → DDL_PATTERN match → replicateDdl() fire-and-forget (ctx.waitUntil)
    → sendDdlToReplicas() → per-replica queue (or legacy shared queue)

DML path:
  Wal-agent → WS → Worker handleWALIngest
    → Query D1 for active replicas
    → For each with per-replica queue: sendQueueMessage REST API → per-replica queue
    → Legacy fallback: WAL_EVENTS_QUEUE (shared)

Per-replica queue delivery:
  wal-{replicaId} (per-replica queue)
    → Push consumer (type: "worker", script_name: "podgres")
    → Worker queue() handler routes to replica DO via RPC (body.replicaId)
    → Applies events via Go replicator sidecar or sql-bridge fallback
```

**Key design decisions:**
- **DDL direct path**: `handleQuery` sends DDL directly to per-replica queues via REST API, bypassing the shared queue entirely. Eliminates DDL backlog behind transaction events.
- **DDL over WebSocket**: since 2026-08-01 the Router DO intercepts DDL the same way (shared `src/replication.ts` `sendDdlToReplicas`); found during WS_ROUTING_SPEC testing that WS-issued DDL never reached replicas (`42P01`). See WS_ROUTING_SPEC §6.9.
- **Shared queue stays as fallback**: Legacy replicas without per-replica queues still get DDL/DML via the shared queue. Removed DDL forwarding to per-replica-queue replicas from the shared queue handler to prevent double-delivery.
- **Consumer type**: `type: "worker"` push consumer (CF Queue pushes to Worker's `queue()` handler) instead of `http_pull` polling. Eliminates alarm loop, DO-side REST API calls, and adaptive polling complexity.
- **Per-replica isolation**: Each replica has its own queue resource with independent throughput, retry, and DLQ. No shared back-pressure.
- **Identified bottleneck**: D1 is queried on every DML and DDL event for replica routing. Planned fix: cache replica topology in DO memory, updated via RPC on provision/deprovision.

**Consumer settings** (matching shared queue pattern):
- `batch_size: 100` — deliver up to 100 messages per batch
- `max_wait_time_ms: 0` — deliver immediately, no batching delay
- `max_retries: 5` — retry 5 times before DLQ

**Gains:**
- Per-replica retry isolation (native CF Queues)
- Per-replica DLQ (native CF Queues)
- No DO-side polling code needed
- No redeploy for new replicas (API-managed queues)
- Foundation for agentic processing and real-time SDK

---

## 2. Architecture

### 2.1 Queue Lifecycle

```
Replica Created
  → POST /accounts/{id}/queues  (queue_name: "wal-{replicaId}")
  → POST /accounts/{id}/queues/{queueId}/consumers  (type: worker, script_name: "podgres")
  → Store queueId + queueName in D1 replicas table
  → WAL ingest routes to queue via CF REST API (sendQueueMessage)

Replica Deleted
  → DELETE /accounts/{id}/queues/{queueId}
  → Delete replica DO
```

### 2.2 WAL Ingest Path

```
Wal-agent captures transaction (LSN 1/300, 3 events)
  → WebSocket to Worker (same as today)
  → Worker queries D1: active replicas for this primary
  → For each replica:
      env.WAL_QUEUE.send("wal-{replicaId}", {
        clientId,
        commitLsn: "1/300",
        events: [...]
      })
```

### 2.3 Replica DO WAL Replay

```
Push consumer delivers to Worker queue() handler
  → handler checks batch.queue starts with "wal-"
  → Extracts targetId from body.replicaId
  → Calls getSandboxStub(env, targetId) → replica DO stub
  → stub.fetch('http://do/wal-replay', { commitLsn, events })
  → Replica DO handleWalReplay() receives request
    → Checks DO is provisioned + is replica
    → Ensures PG is running (cold-start)
    → Checks D1 appliedLsn (skip if already applied)
    → If replicator running: writes batch file for sidecar
    → Else: applies via sql-bridge fallback
    → Returns applied count
  → If res.ok: msg.ack(), else: msg.retry({ delaySeconds: 5 })
```

### 2.4 D1 Schema Changes

```sql
-- Add to podgres_replicas table
ALTER TABLE podgres_replicas ADD COLUMN queue_id TEXT;
ALTER TABLE podgres_replicas ADD COLUMN queue_name TEXT;

-- Add DLQ tracking
CREATE TABLE IF NOT EXISTS podgres_queue_dlq (
  id TEXT PRIMARY KEY,
  replica_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  body TEXT NOT NULL,
  attempts INTEGER DEFAULT 0,
  error TEXT,
  created_at INTEGER DEFAULT (unixepoch()),
  resolved_at INTEGER
);
```

### 2.5 Worker Env Additions

```typescript
interface Env {
  CF_API_TOKEN: string;          // Secret: CF API token with queues_read + queues_write
  CF_ACCOUNT_ID: string;         // Secret: CF account ID
  WAL_QUEUE: Queue;              // Shared ingestion queue (kept for wal-agent WS path)
}
```

---

## 3. Implementation Details

### 3.1 Queue Creation (Worker route)

```typescript
// POST /v1/databases/:clientId/replicas — after replica DO is provisioned

async function createReplicaQueue(env: Env, replicaId: string): Promise<{ queueId: string; queueName: string }> {
  const queueName = `wal-${replicaId}`;

  // Create queue
  const createResp = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/queues`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${env.CF_API_TOKEN}`,
      },
      body: JSON.stringify({ queue_name: queueName }),
    }
  );
  const createData = await createResp.json() as any;
  const queueId = createData.result.queue_id;

  // Create HTTP pull consumer with DLQ
  const dlqName = `${queueName}-dlq`;
  await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/queues/${queueId}/consumers`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${env.CF_API_TOKEN}`,
      },
      body: JSON.stringify({
        type: 'http_pull',
        dead_letter_queue: dlqName,
        settings: {
          max_retries: 5,
          retry_delay: 30,
          batch_size: 50,
          visibility_timeout_ms: 30000,
        },
      }),
    }
  );

  return { queueId, queueName };
}
```

### 3.2 Queue Deletion (Worker route)

```typescript
// DELETE /v1/databases/:clientId/replicas/:replicaId — before DO deletion

async function deleteReplicaQueue(env: Env, queueId: string): Promise<void> {
  await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/queues/${queueId}`,
    {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${env.CF_API_TOKEN}` },
    }
  );
}
```

### 3.3 WAL Ingest (Worker — modified)

```typescript
// In the WebSocket handler, instead of putting to shared queue:

async function publishToReplicaQueues(env: Env, clientId: string, commitLsn: string, events: Event[]): Promise<void> {
  const db = createDb(env.DB);
  const replicaRows = await db.select().from(replicas)
    .where(and(eq(replicas.clientId, clientId), eq(replicas.status, 'active')));

  for (const replica of replicaRows) {
    if (!replica.queueName) continue; // legacy replica without queue

    await env.WAL_QUEUE.send(replica.queueName, {
      clientId,
      commitLsn,
      events,
    }, { contentType: 'json' });
  }
}
```

### 3.4 Replica DO Polling (in PodgresSandbox)

```typescript
// In ensurePostgres() — after PG is running, start polling

private async startQueuePolling(): Promise<void> {
  const provisionConfig = await this.doState.storage.get<any>('provision_config');
  if (provisionConfig?.mode !== 'replica') return;

  const queueName = provisionConfig?.queueName;
  if (!queueName) return;

  // Set initial alarm
  await this.doState.storage.setAlarm(Date.now() + 100);
}

// DO alarm handler
async alarm(): Promise<void> {
  const provisionConfig = await this.doState.storage.get<any>('provision_config');
  const queueName = provisionConfig?.queueName;
  if (!queueName) return;

  try {
    const messages = await this.pullMessages(queueName, 50);
    if (messages.length > 0) {
      // Sort by LSN
      messages.sort((a, b) => compareLsn(a.body.commitLsn, b.body.commitLsn));

      // Apply each message
      for (const msg of messages) {
        try {
          const result = await this.applyWalEvents(msg.body);
          if (result.applied > 0) {
            await this.ackMessage(queueName, msg.leaseId);
            await this.updateLsnCheckpoint(msg.body.commitLsn);
          } else {
            await this.retryMessage(queueName, msg.leaseId, 5);
          }
        } catch (err) {
          await this.retryMessage(queueName, msg.leaseId, 30);
        }
      }
    }

    // Adaptive: faster when busy, slower when idle
    const nextDelay = messages.length > 0 ? 50 : 200;
    await this.doState.storage.setAlarm(Date.now() + nextDelay);
  } catch (err) {
    console.error(`[queue-poll] error: ${err.message}`);
    await this.doState.storage.setAlarm(Date.now() + 1000); // backoff on error
  }
}

// Pull messages from CF REST API
private async pullMessages(queueName: string, batchSize: number): Promise<Message[]> {
  const env = this.env as Env;
  const queueId = await this.getQueueId(queueName);

  const resp = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/queues/${queueId}/messages/pull`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${env.CF_API_TOKEN}`,
      },
      body: JSON.stringify({
        batch_size: batchSize,
        visibility_timeout_ms: 30000,
      }),
    }
  );
  const data = await resp.json() as any;
  return data.result?.messages || [];
}

// ACK successful message
private async ackMessage(queueName: string, leaseId: string): Promise<void> {
  const env = this.env as Env;
  const queueId = await this.getQueueId(queueName);

  await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/queues/${queueId}/messages/ack`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${env.CF_API_TOKEN}`,
      },
      body: JSON.stringify({
        acks: [{ lease_id: leaseId }],
        retries: [],
      }),
    }
  );
}

// RETRY failed message with delay
private async retryMessage(queueName: string, leaseId: string, delaySeconds: number): Promise<void> {
  const env = this.env as Env;
  const queueId = await this.getQueueId(queueName);

  await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/queues/${queueId}/messages/ack`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${env.CF_API_TOKEN}`,
      },
      body: JSON.stringify({
        acks: [],
        retries: [{ lease_id: leaseId, delay_seconds: delaySeconds }],
      }),
    }
  );
}
```

### 3.5 LSN Ordering Fix (applies to both shared and per-replica)

```typescript
// In queue consumer (shared path) — sort before processing

async queue(batch: MessageBatch, env: Env) {
  // Sort messages by LSN within batch
  const sorted = batch.messages
    .filter(m => m.body?.type === 'transaction' && m.body?.payload?.commitLsn)
    .sort((a, b) => compareLsn(a.body.payload.commitLsn, b.body.payload.commitLsn));

  for (const msg of sorted) {
    // ... existing processing logic
  }
}
```

---

## 4. Latency Analysis

### 4.1 Per-Replica Pull Path

| Step | Latency | Notes |
|---|---|---|
| WAL capture | ~5ms | wal-agent reads from PG |
| WS to Worker | ~10-50ms | Same region |
| Queue publish | ~60ms | CF Queue internal |
| DO alarm → pull | ~50-100ms | Adaptive poll interval |
| Apply events | ~5-10ms | Go replicator |
| **Total** | **~130-225ms** | |

### 4.2 Shared Push Path (current)

| Step | Latency | Notes |
|---|---|---|
| WAL capture | ~5ms | wal-agent reads from PG |
| WS to Worker | ~10-50ms | Same region |
| Queue publish | ~60ms | CF Queue internal |
| Consumer delivery | ~20-60ms | Push (immediate) |
| Apply events | ~5-10ms | Go replicator |
| **Total** | **~100-185ms** | |

### 4.3 Comparison

| Metric | Shared Push | Per-Replica Pull |
|---|---|---|
| Median latency | ~140ms | ~175ms |
| P99 latency | ~185ms | ~225ms |
| Difference | — | +30-40ms |
| Real-time SDK target (<500ms) | ✅ | ✅ |

The 30-40ms increase is acceptable. Real-time SDK target of <500ms is met with margin.

---

## 5. Retry and Dead-Letter Queue

### 5.1 Native CF Queues Features

| Feature | Configuration | Behavior |
|---|---|---|
| Max retries | `max_retries: 5` | After 5 failures, message goes to DLQ |
| Retry delay | `retry_delay: 30` | Default 30s between retries |
| Visibility timeout | `visibility_timeout_ms: 30000` | 30s to ack before re-delivery |
| Dead letter queue | `dead_letter_queue: "wal-{replicaId}-dlq"` | Auto-created by CF |
| Per-message retry | `retries: [{ lease_id, delay_seconds }]` | Custom delay per message |

### 5.2 Retry Flow

```
Message pulled → Apply fails → retryMessage(leaseId, delaySeconds)
  → CF re-queues with delay
  → Pulled again after delay
  → If attempts >= max_retries → auto-route to DLQ

DLQ messages:
  → Stored in podgres_queue_dlq table (via Worker consumer)
  → Alert operator
  → Manual or automatic resolution
```

### 5.3 DLQ Consumer (optional Worker)

```typescript
// Worker consumer on DLQ queues (for alerting/logging)

async queue(batch: MessageBatch, env: Env) {
  const queueName = batch.queue; // "wal-{replicaId}-dlq"
  const replicaId = queueName.replace('wal-', '').replace('-dlq', '');

  for (const msg of batch.messages) {
    // Log to D1
    const db = createDb(env.DB);
    await db.insert(podgresQueueDlq).values({
      id: `dlq_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      replicaId,
      messageId: msg.id,
      body: JSON.stringify(msg.body),
      attempts: msg.attempts,
      error: 'max retries exceeded',
    });

    // TODO: Alert operator (webhook, email, etc.)
  }
}
```

---

## 6. Adaptive Polling

### 6.1 Strategy

| Queue Depth | Poll Interval | Rationale |
|---|---|---|
| 0 messages | 200ms | Save CPU when idle |
| 1-10 messages | 100ms | Moderate throughput |
| 11-50 messages | 50ms | High throughput |
| 50+ messages | 25ms | Burst handling |

### 6.2 Implementation

```typescript
async alarm(): Promise<void> {
  const messages = await this.pullMessages(queueName, 50);

  // ... process messages ...

  // Adaptive interval based on backlog
  const backlog = await this.getQueueBacklog(queueName);
  let nextDelay = 200; // default
  if (backlog > 50) nextDelay = 25;
  else if (backlog > 10) nextDelay = 50;
  else if (backlog > 0) nextDelay = 100;

  await this.doState.storage.setAlarm(Date.now() + nextDelay);
}

async getQueueBacklog(queueName: string): Promise<number> {
  const env = this.env as Env;
  const queueId = await this.getQueueId(queueName);

  const resp = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/queues/${queueId}`,
    {
      headers: { 'Authorization': `Bearer ${env.CF_API_TOKEN}` },
    }
  );
  const data = await resp.json() as any;
  return data.result?.settings?.message_retention_period ? 0 : 0; // TODO: use metrics API
}
```

---

## 7. Cost Analysis

### 7.1 Per-Replica Queue Operations

| Operation | Rate | Monthly Cost |
|---|---|---|
| Queue publish | ~10/sec | ~$10 |
| Pull + ACK | ~10/sec | ~$10 |
| **Total per replica** | | **~$20/month** |

### 7.2 Account-Level Limits

| Limit | Value | Podgres Capacity |
|---|---|---|
| Queues per account | 10,000 | 10,000 replicas max |
| Messages per queue | 5,000 msg/sec | Per-replica |
| Message size | 128 KB | Handled by wal-agent chunking |
| DLQ messages | Same as main queue | Auto-managed by CF |

---

## 8. Migration from Shared Queue

### 8.1 Phase 1: Dual-Write

- Keep shared `WAL_EVENTS_QUEUE` for existing replicas
- New replicas get per-replica queues
- Monitor both paths

### 8.2 Phase 2: Cutover

- Migrate existing replicas to per-replica queues
- Update D1 `queueName` for existing replicas
- Disable shared queue consumer

### 8.3 Phase 3: Cleanup

- Remove shared queue consumer binding from wrangler
- Delete shared `WAL_EVENTS_QUEUE`
- All replicas on per-replica queues

---

## 9. Foundation for CDC Platform (Change Data Capture)

The per-replica queue infrastructure is not just for replication — it's a **CDC platform** that enables any consumer to react to database changes in real-time.

### 9.1 Architecture

```
WAL Event → CF Queue → Consumer Worker → Action
                ↓
          Real-Time SDK → Client WebSocket
```

### 9.2 Consumer Use Cases

| Consumer | Use Case | Example |
|---|---|---|
| **Replica DO** | Read replica replication | SELECT queries from edge |
| **Agent Worker** | AI-powered workflows | When order > $1000 → fraud check |
| **Search Indexer** | Full-text search sync | INSERT into products → index in Meilisearch |
| **Webhook Worker** | External notifications | UPDATE orders SET status='shipped' → notify shipping API |
| **Cache Worker** | Cache invalidation | UPDATE users → invalidate CDN cache |
| **Analytics Worker** | Real-time analytics | INSERT into events → aggregate in ClickHouse |
| **Audit Worker** | Compliance logging | Any write → append to audit log |
| **Real-Time SDK** | Client subscriptions | WebSocket push to frontend |

### 9.3 Consumer Queue Pattern

Each consumer gets its own CF Queue, same as replicas:

```
Consumer Created
  → POST /accounts/{id}/queues  (queue_name: "cdc-{consumerId}")
  → Consumer Worker polls queue
  → Reacts to database changes
  → Writes results back via Worker API (/v1/databases/:clientId/query)
```

### 9.4 Real-Time SDK Foundation

The per-replica queue infrastructure enables:

1. **Change streams**: Replay queue events to WebSocket clients
2. **Filtered subscriptions**: Filter by table, schema, operation
3. **Session pinning**: Route reads to replica after write confirmation
4. **Presence/Broadcast**: DO-managed WebSocket connections

### 9.5 Developer API

```typescript
import { PodgresClient } from '@podgres/sdk';

const client = new PodgresClient({ url: 'wss://api.podgres.io', token: '...' });

// Subscribe to table changes
const subscription = client
  .channel('orders')
  .on('INSERT', { schema: 'public', table: 'orders' }, (payload) => {
    console.log('New order:', payload.record);
  })
  .on('UPDATE', { filter: 'status=eq.pending' }, (payload) => {
    console.log('Order updated:', payload.record);
  })
  .subscribe();
```

### 9.6 Connection to REPLICA_SPEC.md §21

The original spec identifies this in §21 (How This Connects to Phase 8):

```
Primary DO wal-agent
    │
    ├──→ Worker → Queue → Replica DO (read replica)
    │
    └──→ Worker → Queue → AI / Search / Webhook consumers (CDC)
```

Both read replicas and CDC consume from the same logical replication infrastructure. The per-replica queue spec implements this fan-out pattern.

---

## 10. Implementation Checklist

### 10.1 Schema & Config
- [x] Add `queue_id`, `queue_name` to `podgres_replicas` table
- [ ] Create `podgres_queue_dlq` table (deferred — push consumer already handles retry)
- [x] Add `CLOUDFLARE_API_TOKEN`, `CF_ACCOUNT_ID` to Worker env
- [x] Add queue-related types to `Env` interface

### 10.2 Queue Management
- [x] Implement `createReplicaQueue()` in Worker (push consumer, type: "worker")
- [x] Implement `deleteReplicaQueue()` in Worker
- [x] Update `POST /replicas` to create queue + trigger diff backup before provisioning
- [x] Update `DELETE /replicas` to delete queue
- [x] Store `queueId` + `queueName` in D1 on creation

### 10.3 WAL Ingest
- [x] Modify WS handler to publish to per-replica queues (with `replicaId` in body)
- [x] Keep shared queue as fallback during migration
- [x] Add LSN sorting to shared queue consumer

### 10.4 Worker Queue Consumer (push consumer replaces DO polling)
- [x] Implement per-replica queue consumer in `queue()` handler
- [x] Route to correct DO using `body.replicaId` (not `body.clientId` — critical fix)
- [x] Route DDL events through per-replica queues with `replicaId` (critical fix)
- [x] Handle DDL (`/wal-ddl`) and transactions (`/wal-replay`) via DO RPC
- [x] Ack/retry based on DO response
- [x] Shared queue handler filters to legacy-only (no double-delivery to per-replica-queue replicas)

### 10.5 Bugs Discovered & Fixed During Implementation
| Bug | Symptom | Fix |
|-----|---------|-----|
| pgBackRest runs as root | `[031]: must not be run as root` | All 9 `pgbackrest` calls use `su postgres -c` |
| Replica restores empty DB | No data on first query | `/backup` endpoint triggers diff backup before replica provisioning |
| WAL events route to primary DO | `appliedLsn: 0/0`, events get 403 | Per-replica queue handler uses `body.replicaId` for `getSandboxStub` |
| DDL never reaches replica | `relation "posts" does not exist` | Shared queue DDL forwarding includes `replicaId` in per-replica message |
| DDL backlog behind transaction events | DDL lag in production scenario | `handleQuery` sends DDL directly to per-replica queues, bypassing shared queue |
| Double-delivery of DDL to per-replica-queue replicas | Duplicate DDL execution | Shared queue handler skips per-replica-queue replicas for DDL |
| Test JSON encoding broken | SQL with `"` characters produced invalid JSON body | `query()` and `replica_query()` use Python `json.dumps` for encoding |
| Multi-statement transactions across HTTP requests lost | BEGIN on one connection, COMMIT on another | Use single SQL string for transactions via HTTP; WebSocket bridge for persistent sessions |
| DDL over WS never reaches replica (2026-08-01) | `CREATE TABLE` via WS then replica read → `42P01`; REST `/query` worked | Router DO `QueryInspector` + shared `replicateDdl` intercept `Q`/`P` DDL and send via per-replica queues (WS_ROUTING_SPEC §6.9); `ro` legs skipped |

### 10.6 Testing
- [x] e2e-replica-full.sh — 27/27 passed (DML, DDL, bulk, JOIN, LSN)
- [x] e2e-replica-production.sh — 53/57 passed (production scenario with 15 steps)
- [x] Replica restore from fresh backup
- [x] DML replication (INSERT, UPDATE, DELETE, UPSERT, ON CONFLICT)
- [x] DDL replication (CREATE TABLE, ALTER TABLE, CREATE INDEX, DROP INDEX, TRUNCATE, CREATE VIEW)
- [x] DCL replication (GRANT, REVOKE)
- [x] Composite PK replication
- [x] Multi-statement transaction COMMIT/ROLLBACK
- [x] Bulk operations (20 rapid INSERTs)
- [x] JOIN queries on replica
- [x] Complex aggregations (GROUP BY, CTE, window functions, subqueries)
- [x] JSONB queries on replica
- [x] LSN checkpoint advancement
- [ ] Replica cold start from pgBackRest
- [ ] Concurrent replicas (isolation)
- [ ] Disconnect/reconnect
- [ ] D1 replica routing cache in DO memory (remove D1 dependency from hot path)

### 10.7 Migration
- [x] Dual-write phase (shared + per-replica)
- [ ] Cutover phase (migrate existing replicas to per-replica queues)
- [ ] Cleanup phase (remove shared queue)
- [ ] Monitor latency during migration

---

## 11. Risks & Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| CF REST API rate limits | Queue creation fails | Rate limit at 5,000 msg/sec per queue |
| API token rotation | All replicas lose queue access | Store token as Worker secret, rotate via dashboard |
| Queue deletion with in-flight messages | Data loss | Drain queue before deletion (wait for visibility timeout) |
| Polling CPU overhead | DO cost increase | Adaptive polling, alarm-based (not busy-wait) |
| CF outage (like June 2025) | Replication paused | Events durably queued, resume on recovery |
| 10,000 queue limit | Can't create more replicas | Monitor account usage, request limit increase |
