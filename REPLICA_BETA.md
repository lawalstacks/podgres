# Podgres Read Replicas — Beta Documentation

**Status**: Beta (stable, production-tested)
**Date**: 2026-08-06
**Author**: Miiglu LTD

---

## Overview

Podgres read replicas provide low-latency reads by offloading `SELECT` traffic from the primary database. Replicas use **WAL-based logical replication** — the same pattern used by Supabase, Neon, and Xata.

**Key features:**
- Same URL for reads and writes (auto-routing via `?mode=` parameter)
- Near-zero replication lag (~1-3 seconds)
- Automatic failover if replica is broken
- DDL replication (schema changes propagate to replicas)

---

## Tier Limits

| Tier | Max Replicas | Price |
|------|-------------|-------|
| Free | 0 | $0/mo |
| Starter | 1 | $9/mo |
| Pro | 1 | $25/mo |
| Business | 2 | $79/mo |
| Enterprise | 4 | $249/mo |

**Free tier**: No replicas. Upgrade to Starter to enable.

---

## Quick Start

### 1. Create a replica

```bash
# Via API
curl -X POST https://podgres.lawalqozim.workers.dev/v1/databases/{clientId}/replicas \
  -H "Authorization: Bearer {token}" \
  -H "Content-Type: application/json" \
  -d '{"region": "auto"}'
```

Response:
```json
{
  "replicaId": "rep_drizzle-prod_abc123",
  "status": "provisioning"
}
```

### 2. Wait for activation

```bash
# Check status
curl https://podgres.lawalqozim.workers.dev/v1/databases/{clientId}/replicas/{replicaId}/status \
  -H "Authorization: Bearer {token}"
```

```json
{
  "replicaId": "rep_drizzle-prod_abc123",
  "status": "active",
  "region": "auto",
  "tier": "starter",
  "mode": "read_only"
}
```

### 3. Connect with mode routing

```typescript
import { Pool } from '@podgres/pg';

// Read-write (primary) — default
const rw = new Pool({ connectionString: 'wss://podgres.lawalqozim.workers.dev/v1/databases/{clientId}/ws?token={token}' });

// Read-only (replica)
const ro = new Pool({ connectionString: 'wss://podgres.lawalqozim.workers.dev/v1/databases/{clientId}/ws?token={token}&mode=ro' });

// Write-only (primary, no reads)
const wo = new Pool({ connectionString: 'wss://podgres.lawalqozim.workers.dev/v1/databases/{clientId}/ws?token={token}&mode=wo' });
```

---

## Routing Modes

| Mode | Target | Use Case |
|------|--------|----------|
| `rw` (default) | Primary | General purpose, transactions |
| `ro` | Replica | Read-heavy workloads, reporting |
| `wo` | Primary | Write-only, background jobs |

**How it works:**
- Mode is set at connection time (startup options or `?mode=` URL override)
- No per-statement SQL parsing — mode is connection-level
- If no replica exists, `ro` returns PostgreSQL error `57000` ("read-only connection requested but no replica is available")

---

## Replication Details

### Lag

| Metric | Typical | P99 |
|--------|---------|-----|
| DML replication (INSERT/UPDATE/DELETE) | 1-3s | 5s |
| DDL replication (CREATE/ALTER TABLE) | 1-3s | 5s |
| Cold start (replica restore) | 15-25s | 30s |

### Durability

- WAL events are written to **Cloudflare Queue** before delivery is considered successful
- Replica records applied LSN in D1 after each commit
- On restart, replica resumes from last durable checkpoint (no data loss)

### DDL Replication

Schema changes (`CREATE TABLE`, `ALTER TABLE`, etc.) are automatically replicated to all active replicas via the Router DO's `QueryInspector`.

**Note**: DDL must be issued over WebSocket (not REST) to trigger replication.

---

## API Reference

### Create replica

```
POST /v1/databases/{clientId}/replicas
```

**Request body:**
```json
{
  "region": "auto"  // optional, default "auto"
}
```

**Response (202):**
```json
{
  "replicaId": "rep_drizzle-prod_abc123",
  "status": "provisioning"
}
```

**Errors:**
- `403` — Tier does not support replicas (Free tier)
- `403` — Maximum replicas reached for tier
- `404` — Primary database not found

### List replicas

```
GET /databases/{clientId}/replicas
```

**Response:**
```json
{
  "replicas": [
    {
      "replicaId": "rep_drizzle-prod_abc123",
      "region": "auto",
      "tier": "starter",
      "status": "active",
      "mode": "read_only",
      "createdAt": "2026-08-06T12:00:00Z"
    }
  ]
}
```

### Get replica status

```
GET /databases/{clientId}/replicas/{replicaId}/status
```

**Response:**
```json
{
  "replicaId": "rep_drizzle-prod_abc123",
  "region": "auto",
  "tier": "starter",
  "status": "active",
  "mode": "read_only",
  "computeStatus": "running",
  "lsn": {
    "applied": "0/38000560",
    "lastHeartbeat": 1785617611
  }
}
```

### Rebuild replica

```
POST /databases/{clientId}/replicas/{replicaId}/rebuild
```

