# Production-Grade PostgreSQL Logical Replication in Serverless/Cloud Environments

*Research report prepared for Podgres read-replica architecture.*
*Date: 2026-07-25 | Sources: PostgreSQL official docs, AWS Aurora, Azure Database for PostgreSQL Flexible Server, Google Cloud SQL, Cloudflare docs, RDS docs.*

## Executive Summary

PostgreSQL logical replication is the right foundation for Podgres’ edge read-replica goal because it decodes WAL into SQL-visible row changes, can run across network boundaries that block physical streaming, and is the same mechanism used by Xata, Supabase, Neon, and the major clouds. However, **logical replication is not plug-and-play**: it is eventually consistent, does not replicate DDL, does not replicate sequences, and can lose sync forever if a replication slot is lost or WAL is recycled. A bulletproof serverless/cloud implementation must own the entire durability chain: retention of LSN checkpoints, idempotent apply, queue-based backpressure, schema-change orchestration, lag-based routing, and explicit failover orchestration.

For a Cloudflare-based transport built from WebSocket + Queue, the key insight is to **treat WebSocket only as a fast lane, not a durability boundary**. Durable progress must live in Cloudflare Queue, D1, and R2 before the replica acknowledges anything. The replica consumer should commit SQL in transactions that are bounded by the **commit LSN from pgoutput**, and it should only advance its externally visible LSN after a successful COMMIT. The primary’s logical decoding slot guarantees that WAL is retained only while the slot exists; if the replica sleeps so long that WAL bloats, the operator must rebuild the replica from the last R2 baseline.

This report covers the seven requested areas and then provides a concrete "spec patch" for `podgres/REPLICA_SPEC.md` with missing requirements, corrected assumptions, and implementation changes.

---

## 1. Reliability Patterns for Logical Replication

### 1.1 Network Disconnects Between Publisher and Subscriber

PostgreSQL logical replication uses the streaming replication protocol over TCP. When the subscriber connection drops, the publisher keeps the replication slot (and therefore WAL) until the subscriber reconnects. On reconnect, decoding resumes from the last confirmed LSN or `restart_lsn`, whichever is later.

Required production behaviors:

- **Connection-level retry with exponential backoff and jitter** in `wal-agent`. PostgreSQL itself does not retry the subscriber side automatically; the client (your Go process) must.
- **Heartbeat detection** using `primary_keepalive` messages and `standby status updates`. If no keepalive is received in `wal_sender_timeout` / `wal_receiver_timeout`, tear down and reconnect.
- **Separate control-plane health from data-plane streaming**. A Worker WebSocket is not a reliable stream; if it drops, the primary `wal-agent` must not drop the slot; it reconnects and starts from the slot’s LSN.
- **Primary-side slot protection**: never drop a slot because a connection was idle. Use `idle_replication_slot_timeout` intentionally, not as a default cleanup.