Forces a rebuild from the latest primary backup. Use when:
- Replica is `broken` or `stale`
- Replication lag is too high
- After primary restore

**Response:**
```json
{
  "ok": true,
  "replicaId": "rep_drizzle-prod_abc123",
  "status": "active"
}
```

### Delete replica

```
DELETE /databases/{clientId}/replicas/{replicaId}
```

Soft-deletes the replica (status → `deleted`). Associated resources (DO, Queue) are destroyed.

**Response:**
```json
{
  "status": "deleted",
  "replicaId": "rep_drizzle-prod_abc123"
}
```

### Debug replicator

```
GET /databases/{clientId}/replicas/{replicaId}/debug/replicator
```

Returns replicator sidecar status (for debugging replication lag).

---

## Connection Examples

### Node.js (pg driver)

```typescript
import { Pool } from 'pg';

const primary = new Pool({
  connectionString: 'wss://podgres.lawalqozim.workers.dev/v1/databases/{clientId}/ws?token={token}'
});

const replica = new Pool({
  connectionString: 'wss://podgres.lawalqozim.workers.dev/v1/databases/{clientId}/ws?token={token}&mode=ro'
});

// Write to primary
await primary.query('INSERT INTO users (name) VALUES ($1)', ['Alice']);

// Read from replica (may have slight lag)
const { rows } = await replica.query('SELECT * FROM users');
```

### Drizzle ORM

```typescript
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

const primaryPool = new Pool({
  connectionString: 'wss://podgres.lawalqozim.workers.dev/v1/databases/{clientId}/ws?token={token}'
});

const replicaPool = new Pool({
  connectionString: 'wss://podgres.lawalqozim.workers.dev/v1/databases/{clientId}/ws?token={token}&mode=ro'
});

const primaryDb = drizzle(primaryPool);
const replicaDb = drizzle(replicaPool);

// Write via primary
await primaryDb.insert(users).values({ name: 'Alice' });

// Read via replica
const users = await replicaDb.select().from(users);
```

---

## Beta Limitations

| Limitation | Impact | Workaround |
|-----------|--------|------------|
| Single-region only | Replicas in same region as primary | Multi-region planned for GA |
| No auto-routing | Mode must be set at connection time | Use separate pools for ro/rw |
| DDL via WebSocket only | REST DDL doesn't replicate | Issue schema changes over WS |
| No read-your-writes | Writes may not be immediately visible on replica | Use `rw` for read-after-write |
| No replica of replica | Replicas only replicate from primary | N/A |
| Cold start lag | 15-25s on first query after idle | Upgrade to paid tier for keep-alive |

---

## Architecture

```
┌─────────────────────────────────────────────────────────┐
│                      Application                        │
│                          │                              │
│                    PostgreSQL WS                         │
│                          │                              │
│                    ┌─────┴─────┐                        │
│                    │  Router   │                        │
│                    │    DO     │                        │
│                    └─────┬─────┘                        │
│                          │                              │
│              ┌───────────┼───────────┐                  │
│              │           │           │                  │
│         ┌────┴────┐ ┌────┴────┐ ┌────┴────┐            │
│         │ Primary │ │ Replica │ │ Replica │            │
│         │   DO    │ │   DO    │ │   DO    │            │
│         │   (rw)  │ │   (ro)  │ │   (ro)  │            │
│         └────┬────┘ └────┬────┘ └────┬────┘            │
│              │           │           │                  │
│         ┌────┴────┐      │           │                  │
│         │wal-agent│      │           │                  │
│         │(pub)    │      │           │                  │
│         └────┬────┘      │           │                  │
│              │           │           │                  │
│         ┌────┴───────────┴───────────┴────┐            │
│         │      Cloudflare Queue           │            │
│         │      (per-replica)              │            │
│         └─────────────────────────────────┘            │
└─────────────────────────────────────────────────────────┘
```

---

## Troubleshooting

### Replica not activating

1. Check primary is running: `GET /databases/{clientId}/status`
2. Check replica status: `GET /databases/{clientId}/replicas/{replicaId}/status`
3. If stuck in `provisioning`, try rebuild: `POST /databases/{clientId}/replicas/{replicaId}/rebuild`

### Replication lag high

1. Check replicator status: `GET /databases/{clientId}/replicas/{replicaId}/debug/replicator`
2. If lag > 60s, rebuild replica
3. If lag persists, check primary WAL generation (heavy write load)

### Read-only connection rejected

Error `57000`: "read-only connection requested but no replica is available"

1. Check if replica exists: `GET /databases/{clientId}/replicas`
2. Check if replica status is `active`
3. If no active replica, create one or use `rw` mode

---

## Next Steps (GA)

- [ ] Multi-region replicas
- [ ] Auto-routing (per-statement mode detection)
- [ ] Replica scaling (read pool)
- [ ] Cross-region replication
- [ ] Point-in-time recovery from replica

---

## Related Docs

- `REPLICA_SPEC.md` — Full engineering spec
- `WAL_AGENT_RELIABILITY_SPEC.md` — WAL agent fixes
- `PER_REPLICA_QUEUE_SPEC.md` — Queue architecture
- `WS_ROUTING_SPEC.md` — WebSocket routing