Sources: [PostgreSQL Logical Decoding - Replication Slots](https://www.postgresql.org/docs/current/logicaldecoding-explanation.html#LOGICALDECODING-REPLICATION-SLOTS), [PostgreSQL Streaming Replication Protocol](https://www.postgresql.org/docs/current/protocol-replication.html).

### 1.2 Resume from Last LSN

The critical state is the **confirmed_flush_lsn** / **restart_lsn** pair stored in `pg_replication_slots`.

- `restart_lsn` = oldest WAL the slot may need.
- `confirmed_flush_lsn` = up to where the logical consumer has confirmed receiving data.

When `wal-agent` (publisher) reconnects to PostgreSQL, it uses `pglogrepl.StartReplication` with either the slot’s `confirmed_flush_lsn` or an explicit LSN. PostgreSQL will start at the greater of the requested LSN and the slot’s confirmed point.

Production rules:

- The consumer must persist its **applied LSN** durably (in D1/R2/Queue) **separately** from PostgreSQL’s slot state, because the replica PostgreSQL instance may not be the source of truth for catch-up after a container restart.
- Use **replication origins** on the consumer side (`pg_replication_origin`) so PostgreSQL can track replay progress safely without table-bloat from naive "update checkpoint row" patterns.
- Advance the slot only after the consumer has durably stored the change. Do not advance simply because the message was delivered over WebSocket.
- Handle duplicate replays: PostgreSQL may replay messages from before the last confirmed LSN, especially after a publisher crash because the slot position is only persisted at checkpoint.

Sources: [PostgreSQL Replication Progress Tracking (replication origins)](https://www.postgresql.org/docs/current/replication-origins.html), [pg_replication_slots view](https://www.postgresql.org/docs/current/view-pg-replication-slots.html).

### 1.3 Detect and Recover from Replica Lag

Lag has two dimensions: **bytes** (WAL distance) and **time** (last-applied transaction age).

Metrics on the primary:

- `pg_replication_slots.restart_lsn`, `confirmed_flush_lsn`, `wal_status`, `safe_wal_size`.
- `pg_stat_replication_slots` for byte-level lag.

Metrics on the subscriber:

- `pg_stat_subscription.received_lsn`, `latest_end_lsn`, `last_msg_send_time`, `last_msg_receipt_time`.
- `pg_stat_subscription_stats` for conflict counts.

Azure publishes these directly: `physical_replication_delay_in_bytes`, `physical_replication_delay_in_seconds` (replica), `logical_replication_delay_in_bytes`. GCP requires the user to query the slot views. AWS Aurora exposes write-through cache metrics for logical decoding.

Recovery actions:

1. **Investigate** whether the consumer is CPU/disk bound or blocked on a long transaction.
2. **If the slot is valid and WAL is retained**, let the replica catch up; optionally scale up replica compute.
3. **If WAL was recycled** (`wal_status = lost`, or `invalidation_reason = wal_removed`), the slot is useless; rebuild the replica from a fresh base backup.
4. **If the slot is staying far behind and WAL bloat threatens the primary**, set `max_slot_wal_keep_size` so PostgreSQL drops old WAL after that threshold, accepting a forced rebuild of the lagging replica.

Sources: [PostgreSQL Logical Replication Monitoring](https://www.postgresql.org/docs/current/logical-replication-monitoring.html), [pg_replication_slots](https://www.postgresql.org/docs/current/view-pg-replication-slots.html), [Azure read replica monitoring](https://learn.microsoft.com/en-us/azure/postgresql/flexible-server/concepts-read-replicas).

### 1.4 What Happens If the Replication Slot Is Dropped

A dropped slot means the primary no longer retains WAL for that subscriber. If the subscriber is still behind, it cannot resume.

Consequences:

- If `max_slot_wal_keep_size` is set, the slot may also become invalid when WAL exceeds the threshold.
- If the primary runs `VACUUM` aggressively and a slot is dropped, required catalog rows may also be removed.

Mitigations:

- Use **named, persistent slots** per replica (`replica_slot_<replicaId>`). Never use temporary slots across reconnects.
- Persist slot metadata in the control plane (D1) and recreate the slot if it is missing **only** when the replica is known to be caught up. Otherwise, rebuild.
- Use slot synchronization + `failover = true` if a physical warm standby exists. This is not applicable to Podgres today because there is no physical standby.
- Consider a **secondary, file-based log shipping fallback** from R2 archived WAL, so that if streaming is briefly interrupted the replica can still catch up from archive files.

Sources: [PostgreSQL Logical Replication Failover](https://www.postgresql.org/docs/current/logical-replication-failover.html), [pg_replication_slots](https://www.postgresql.org/docs/current/view-pg-replication-slots.html).

### 1.5 Long-Running Transactions on Primary

Logical decoding needs to reconstruct row images as of the transaction start, and it needs catalog rows to remain visible. A long-running transaction can:

- Pin WAL back to its start LSN, causing WAL bloat.
- Pin `catalog_xmin`, preventing `VACUUM` from cleaning catalog rows, leading to catalog bloat.
- Prevent logical decoding slots from advancing if the oldest LSN is held by the transaction.

Mitigations:

- Alert on `xact_start` age from `pg_stat_activity`.
- Kill or cancel idle-in-transaction sessions after a timeout.
- Tune `old_snapshot_threshold` / `idle_in_transaction_session_timeout`.
- For analytics-style read replicas, avoid opening long transactions against the replica itself because it can also hold back cleanup.

### 1.6 Prevent WAL Bloat from Inactive Slots

Inactive slots are the #1 cause of logical replication operational incidents. PostgreSQL explicitly warns: "A logical replication slot knows nothing about the state of the receiver(s)... it should be dropped if no longer required."

Controls:

- `max_slot_wal_keep_size`: hard cap on how much WAL one slot can retain. When exceeded, WAL is removed and the slot becomes invalid. Use this to protect the primary disk.
- `idle_replication_slot_timeout` (PostgreSQL 16+): drop slots that stay inactive longer than the timeout. Useful for cleanup, but dangerous for replicas that legitimately sleep.
- Monitoring `pg_replication_slots.wal_status` and `safe_wal_size`.
- Autoscaling/alerting on primary disk growth and transaction-log storage.

For Podgres (serverless replicas that may sleep), WAL bloat is especially dangerous because a sleeping replica does not consume WAL, but the slot keeps it alive. The architecture must therefore either:

- Keep the replica awake while it has a slot, or
- Automatically freeze/rebuild the replica when it sleeps past a safe threshold, or
- Accept `max_slot_wal_keep_size` and rebuild from baseline when the slot is invalidated.

Source: [PostgreSQL Logical Decoding - Replication Slots](https://www.postgresql.org/docs/current/logicaldecoding-explanation.html#LOGICALDECODING-REPLICATION-SLOTS), [pg_replication_slots](https://www.postgresql.org/docs/current/view-pg-replication-slots.html).

---

## 2. Consistency Guarantees

### 2.1 Eventual vs. Strong Consistency

PostgreSQL logical replication is **asynchronous**. The subscriber applies changes in order, but there is no synchronous acknowledgement back to the publisher. Therefore:

- Cross-node reads are **eventually consistent**.
- There is no built-in read-after-write guarantee; clients that write to the primary and immediately read from a replica may see stale data.
- Within a single subscription, transactional consistency is guaranteed for the publications it covers.

For Podgres this has direct implications for the `rw` auto-routing mode: a client that writes then reads in two separate statements may see stale data. Production options:

- **Session pinning**: after a write in a session, route subsequent reads to the primary for a configurable window (e.g., until no write for 1 second or until an explicit rollback).
- **LSN compare**: the primary can expose `pg_current_wal_lsn()`; the replica can expose `pg_last_xact_replay_timestamp()` / apply LSN. The router can delay or redirect if the replica is behind the write’s commit LSN.
- **Read-after-write opt-in**: clients use a `read-your-writes` connection option that pins to primary.

Source: [PostgreSQL Logical Replication](https://www.postgresql.org/docs/current/logical-replication.html).

### 2.2 Atomic Apply of Transaction-Bound Changes

`pgoutput` wraps DML messages inside Begin/Commit pairs. The subscriber applies all changes from one transaction and then commits. If a single change fails, the entire transaction fails to apply and replication stops until the conflict is resolved.

Production requirements:

- The consumer must **not** auto-commit per DML message. It should buffer changes per transaction and commit on `Commit`.
- Because `wal-agent` consumer is custom, use a single SQL batch or prepared statements within a transaction so failures roll back cleanly.
- For transactions larger than memory, use `streaming=on` (pgoutput protocol v2+) so PostgreSQL streams in-progress transactions in chunks.

Source: [PostgreSQL Logical Streaming Replication Protocol](https://www.postgresql.org/docs/current/protocol-logical-replication.html), [pgoutput message formats](https://www.postgresql.org/docs/current/protocol-logicalrep-message-formats.html).

### 2.3 Ordering Guarantees

PostgreSQL guarantees that within a single subscription the changes are applied in the same order as committed on the publisher. Across multiple subscriptions or multiple independent consumers, there is **no global ordering**.

For Podgres:

- Use a **single logical stream per primary-replica pair** (not per table) to preserve global transaction order.
- If fan-out to multiple replicas is required, route the same ordered stream to each replica. Cloudflare Queue can preserve per-message order only with FIFO semantics; standard Queues do not guarantee global order, so either:
  - Use a single queue per replica, or
  - Include LSN in every message and have the consumer apply strictly in LSN order, re-ordering a bounded window if needed.

### 2.4 Large Transactions

Before pgoutput protocol v2, large transactions are buffered entirely on the publisher before being sent. This can consume large memory and cause lag spikes.

With protocol v2+ and `streaming=on`, PostgreSQL sends `Stream Start`/`Stream Stop` chunks while the transaction is in progress. With v4, `streaming=parallel` allows parallel apply workers.

Recommendation for Podgres:

- Use **protocol version 4** if the PostgreSQL build supports it; otherwise **version 2 minimum**.
- Set `streaming=on` at minimum; do not leave it `off` for production workloads with bulk loads.
- Put a backpressure/circuit breaker in front of the consumer so that extremely large transactions do not OOM the Cloudflare Container.

Source: [PostgreSQL Logical Streaming Replication Protocol](https://www.postgresql.org/docs/current/protocol-logical-replication.html).

### 2.5 What Happens If a Transaction Is Rolled Back on Primary

Rolled-back transactions do not produce WAL change records, so they are not decoded and are not sent to the subscriber. There is nothing to "undo" on the replica.

The only exception is **prepared transactions** with `two_phase=on`. In that case a `Rollback Prepared` message will be emitted; the consumer must handle it.

Source: [PostgreSQL Logical Streaming Replication Protocol - Stream Abort / Rollback Prepared](https://www.postgresql.org/docs/current/protocol-logicalrep-message-formats.html).

---

## 3. Failure Recovery

### 3.1 Replica Rebuild Process

When a replica is too far behind, its slot is dropped, or WAL is lost, the only safe path is a full rebuild:

1. Stop the `wal-agent` consumer and the WebSocket/Queue consumer.
2. Take a fresh **consistent snapshot** of the primary. The best way is to create a new logical replication slot with `SNAPSHOT 'export'`, take a base backup, and then stream changes from that slot.
3. Restore the snapshot to a new or existing Container DO.
4. Create a new replication slot for the replica (or reuse the exported one if still valid).
5. Start the consumer from the snapshot LSN.
6. Mark the replica online once `lastAppliedLSN` is within the configured lag threshold.

For Podgres, this maps neatly onto the existing `restoreFromBackup()` foundation from R2:

- Use `pgBackRest` or a fresh `pg_basebackup` to R2 as the snapshot store.
- A rebuild means provision a new Container DO, restore from R2, create a new slot, and catch up.

Source: [PostgreSQL Logical Decoding - Exported Snapshots](https://www.postgresql.org/docs/current/logicaldecoding-explanation.html#LOGICALDECODING-EXPLANATION-EXPORTED-SNAPSHOTS).

### 3.2 Fail Over from Primary to Replica

Native PostgreSQL logical replication failover requires a **physical standby** of the primary, and logical slots must be synchronized to it with `failover=true` and `sync_replication_slots`. When the physical standby is promoted, the subscriber repoints to the new primary and resumes from its synced slot.

Podgres does not currently have a physical standby. Therefore:

- **Manual promotion is the safe initial model**.
- The promoted replica is detached from the stream and becomes a writable primary.
- Old primary, once recovered, must be rebuilt as a replica from the new primary.
- Use a **raft/consensus metadata store** (e.g., D1 + a small Durable Object coordinator) to decide which container is the primary and to prevent split-brain.

Azure’s model is helpful here: it calls the operation "promote to primary server" and requires tier/storage to match. The promotion can be "planned" (catch up first) or "forced" (may lose data).

Sources: [PostgreSQL Logical Replication Failover](https://www.postgresql.org/docs/current/logical-replication-failover.html), [Azure replica promotion concepts](https://learn.microsoft.com/en-us/azure/postgresql/flexible-server/concepts-read-replicas).

### 3.3 Split-Brain Prevention

Split-brain happens when two nodes believe they are the writable primary.

Production defenses:

- **Single primary metadata in D1**: all routing decisions read from D1; writes are rejected if the target container is not marked primary.
- **STONITH / fence**: when promoting a replica, send a shutdown signal to the old primary through Cloudflare Container API and do not promote until the old primary reports stopped or a timeout expires.
- **Short-lived primary lease**: the primary must renew a lease in D1 every N seconds; if it fails, the control plane marks it unhealthy and routes to a replica.
- **Do not allow writes on promoted replica until old primary is confirmed down**.

### 3.4 Data Divergence Detection

The replica is normally read-only, so application writes cannot diverge. Divergence can still happen from:

- Replaying the same event incorrectly (e.g., non-idempotent apply).
- Missing/skipping events (e.g., due to queue message loss).
- Manual DDL or data changes applied only to the replica.

Detection techniques:

- **Per-table row count + checksums** (e.g., `pg_relation_size`, `reltuples`, `pgcrypto` hash aggregates) periodically compared between primary and replica.
- **Watermark table**: a small table updated every minute on the primary; compare timestamp/value on replica.
- **Track `pg_stat_subscription.received_lsn` vs primary `pg_current_wal_lsn`**.
- **Use `track_commit_timestamp`** so conflict logs include origins and help forensic analysis.

### 3.5 Re-Sync When Replica Is Far Behind

- If the slot still exists and WAL is retained: let it catch up, possibly scaling replica compute, lowering batch size, and pausing non-essential reads.
- If WAL is no longer retained or the slot is invalid: **rebuild from a fresh baseline**. There is no safe incremental resync without the slot.
- For planned maintenance, create a second slot ahead of time and use it for a fresh replica before dropping the old one.

Sources: [PostgreSQL Logical Decoding - Replication Slots](https://www.postgresql.org/docs/current/logicaldecoding-explanation.html#LOGICALDECODING-REPLICATION-SLOTS), [pg_replication_slots](https://www.postgresql.org/docs/current/view-pg-replication-slots.html).

---

## 4. Operational Patterns

### 4.1 Monitoring Replication Lag

Key metrics per replica:

| Metric | Source | Alert Threshold Suggestion |
|---|---|---|
| Lag in bytes | `pg_replication_slots.confirmed_flush_lsn` vs current LSN | > 1 GB |
| Lag in seconds | `last_msg_receipt_time` - `last_msg_send_time` | > 10 s typical, > 60 s warning |
| Slot active? | `pg_replication_slots.active` | false for > 1 min |
| WAL status | `pg_replication_slots.wal_status` | `unreserved` or `lost` = critical |
| Safe WAL size | `pg_replication_slots.safe_wal_size` | low and trending down |
| Apply rate | Derivative of applied LSN | sudden drop |
| Conflict count | `pg_stat_subscription_stats` | > 0 |

Azure’s published thresholds are a useful starting point: alert on **storage percentage > 80%** and **replica lag > 5 minutes**. RDS notes that idle replicas can show up to 5 minutes of lag because WAL segment switches every 5 minutes by default.

Sources: [PostgreSQL Logical Replication Monitoring](https://www.postgresql.org/docs/current/logical-replication-monitoring.html), [Azure read replica monitoring](https://learn.microsoft.com/en-us/azure/postgresql/flexible-server/concepts-read-replicas), [RDS read replica lag note](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_PostgreSQL.Replication.ReadReplicas.html).

### 4.2 Alert Thresholds for Lag

Recommended tiered thresholds:

- **P0 (page)**: `wal_status = lost`, slot inactive > 15 min, primary disk > 85% because of WAL.
- **P1 (urgent)**: replica lag > 60 seconds or 1 GB.
- **P2 (warning)**: replica lag > 10 seconds or 100 MB.
- **Info**: replica lag > 1 second sustained for 5 min.

Adjust for cross-region replicas; accept larger lag for geo-replicas but never for too long without explanation.

### 4.3 Handling Schema Changes (DDL)

**Native PostgreSQL logical replication does NOT replicate DDL.** There is no built-in `CREATE TABLE`, `ALTER TABLE`, etc. replication.

Options:

1. **Schema management on both sides**
   - Run migrations on the primary and then replay them on each replica using the same migration tool.
   - Ensure additive changes happen on the subscriber before they are needed by the publisher (e.g., add nullable columns to replica first).

2. **Event-trigger / logical decoding message based DDL capture**
   - Create `ddl_command_end` triggers that emit a `pg_logical_emit_message()` event.
   - The consumer sees the message inside the WAL stream and executes the DDL.
   - This is fragile: DDL must be idempotent and table locks on the replica must be handled carefully.

For Podgres, option 1 is the right starting point because the schema is already managed by `podgres merge` / `podgres migrate`. The spec should make it explicit.

Source: [PostgreSQL Logical Replication Restrictions](https://www.postgresql.org/docs/current/logical-replication-restrictions.html).

### 4.4 Schema Evolution Between Primary and Replica

- Additive changes: add nullable columns or columns with defaults first; new columns not in the publisher stream are ignored.
- Non-nullable new columns without defaults will break INSERT replay. Apply them after ensuring the publisher sends defaults.
- Dropped columns: ensure columns exist on replica until the stream no longer references them.
- Type changes: logical replication sends values in the column’s type format. If the subscriber column has a different type, the apply may fail.
- `REPLICA IDENTITY FULL` is required for tables without a primary key, but has limitations (e.g., some data types lack B-tree/Hash opclasses).

Source: [PostgreSQL Logical Replication Restrictions](https://www.postgresql.org/docs/current/logical-replication-restrictions.html).

### 4.5 Maintenance Windows

- Plan replica rebuilds during low-write windows because replay pauses conflict with locks.
- Upgrade major versions: Azure requires removing all replicas before in-place major version upgrade, then recreating them. This is safest.
- Parameter changes: some shared-memory parameters (`max_connections`, `max_prepared_transactions`, `max_locks_per_transaction`, `max_wal_senders`, `max_worker_processes`) should be ≥ on the replica than on the primary.
- VACUUM / ANALYZE on the replica should be run; logical replay does not update statistics.

Sources: [Azure read replica considerations](https://learn.microsoft.com/en-us/azure/postgresql/flexible-server/concepts-read-replicas), [PostgreSQL Logical Replication](https://www.postgresql.org/docs/current/logical-replication.html).

---

## 5. Cloud-Specific Challenges

### 5.1 Scale-to-Zero and Replication

PostgreSQL logical replication requires a **live streaming connection** and a **live replication slot**. If the consumer sleeps or scales to zero, WAL accumulates on the primary and the slot eventually becomes invalid.

Strategies:

- Warm replica: keep the replica container alive while replication is enabled. Do not allow the replica to sleep if you need 5-minute lag.
- Pause-and-rebuild: intentionally drop the slot when the replica sleeps, and rebuild on wake. This is acceptable if the SLA allows minutes of catch-up.
- Minimum heartbeat: wake the consumer every N seconds to consume a batch, then sleep again.

For Podgres micro tier, choosing **pause-and-rebuild** is probably necessary, but it must be explicit and well measured.

### 5.2 Container Restarts and Replication State

Containers lose local ephemeral state on restart. Therefore:

- Never store the apply LSN only in the container filesystem.
- Store durable progress in **D1 or R2**; read it on startup before opening the replication stream.
- The `wal-agent` consumer should start, read the last applied LSN from D1, open the WebSocket/Queue stream from that LSN, and apply idempotently.
- The Cloudflare WebSocket auto-close behavior changed in 2026; handle half-open mode explicitly when proxying.

Source: [Cloudflare WebSockets API](https://developers.cloudflare.com/workers/runtime-apis/websockets/).

### 5.3 Queue-Based WAL Streaming Best Practices

Cloudflare Queue provides **at-least-once delivery**, batching, retries, and dead-letter queues. These characteristics are a near-perfect fit for WAL transport.

Design:

- Producer: `wal-agent` publisher batches `pgoutput` messages into Queue messages, ideally grouped by transaction or bounded byte size.
- Queue: use a **dedicated queue per replica** or route by `replicaId` in message metadata.
- Consumer Worker: consumes batches and forwards to the replica Container DO via RPC/fetch. This decouples the publisher WebSocket from the replica lifecycle.
- Batching: because messages from a single transaction must be applied atomically, **do not split one transaction across multiple Queue messages** (or group them in the same batch delivery).
- Ordering: if using a single queue per replica and a single partition, order is preserved. If Cloudflare Queue cannot guarantee strict order, include LSN in every message and buffer/reorder in the consumer.

Sources: [Cloudflare Queues](https://developers.cloudflare.com/queues/), [Cloudflare Queues Delivery Guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/).

### 5.4 Backpressure and Circuit Breakers

- If the replica falls behind, backpressure must propagate back to the publisher to avoid OOM.
- Because the logical decoding slot already pins WAL, backpressure cannot stop the primary from writing; it can only slow the consumer.
- Circuit breakers:
  - If lag > threshold, stop routing reads to the replica and route them to the primary.
  - If queue depth > threshold, drop the replica from read routing and alert.
  - If container is crash-looping, stop sending new events until it reports healthy.
- Use Cloudflare Queue metrics (visible bound right) to detect backlog.

---

## 6. How Major Providers Do It

### 6.1 Neon — Safekeepers and Pageservers

*Note: current Neon docs were not reachable during this research, so the summary is based on publicly described architecture and should be verified against current Neon documentation.*

Neon separates storage from compute. The compute node is a stateless PostgreSQL process; the durability layer consists of:

- **Safekeepers**: accept WAL from the compute node, replicate it for durability, and respond only after a quorum persists it.
- **Pageservers**: consume WAL from Safekeepers, materialize pages, and serve data to compute nodes.
- Read replicas are created by starting another compute node pointing at the same Pageserver data (same branch), optionally a new branch for writable clones.

Failure handling:

- A compute node crash does not lose committed data because Safekeepers already durably hold WAL.
- Read replicas do not need a traditional logical replication slot to a peer node; WAL retention is handled by the shared storage layer.
- Branching is supported by copy-on-write at the Pageserver layer.

Relevance to Podgres: because Podgres uses per-customer Container DOs with local PostgreSQL, it cannot copy Neon’s shared-storage model exactly. The lessons are:

- Decouple durable WAL retention from the primary process when possible.
- Using R2 as the shared archive after the fact is a partial equivalent, but it introduces lag (60+ seconds).

### 6.2 AWS Aurora Cross-Region Replicas — Consistency Model

Aurora PostgreSQL uses a **shared distributed storage** layer. Cross-region replicas use physical replication of storage pages (not logical row streams) for the replica, but AWS also supports **logical replication** for selective table-level replication.

Key points:

- Logical replication in Aurora reads WAL from Aurora storage, decodes it, and sends changes to subscribers.
- Aurora uses a **write-through cache** for logical decoding to reduce I/O on Aurora storage.
- Aurora PostgreSQL supports cross-region logical replication.
- Aurora logical replication slots are specific to an Aurora DB cluster; cross-region failovers must recreate/reconfigure subscriptions.

For Podgres, the useful takeaway is that Aurora’s read replicas are possible because **the storage layer retains WAL independently**, reducing the risk of WAL loss during replica downtime.

Sources: [AWS Aurora PostgreSQL logical replication overview](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/AuroraPostgreSQL.Replication.Logical.html), [AWS Aurora cross-region replicas](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/AuroraPostgreSQL.Replication.CrossRegion.html).

### 6.3 Google Cloud SQL Logical Replication — Reliability

Cloud SQL for PostgreSQL supports both native logical replication and the `pglogical` extension. Highlights:

- Enable via `cloudsql.logical_decoding = on` (equivalent to `wal_level = logical`).
- `pglogical` is used for cross-version and external replication.
- Resource limits scale with memory: `max_replication_slots` between 2–8 per GB, `max_wal_senders` 8 per GB, `max_worker_processes` 2 per GB.
- GCP explicitly warns that unused slots cause WAL accumulation: "A slot that's not actively used to track data causes PostgreSQL to hold onto WAL segments indefinitely, causing the disk space to grow indefinitely."
- Monitoring relies on querying `pg_replication_slots`, `pg_stat_replication`, `pg_ls_waldir()`.
- SSL/TLS and authorized networks must be configured for external replicas.

Relevance: Podgres must size `max_replication_slots` and `max_wal_senders` proportional to Container memory; Google’s formula is a good anchor.

Sources: [Cloud SQL logical replication setup](https://cloud.google.com/sql/docs/postgres/replication/configure-logical-replication), [Cloud SQL external replica configuration](https://cloud.google.com/sql/docs/postgres/replication/configure-replication-from-external).

### 6.4 Azure Database for PostgreSQL Flexible Server Replicas — Failover

Azure uses native physical replication for its managed read replicas, but its operational documentation is highly relevant:

- **Asynchronous**: replicas are eventually consistent; lag can be seconds to hours under heavy load.
- **Replication states**: `Provisioning`, `Updating`, `Catchup`, `Active`, `Broken`, `Reconfiguring`. A `Broken` replica must be dropped and recreated.
- **Failover**: promote the replica to primary or to an independent server. Tier/storage must match.
- **Cascading replicas**: up to 5 first-level replicas, each can support 5 second-level replicas.
- **Slot-induced read-only**: if storage reaches 95% or < 5 GiB free because of WAL accumulation, Azure switches the primary to read-only. In extreme cases it may drop the replication slot and fall back to file-based log shipping.
- **Metrics**: `physical_replication_delay_in_bytes`, `physical_replication_delay_in_seconds`, `logical_replication_delay_in_bytes`, `Transaction Log Storage Used`.

Relevance: adopt Azure’s replication-state machine in the Podgres API; implement its lag/storage guardrails.

Source: [Azure read replica concepts](https://learn.microsoft.com/en-us/azure/postgresql/flexible-server/concepts-read-replicas).

---

## 7. pgoutput Specifics

### 7.1 Message Format

`pgoutput` is the default logical decoding output plugin used by native logical replication. It emits a stream of binary messages wrapped in physical-streaming `CopyData` frames. Messages are grouped inside transaction boundaries.

Top-level message type bytes:

- `B` Begin
- `C` Commit
- `M` Logical decoding message (optional)
- `O` Origin
- `R` Relation
- `Y` Type
- `I` Insert
- `U` Update
- `D` Delete
- `T` Truncate
- `S` Stream Start, `E` Stream Stop, `c` Stream Commit, `A` Stream Abort (v2+)
- `b` Begin Prepare, `P` Prepare, `K` Commit Prepared, `r` Rollback Prepared, `p` Stream Prepare (v3+)

Tuple data can be:

- `n` NULL
- `u` unchanged TOASTed value
- `t` text-formatted value
- `b` binary-formatted value

Source: [PostgreSQL Logical Replication Message Formats](https://www.postgresql.org/docs/current/protocol-logicalrep-message-formats.html).

### 7.2 Transaction Boundaries in pgoutput

Every transaction is wrapped:

```
Begin (B)
  [Origin (O)]
  [Relation (R)] or [Type (Y)]
  [DML messages: I, U, D, T]
Commit (C)
```

For large transactions (protocol v2+):

```
Stream Start (S)
  DML messages...
Stream Stop (E)
... (repeat)
Stream Commit (c)
```

For rolled-back transactions:

```
Begin (B)
... aborted work is not emitted ...
Stream Abort (A) / Rollback Prepared (r)
```

The consumer must:

- Buffer DML inside a transaction and COMMIT only on `Commit`/`Stream Commit`.
- Track LSN of the commit, not the begin, for progress.
- On protocol v2+, support interleaved stream chunks; do not assume one begin/end pair.

### 7.3 Relation Messages and Schema Cache

`pgoutput` sends a `Relation` message before the first DML for a relation OID and again whenever the relation definition changes. The message contains:

- relation OID
- namespace
- relation name
- replica identity setting
- column list with name, type OID, type modifier, and key flags

The consumer must cache this metadata by OID. If a new `Relation` message arrives, invalidate the cache entry.

Best practices:

- Build a relation cache in `wal-agent` consumer indexed by OID.
- Map OIDs to actual table names with proper quoting when generating SQL.
- Detect schema mismatch and pause replication with a clear error.

### 7.4 Type OIDs and How to Handle Type Decoding

- Built-in types: the consumer can look up the type OID locally from its own `pg_type` catalog.
- Non-built-in types (extensions, custom domains, enums, composites): `pgoutput` sends a `Type` message before the `Relation` message giving namespace and name.
- The consumer should cache `Type` messages just like `Relation` messages.
- Decide on **text vs binary format** at stream start (`binary=true/false` in `pgoutput` options). Text is more robust and easier to debug; binary is faster but requires precise type encoding knowledge.

Recommendation for Podgres: start with **text format** and a `Type`/`Relation` cache. Switch to binary only after the system is stable.

Source: [PostgreSQL Logical Streaming Replication Protocol](https://www.postgresql.org/docs/current/protocol-logical-replication.html), [PostgreSQL Logical Replication Message Formats](https://www.postgresql.org/docs/current/protocol-logicalrep-message-formats.html).

---

## 8. Production-Bulletproof Logical Replication: Checklist

### Core Protocol

- [ ] Use `wal_level = logical`.
- [ ] Size `max_replication_slots` and `max_wal_senders` per replica + CDC + headroom.
- [ ] Use named, persistent, per-replica slots.
- [ ] Use `pgoutput` protocol version 2+ with `streaming=on`; v4 if parallel apply is needed.
- [ ] Initialize with `SNAPSHOT 'export'` so the base backup and the slot are consistent.
- [ ] Store apply LSN in durable metadata, not ephemeral container state.
- [ ] Advance slot/LSN only after the consumer has durably committed.

### Resilience

- [ ] Exponential-backoff reconnect in both publisher and consumer.
- [ ] WebSocket failures must not drop the slot.
- [ ] Queue is the durability boundary; WebSocket is the fast lane.
- [ ] Idempotent apply using primary key or unique index.
- [ ] Handle duplicate Begin/DML messages after a crash.
- [ ] Heartbeats / keepalive detection.

### Consistency & Routing

- [ ] Document eventual consistency clearly to users.
- [ ] Implement session pinning or LSN-based routing for read-after-write.
- [ ] Route all DDL and explicit transactions to primary.
- [ ] Support `ro`, `wo`, `rw` connection modes.

### Operations

- [ ] Monitor lag in bytes and seconds, slot activity, WAL status, safe WAL size, conflict counts.
- [ ] Alert before WAL bloat becomes disk-full.
- [ ]Implement automated replica rebuild when slot is lost/WAL is gone.
- [ ] Apply schema changes to replicas first (additive changes), or use a migration job to both nodes.
- [ ]Version the schema evolution process and make it testable.

### Cloud/Serverless

- [ ] Decide the scale-to-zero policy: "keep alive" vs "pause and rebuild".
- [ ] Use one Queue per replica for simplicity, or one queue with `replicaId` partitioning and per-replica ordering.
- [ ] Use dead-letter queues for poison messages.
- [ ] Put a hard cap on Queue depth / age for circuit-breaking read routing.
- [ ] Persist replication state in D1/R2, not in container memory.
- [ ] Build a replication-state machine (`Provisioning`, `Catchup`, `Active`, `Broken`, `Reconfiguring`, `Paused`).

### Failover

- [ ] Maintain a single source of truth for primary identity.
- [ ] Fence the old primary before promoting a replica.
- [ ] After promotion, rebuild the old primary as a replica.
- [ ] Implement divergence detection and a rebuild button/API.

---

## 9. Cloudflare-Specific Recommendations for WebSocket + Queue WAL Transport

### 9.1 Do not rely on WebSocket durability

Use the WebSocket from the primary Container DO to the Worker as a **low-latency delivery path**, but immediately write every WAL message into Cloudflare Queue. The Queue is the durable log of record. If the WebSocket drops, the producer reconnects and continues; messages already batched into the Queue are safe.

Suggested flow:

```
primary DO / wal-agent (publisher)
  -> WebSocket -> Worker
       -> Queue (durable, at-least-once)
            -> Queue Consumer Worker
                 -> RPC / fetch -> replica DO / wal-agent (consumer)
                      -> apply to replica PG
                      -> durably report applied LSN to D1
```

### 9.2 Queue design

- One logical queue per `clientId/replicaId` pair. This gives natural isolation and makes per-replica lag and dead-letter handling simpler.
- Producer batches `pgoutput` messages into one Queue message **per transaction** when possible. A transaction must not be split across messages because the consumer must apply it atomically.
- Include in every Queue message: `clientId`, `replicaId`, `lsn` (commit LSN), `xid`, `type`, and the payload.
- Consumer Worker fetches batches, forwards them to the replica container, and only acknowledges the Queue batch after the replica returns success for the corresponding commit LSN.

### 9.3 LSN / acknowledgement protocol

The replica consumer must return an **applied commit LSN** to the Worker only after `COMMIT` has succeeded. The Worker stores it in D1 keyed by `(clientId, replicaId)`. On startup, the consumer reads the last applied LSN from D1, starts decoding from there, and applies idempotently.

Do not use PostgreSQL’s `pg_replication_origin_progress()` as the only store; it is local to the replica PostgreSQL process and is lost if the replica container is rebuilt from R2.

### 9.4 Container lifecycle and scale-to-zero

Cloudflare Containers can sleep after inactivity (`sleepAfter`). For a read replica this conflicts with logical replication.

Recommended policy:

- **Standard tier and above**: keep the replica container awake while replication is enabled. The replica consumes a small amount of CPU and must keep the consumer process running.
- **Micro/free tier**: implement "pause-and-rebuild": when the replica would sleep, drop the slot, stop the consumer, and when traffic resumes, rebuild from the latest R2 baseline plus catch-up from archived WAL. This admits longer recovery time but matches the cost model.
- Always persist the latest safe LSN before dropping the slot; use it to validate rebuilt freshness.

### 9.5 Workers and Durable Objects

- The Worker that accepts the publisher WebSocket should be stateless. It only authenticates, writes to Queue, and returns keepalive acknowledgements.
- Do not route WAL through a single Durable Object per database unless necessary for ordering; a single DO becomes a throughput bottleneck and a single point of failure. Queue sharding is better.
- Durable Objects are still useful for:
  - Primary lease / replica state machine
  - Aggregating per-replica metrics
  - Serving as a rendezvous point for primary hand-off

### 9.6 Limits and headroom

- Cloudflare Queue messages are limited in size; batch carefully. A single `pgoutput` transaction can be large under bulk loads.
- Cloudflare WebSocket messages are limited to 32 MiB; use binary frames for efficiency but accept that large tuples may need chunking at the application layer if they exceed limits.
- D1 is async-replicated; write the applied LSN and read it back only when a fresh container starts. Use D1 as control-plane metadata, not as the hot path for every event.

---

## 10. Concrete Design Improvements for `podgres/REPLICA_SPEC.md`

The current spec is a solid foundation but underspecifies durability, LSN protocol, failure recovery, and operations. The following amendments should be made.

### 10.1 Add a "Replication State Machine" section

Introduce explicit states for each replica, surfaced in API and UI:

| State | Meaning |
|---|---|
| `provisioning` | DO is being created, base backup restored |
| `catchup` | Applying backlog from slot/Queue |
| `active` | Healthy, lag below threshold |
| `lagging` | Lag above warning threshold |
| `paused` | Replica intentionally asleep / slot dropped |
| `broken` | Slot lost or unrecoverable; needs rebuild |
| `reconfiguring` | Primary changed, replica being repointed |
| `promoting` | Replica being promoted to primary |

Add lifecycle rules (e.g., transition from `catchup` to `active` only when lag < 1 s for 60 s).

### 10.2 Replace "Option A vs. Option B" with a mandated Queue-first design

Make Option B (Queue-backed) mandatory. Add:

- Queue message schema with LSN, xid, replicaId, type, payload.
- Requirement that **one transaction is not split across Queue messages**.
- Acknowledgement semantics: Worker deletes Queue batch only after replica returns applied LSN.
- Dead-letter queue configuration and poison-message handling.
- Backpressure rule: if Queue depth/age > threshold, route reads to primary.

### 10.3 Specify the LSN / progress checkpoint protocol

Add a new subsection "LSN checkpoint protocol":

- Producer side: `wal-agent` does not acknowledge Queue until the message is serialized.
- Consumer side:
  - On startup, read `replica_state.applied_lsn` from D1.
  - Open the stream at `max(applied_lsn, slot.restart_lsn)`.
  - After each COMMIT, write the commit LSN atomically to D1 inside the same SQL transaction or immediately after a successful `COMMIT`.
  - Report applied LSN to the Worker in the response body.
- Worker side: only acknowledge Queue messages up to the confirmed LSN.
- D1 schema: add `replica_state` table with `applied_lsn`, `last_heartbeat`, `slot_name`, `primary_client_id`, `status`.

### 10.4 Detail the initial snapshot and rebuild process

Add a section "Initial Sync and Rebuild":

1. Create a logical slot with `SNAPSHOT 'export'` on the primary.
2. Take a point-in-time snapshot via `pgBackRest` or `pg_basebackup` with the exported snapshot.
3. Store slot name, snapshot LSN, R2 path in D1.
4. Restore on the new replica DO.
5. Create subscription/equivalent stream starting at snapshot LSN.
6. During catch-up, replica is `catchup` state; reads may be routed there only when desired.
7. If the slot becomes invalid, automatically enter `broken` state and trigger rebuild.

### 10.5 Add explicit scale-to-zero policy

Add subsection "Serverless replica lifecycle":
- Tiers with replicas must keep the replica awake.
- Free tier uses "pause-and-rebuild": drop slot on sleep, rebuild on wake.
- Define maximum acceptable rebuild time and expose it in the SLA/API.

### 10.6 Specify DDL handling explicitly

Change Section 5.7 from "Initial recommendation: manual schema sync" to a required design:

- All schema changes are run via a centralized migration runner (`podgres migrate`).
- The runner applies DDL to primary, then to each replica in sequence.
- Additive and backward-compatible migrations are enforced in CI.
- Document that DDL is not captured from WAL and that trigger-based DDL is future work, not initial scope.

### 10.7 Expand failure scenarios table

Add rows for:

- Replica container restarted: read LSN from D1, resume.
- WebSocket drop: reconnect; slot remains; no data loss if Queue has events.
- Queue consumer Worker fails: Cloudflare retries; replica applies idempotently.
- Primary DO container restarted: wal-agent reconnects to PostgreSQL and resumes from slot.
- Primary disk fills from inactive slot: alert and `max_slot_wal_keep_size` rebuild.
- Poison message: DLQ after N retries; replica enters `broken` rather than crashloop.
- Schema mismatch: stop apply, set `broken`, alert.
- Clock skew: use LSN, not timestamps, for ordering.

### 10.8 Add operational-monitoring requirements

Extend Section 10 with:

```json
{
  "replicaLagBytes": 12345,
  "replicaLagSeconds": 0.5,
  "lastAppliedLSN": "0/1234ABCD",
  "lastReceivedLSN": "0/1234ABCE",
  "slotActive": true,
  "walStatus": "reserved",
  "safeWalSize": 1073741824,
  "queueDepth": 0,
  "status": "active"
}
```

Add alert thresholds and a runbook for each.

### 10.9 Add read-routing consistency rules

Add to Section 6:

- Auto `rw` mode is eventually consistent.
- Session pinning rule: after a write in the same connection, route reads to primary for `read_your_writes_window_ms` (default 1000 ms).
- LSN compare opt-in mode: client can pass `min_lsn` and router delays or redirects until replica ≥ that LSN.
- `ro` disables reads from primary; `wo` disables reads from replica.

### 10.10 Add failover and promotion section

Add a "Promotion and Failover" section:

- Manual promotion only in Phase 1.
- Promotion steps: verify old primary fenced, update D1 primary record, detach replica from stream, set writable, rebuild old primary as replica.
- Split-brain prevention: primary lease, D1 single source of truth, automatic fencing via Container API.
- After promotion redirect all writes to new primary; existing `ro` reads transparently follow the new replica set.

### 10.11 Add pgoutput implementation details

Add a new Section 11 "pgoutput consumer implementation":

- Use protocol v2+ with `streaming=on`.
- Build relation cache and type cache keyed by OID.
- Handle Begin/Commit, Stream Start/Stop/Commit/Abort.
- Generate SQL with quoted identifiers.
- Idempotent apply using primary-key upserts.
- Support text mode initially; binary mode gated behind feature flag.

### 10.12 Remove or clarify inaccurate assumptions

- The spec says "request missing WAL events from primary" during cold start. This only works if the replication slot still holds that WAL; otherwise the replica must rebuild from the R2 baseline. Clarify or replace with "catch up from slot/Queue or rebuild from baseline".
- The spec says "If the slot is dropped, replica must be rebuilt from R2 baseline" — correct, but should include the automatic workflow.
- The spec implies that manual DDL sync is acceptable indefinitely. Operational reality requires automation; make it a hard requirement.

---

## Sources

1. [PostgreSQL Logical Replication](https://www.postgresql.org/docs/current/logical-replication.html)
2. [PostgreSQL Logical Decoding Concepts](https://www.postgresql.org/docs/current/logicaldecoding-explanation.html)
3. [PostgreSQL Logical Replication Message Formats](https://www.postgresql.org/docs/current/protocol-logicalrep-message-formats.html)
4. [PostgreSQL Logical Streaming Replication Protocol](https://www.postgresql.org/docs/current/protocol-logical-replication.html)
5. [PostgreSQL Streaming Replication Protocol](https://www.postgresql.org/docs/current/protocol-replication.html)
6. [PostgreSQL Replication Progress Tracking (replication origins)](https://www.postgresql.org/docs/current/replication-origins.html)
7. [PostgreSQL Logical Replication Failover](https://www.postgresql.org/docs/current/logical-replication-failover.html)
8. [PostgreSQL Logical Replication Monitoring](https://www.postgresql.org/docs/current/logical-replication-monitoring.html)
9. [PostgreSQL Logical Replication Restrictions](https://www.postgresql.org/docs/current/logical-replication-restrictions.html)
10. [PostgreSQL Logical Replication Conflicts](https://www.postgresql.org/docs/current/logical-replication-conflicts.html)
11. [PostgreSQL Logical Replication Architecture](https://www.postgresql.org/docs/current/logical-replication-architecture.html)
12. [PostgreSQL pg_replication_slots view](https://www.postgresql.org/docs/current/view-pg-replication-slots.html)
13. [PostgreSQL WAL Configuration](https://www.postgresql.org/docs/current/wal-configuration.html)
14. [PostgreSQL Monitoring Statistics System](https://www.postgresql.org/docs/current/monitoring-stats.html)
15. [AWS Aurora PostgreSQL Logical Replication Overview](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/AuroraPostgreSQL.Replication.Logical.html)
16. [AWS Aurora PostgreSQL Cross-Region Replicas](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/AuroraPostgreSQL.Replication.CrossRegion.html)
17. [Amazon RDS for PostgreSQL Read Replicas](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_PostgreSQL.Replication.ReadReplicas.html)
18. [Azure Database for PostgreSQL Flexible Server - Read Replicas](https://learn.microsoft.com/en-us/azure/postgresql/flexible-server/concepts-read-replicas)
19. [Google Cloud SQL - Logical Replication Setup](https://cloud.google.com/sql/docs/postgres/replication/configure-logical-replication)
20. [Google Cloud SQL - Configure External Replicas](https://cloud.google.com/sql/docs/postgres/replication/configure-replication-from-external)
21. [Cloudflare Queues](https://developers.cloudflare.com/queues/)
22. [Cloudflare Queues Delivery Guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/)
23. [Cloudflare Workers WebSockets API](https://developers.cloudflare.com/workers/runtime-apis/websockets/)
24. [Cloudflare D1](https://developers.cloudflare.com/d1/)
25. [Cloudflare Containers](https://developers.cloudflare.com/containers/)

---

*End of report.*
