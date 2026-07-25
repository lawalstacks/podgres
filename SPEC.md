# Podgres — Edge Database for Cloudflare Workers

**Status**: Production Beta  
**Date**: 2026-07-20  
**Author**: Miiglu LTD

---

## 1. Product Positioning

**Podgres is an edge-hosted Postgres for Cloudflare Workers**, not a general-purpose DBaaS.

### Core Value
- Your Postgres runs inside a Cloudflare Container, on Cloudflare's network
- Workers connect via HTTP (native) in <1ms — not 50-150ms to AWS-hosted alternatives
- Built-in REST query API with proper JSON typing and parameterized queries
- psql/ORM access available for power users (via cloudflared)

### Why not "paste this connection string"?
Cloudflare's edge only forwards HTTP/HTTPS on free plans. Direct TCP (psql) requires Spectrum ($25/mo). We skip that problem by making **HTTP the primary interface** — which works natively through Cloudflare's edge for free.

---

## 2. Architecture Overview

```
                            Cloudflare Edge
┌────────────────────────────────────────────────────────────────────────────┐
│  User's App / drizzle-kit / Prisma / TypeORM / curl                           │
│  ┌────────────────────────────────────────────────────────────────┐       │
│  │ HTTP: POST /query { sql, params }                             │       │
│  │  WS:  wss://.../v1/databases/:id/ws  (pg wire protocol)      │       │
│  └───────────────────┬────────────────────────┬──────────────────┘       │
│                      │ HTTP                   │ WS                       │
│                      ▼                        ▼                          │
│  ┌────────────────────────────────────────────────────────────────┐      │
│  │ PodgresSandbox (Container DO)                                   │      │
│  │                                                                 │      │
│  │  HTTP: ──→ write JSON file ──→ sql-bridge -file query.json     │      │
│  │  WS:   ──→ tunnel WS to :5434 ──→ sql-bridge --ws (go)        │      │
│  │                                         │ pgx                    │      │
│  │                                         ▼                        │      │
│  │                                   ┌──────────┐                   │      │
│  │                                   │PostgreSQL│                   │      │
│  │                                   │16 :5433  │                   │      │
│  │                                   │local NVMe│                   │      │
│  │                                   └────┬─────┘                   │      │
│  │                                        │                         │      │
│  │                                   ┌────▼─────┐                   │      │
│  │                                   │  WAL-G   │──▶ R2 (S3)       │      │
│  │                                   └──────────┘                   │      │
│  │                                                                 │      │
│  │  PgBouncer (:5432) ── HTTP queries only. WS bypasses            │      │
│  │                       (direct to Postgres :5433 for LISTEN/NOTIFY)│      │
│  └────────────────────────────────────────────────────────────────┘      │
│                                                                          │
│  Control Plane (Worker)                                                   │
│  ┌────────────────────────────────────────────────────────────────┐      │
│  │  PodgresDO → provision, destroy, status                        │      │
│  │  D1 → metadata (Drizzle ORM)                                   │      │
│  │  R2 → WAL archives (S3-compatible)                             │      │
│  └────────────────────────────────────────────────────────────────┘      │
└──────────────────────────────────────────────────────────────────────────┘
```

### PgBouncer Role

PgBouncer (`pool_mode = transaction`) sits between sql-bridge and Postgres for **HTTP queries only**. It pools Postgres connections so 100 concurrent HTTP queries don't exhaust `max_connections`.

WebSocket connections bypass PgBouncer and connect **directly to Postgres (:5433)** for two reasons:

1. **LISTEN/NOTIFY support** — PgBouncer in `transaction` mode drops LISTEN registrations after each command, making pub/sub impossible. Direct Postgres preserves session state.
2. **No pooling benefit** — Each WS is already persistent (1 WS = 1 TCP, long-lived). PgBouncer can't multiplex them. Direct connection costs the same Postgres slot.

The trade-off: each WS consumes one `max_connections` slot. In practice this is fine — WS connections are user-driven (drizzle-kit, app server), not idle-held.

### Connectivity Matrix

| Interface | Works now? | User setup | Use case |
|---|---|---|---|
| HTTP Query API (`POST /query`) | ✅ Free | API Key (`Authorization: Bearer pod_v1_*`) | Apps, Workers, curl |
| sql-bridge (Go) query engine | ✅ Free | Same | Production-grade SQL→JSON |
| Multi-statement SQL | ✅ Free | Same | Batch DDL/DML in one request |
| Transactions (BEGIN/COMMIT) | ✅ Free | Same | Atomic multi-statement ops |
| API Key Management | ✅ Free | `POST /api-keys` | Create/list/delete scoped keys |
| Outerbase Studio (web SQL) | ✅ Free | Connect to localhost:5432 branch | Browser-based DB admin |
| `@podgres/pg` (WS pg protocol) | ✅ Free | `pg` overrides → connection string | ORMs, drizzle-kit, migrations |
| Concurrent WS connections | ✅ Free | Same | Multi-client apps, connection pools |
| LISTEN/NOTIFY (pub/sub) | ✅ Verified | WS `@podgres/pg` only | Real-time push, cache invalidation, job queues |
| Branch-to-Browser (`podgres dev`) | ✅ Free | `npm i -g @podgres/cli` | Local psql/IDE against cloud snapshot |
| psql via cloudflared | TBD | Install cloudflared | Power users, debugging |
| Direct psql (no client) | ❌ Needs Spectrum ($25/mo) | None | Production launch |

---

## 3. HTTP Query API

The primary interface. Sandbox writes {sql, params} to a temp JSON file, calls `sql-bridge` (Go binary with pgx), returns proper JSON with typed values.

```http
POST /v1/databases/:id/query
Content-Type: application/json

{ "sql": "SELECT * FROM users WHERE id = $1", "params": [1] }
```

**Response**:
```json
{
  "rows": [
    {
      "id": 1,
      "name": "Alice",
      "email": "alice@example.com",
      "created_at": "2026-07-15T12:00:00Z",
      "score": 95.5,
      "tags": ["admin", "premium"],
      "metadata": {"plan": "pro", "seats": 5},
      "active": true
    }
  ],
  "rowCount": 1,
  "fields": ["id", "name", "email", "created_at", "score", "tags", "metadata", "active"]
}
```

### How it works
1. User sends HTTPS POST with `{"sql": "...", "params": [...]}`
2. Worker fetches the DO stub for the client's database
3. DO writes `{sql, params}` to `/tmp/podgres_query.json` inside the container
4. DO execs `sql-bridge -file /tmp/podgres_query.json`
5. sql-bridge (Go + pgx) connects to Postgres on :5433 directly, executes parameterized query
6. pgx maps Postgres types to native Go types, serializes to JSON
7. DO parses stdout JSON, returns to client

### Multi-statement & Transactions
- Multi-statement SQL (e.g. `CREATE TABLE; INSERT; SELECT`) is detected by sql-bridge and executed via the simple query protocol, returning an array of per-statement results
- Transactions (`BEGIN; ...; COMMIT;`) work natively — all statements in a single request share the same connection
- Single statements with params use the extended query protocol (prepared statements) for type safety and injection prevention

### Type Mapping (production-grade)

Postgres type → JSON type:

| Postgres | JSON | Example |
|---|---|---|
| `int2`, `int4`, `int8` | `number` | `42` |
| `float4`, `float8`, `numeric` | `number` | `3.14` |
| `text`, `varchar` | `string` | `"hello"` |
| `bool` | `boolean` | `true` |
| `timestamp`, `timestamptz` | `string` (ISO 8601) | `"2026-07-15T12:00:00Z"` |
| `date` | `string` | `"2026-07-15"` |
| `json`, `jsonb` | `object` | `{"key": "val"}` |
| `int[]`, `text[]` | `array` | `[1, 2, 3]` |
| `bytea` | `string` (base64) | `"SGVsbG8="` |
| `NULL` | `null` | `null` |

This is a significant improvement over CSV parsing which flattens everything to strings.

### Safety
- **Parameterized queries** — user input passed via `$1, $2` placeholders, never concatenated
- **Statement timeout** — 30s max per query (configurable)
- **SQL validation** — Go binary validates SQL before execution
- No shell injection — SQL passed via file, not shell arguments

---

## 4. Container Lifecycle

### First Boot (New Database)

```typescript
// Inside doProvision():
// 1. setupWalGEnv() — write WAL-G env + wrapper script
// 2. Check R2 for existing backup (backupList from env.ARCHIVE)
// 3a. If backup exists: backup-fetch LATEST → recovery.signal → chown
// 3b. If no backup: initdb → postgresql.conf
// 4. Start Postgres on :5433
// 5. Wait pg_isready
// 6. If fresh: create user + database, WAL-G backup-push
// 7. If restored: wait for recovery to complete
// 8. Start PgBouncer on :5432
// 9. Query API is live (sql-bridge → Postgres)
```

### Cold Start / Restore (After Container Eviction)

```typescript
// In handleQuery() — ensurePostgres(clientId):
// 1. Check pg_isready — if Postgres is running, proceed
// 2. If not running: verify has_backup flag in DO storage
// 3. setupPgBackRestConfig() — recreate config (fresh container has no state)
// 4. pgbackrest --delta restore — download from R2
// 5. Write postgresql.conf (with recovery_target_action = promote) + recovery.signal + chown
// 6. pg_ctl start — Postgres replays WAL in recovery mode
// 7. Wait pg_isready (up to 60s with 500ms polling)
// 8. Check pg_is_in_recovery() until it returns false
// 9. If still in recovery after 60s: pg_promote(wait := true, wait_seconds := 60)
// 10. Start PgBouncer
// 11. Query API is live
```

> **Recovery Optimization**: 500ms polling loop, up to 60s worst case (was 120s). Force promote after 60s if stuck. If PG was already running, breaks immediately with no wait.

> **Schema Mismatch Retry**: If first query after wake fails with SQLSTATE 42703 (column missing) or 42P01 (table missing), auto-retries once after 2s delay.

> **`recovery_target_action = promote`** is set in `postgresql.conf`. When Postgres finishes replaying WAL segments on cold start, it automatically promotes itself to read-write mode instead of staying in read-only recovery. Without this, the database is stuck read-only until manually promoted with `pg_ctl promote`.

### Graceful Shutdown (stop endpoint)

```typescript
// POST /v1/databases/:id/stop:
// 1. setupWalGEnv() — recreate env files
// 2. WAL-G backup-push (final base backup → R2)
// 3. destroy() — fully evict container
// Next query triggers restore from R2
```

### Full Destroy

```typescript
// POST /v1/databases/:id/destroy:
// 1. WAL-G backup-push (final base backup → R2)
// 2. pg_ctl stop -m fast
// 3. pkill pgbouncer
// 4. destroy() — remove container
// 5. PodgresDO: soft-delete D1 row, delete R2 objects
```

---

## 5. Data Flow

### Provisioning

```
Client → POST /v1/databases { clientId, region, tier }
  → Hono validates
  → PodgresDO.provisionSandbox()
    → Drizzle INSERT databases { status: "provisioning" }
    → PodgresSandbox.doProvision()
      → initdb → postgresql.conf → start Postgres
      → CREATE USER podgres → CREATE DATABASE podgres
      → WAL-G backup-push (base backup → R2)
      → Start PgBouncer
      → Store config (user, password) in DO storage
  → Drizzle UPDATE databases { status: "active" }
  → Drizzle INSERT credits
```

### Query

```
Client → POST /v1/databases/:id/query { sql, params }
  → Hono checks D1 (status must be "active")
  → PodgresSandbox.fetch('/query')
    → writeFile(/tmp/podgres_query.json, { sql, params })
    → exec('sql-bridge -file /tmp/podgres_query.json -db podgres')
    → sql-bridge connects to PgBouncer :5432
    → pgx executes parameterized query
    → pgx maps types: timestamps→ISO, jsonb→object, arrays→[], NULL→null
    → JSON stdout → DO parses → Response
```

### Backup (Continuous)

```
Postgres completes WAL segment
  → archive_command = /usr/local/bin/wal-g-wrapper.sh wal-push %p
  → WAL-G compresses segment (lz4)
  → Uploads to R2 via S3-compatible API
  → Base backups on first boot + destroy
  → Full PITR recovery from R2 on cold start
```

---

## 6. R2 Backup System (Production-Grade)

### Why R2 makes Podgres production-grade

| Feature | What it provides |
|---|---|
| **Crash recovery** | Cold-start a new container by restoring the latest base backup + WAL from R2 |
| **Point-in-time recovery** | WAL archive from R2 can replay to any timestamp (the foundation of PITR) |
| **Zero data loss** | Every committed transaction is archived via `archive_command` before it's acknowledged |
| **Geo-distributed** | R2 replicates across Cloudflare's global network — not a single-region SPOF |
| **No egress fees** | R2 has zero egress costs; restoring to a container in any region is free |
| **Container sleep is safe** | Postgres shuts down, but R2 holds every WAL segment. On wake: restore + replay |

### How it works

1. **Continuous archiving**: `postgresql.conf` sets `archive_mode = on` with `archive_command = 'pgbackrest archive-push %p'`. Every time Postgres finishes a WAL segment (or every `archive_timeout = 30s`), it's compressed (zstd) and uploaded to R2.

2. **Base backups**: `pgbackrest --type=full backup` runs on first boot (after initdb), and `pgbackrest --type=diff backup` runs periodically. A base backup is the starting point for recovery; WAL segments replay on top.

3. **Restore**: On cold start, `pgbackrest --delta restore` downloads only changed blocks from R2, then Postgres replays all WAL segments in recovery mode.

> **WAL-G + R2 credential gotcha**: WAL-G uses Go SDK v1 which reads `AWS_ENDPOINT` (NOT `AWS_ENDPOINT_URL`). Using the wrong env var silently sends backup traffic to real AWS S3 instead of R2, causing hangs.

4. **Storage layout in R2**:
   ```
   podgres-archive/
     clients/
       test-c11/
         archive/
           podgres/
             16-1/
               0000000100000000/  ← WAL segments (zstd compressed)
         backup/
           podgres/
             20260724-133947F/   ← Full backup
             backup.info          ← Backup metadata
   ```

### Production readiness checklist

- [x] Base backup on first boot
- [x] Continuous WAL archiving (every 30s or on segment switch)
- [x] Base backup on destroy and stop
- [x] Cold-start recovery from R2
- [x] Restore verified (data survives container eviction)
- [x] pgBackRest delta restore (faster than full restore)
- [x] pgBackRest hardlink mode (reuse identical blocks)
- [x] WAL recycling via wal_keep_size=256
- [x] Disk guard prevents disk full (80% soft, 95% hard)
- [ ] WAL-G backup verification cron (periodic restore test)
- [ ] Encryption at rest (R2 server-side encryption)
- [ ] PITR restore API endpoint

---

## 7. API Routes

### `POST /v1/databases`
Create a new database.

```json
{ "clientId": "acme", "region": "weur", "tier": "free" }
```

**Response 201**:
```json
{ "id": "uuid", "clientId": "acme", "region": "weur", "status": "provisioning" }
```

### `GET /v1/databases/:id`
Get database status.

```json
{
  "id": "uuid",
  "clientId": "acme",
  "region": "weur",
  "status": "active",
  "createdAt": "2026-07-15T00:00:00Z"
}
```

### `POST /v1/databases/:id/query`
Execute SQL query with parameterized params.

```json
{ "sql": "SELECT NOW()", "params": [] }
```

```json
{
  "rows": [{ "now": "2026-07-15T12:00:00Z" }],
  "rowCount": 1,
  "fields": ["now"]
}
```

### `POST /v1/databases/:id/query`
Execute SQL query. Requires `Authorization: Bearer pod_v1_*` header.

```json
{ "sql": "SELECT NOW()", "params": [] }
```

### `POST /v1/databases/:id/stop`
Evict the container with a final backup. Next query triggers restore from R2.

```json
{ "status": "stopped" }
```

### `DELETE /v1/databases/:id`
Destroy database. Runs WAL-G base backup, stops Postgres, deletes R2 data, soft-deletes D1 row.

### `POST /v1/databases/:id/api-keys`
Create a new API key. Requires existing key if keys already exist.

```json
{ "name": "production" }
```

**Response**:
```json
{ "key": "pod_v1_...", "keyId": "k_abc12345", "name": "production", "createdAt": 1700000000000 }
```

### `GET /v1/databases/:id/api-keys`
List API keys (returns keyId + name only, not the key itself).

### `DELETE /v1/databases/:id/api-keys/:keyId`
Delete an API key. Cannot delete the last remaining key.

### `GET /v1/databases/:id/debug`
Get sandbox status (includes apiKey on first provision).

### `POST /v1/databases/:id/restore`
PITR restore to timestamp (future).

---

## 8. The sql-bridge Binary

A **Go CLI tool** (`podgres/sql-bridge/`) that runs inside the container:

### Why Go instead of psql --csv
- `psql --csv` flattens everything to strings — no type info
- CSV breaks on commas in values, arrays, NULLs
- Shell escaping SQL strings is error-prone and dangerous
- Go binary uses pgx — proper Postgres wire protocol, type-safe, parameterized

### Multi-statement detection
sql-bridge detects multi-statement SQL by checking for a `;` followed by non-whitespace content. Single statements use the extended query protocol (prepared statements with typed params). Multi-statement queries use the simple protocol (`conn.PgConn().Exec()`) which supports batch DDL/DML and transactions.

### Build
- Compiled with `CGO_ENABLED=0 go build` for a fully static binary
- Built via Docker `golang:1.23` image (Go not needed locally)
- Binary copied into container image at `/usr/local/bin/sql-bridge`

### Usage
```bash
# Via JSON file (safe, no shell escaping)
sql-bridge -file /tmp/query.json -db podgres -timeout 30

# /tmp/query.json:
# { "sql": "SELECT $1::int AS num", "params": [42] }

# Via flags (CLI usage)
sql-bridge -sql "SELECT NOW()" -db podgres -port 5433 -timeout 10
```

---

## 9. ORM Compatibility

### Approach: `@podgres/pg` — Drop-in `pg` replacement

Rather than building per-ORM adapters for each framework, Podgres bundles `pg` source code with a WebSocket transport override. Any tool depending on `pg` — drizzle-kit, TypeORM, Sequelize, Knex — works via npm `overrides`:

```json
{
  "overrides": {
    "pg": "npm:@podgres/pg@^0.1.0"
  }
}
```

The package exports `Client`, `Pool`, `PoolClient` — same API surface as `pg`. Internally, `net.Socket` is replaced by a WebSocket socket (esbuild net-alias plugin). Connection:

```
postgresql://podgres:POD_V1_API_KEY@podgres.YOUR_WORKER.workers.dev:443/DATABASE_ID
```

### Status

| ORM / Tool | Status | How |
|---|---|---|
| **drizzle-kit generate** | ✅ Working | `npx drizzle-kit generate` over WebSocket |
| **drizzle-kit migrate** | ✅ Working | `npx drizzle-kit migrate` over WebSocket |
| **drizzle-kit push** | ✅ Working | `npx drizzle-kit push` over WebSocket |
| **Drizzle ORM queries** | ✅ Working | Via `@podgres/pg` Client/Pool |
| **Concurrent queries** | ✅ Working | 100 connections × 3 queries, 99% success |
| **Transactions** | ✅ Working | `BEGIN`/`COMMIT` over persistent WebSocket |
| **TypeORM** | 🔜 Untested | Should work via pg driver swap |
| **Sequelize** | 🔜 Untested | Should work via pg driver swap |
| **Knex** | 🔜 Untested | Should work via pg driver swap |
| **Prisma** | ✅ Working | `PrismaPg` adapter + `@podgres/pg` via npm override (Pool WS) |
| **psql** | ❌ Needs Spectrum ($25/mo) | Direct TCP not available on free edge |

### How it works

```
drizzle-kit → require('pg') → @podgres/pg (via overrides)
  → client.query(sql, params)
  → bundled pg source generates PG wire protocol frames
  → WebSocketSocket (net.Socket replacement) sends frames via wss://
  → Worker route handler → DO /prepare-ws (auth + bridge start)
  → getSandbox(ns, id).wsConnect(req, 5434)
  → base Sandbox class tunnels WS to container:5434
  → sql-bridge --ws (Go, persistent pgx connection per WS)
  → PgBouncer :5432 → Postgres :5433
```

No per-ORM adapter needed. The pg wire protocol is the universal interface.

### Prisma Support (v2)

Prisma uses its own query engine, not `pg` directly. However, `@prisma/adapter-pg` accepts a `pg.Pool` or `pg.PoolConfig` and delegates queries through it. With the npm override, Prisma's adapter uses `@podgres/pg` Pool for WebSocket transport.

**Key gotcha:** `instanceof pg.Pool` fails across npm override boundaries — the adapter's `pg2.Pool` and our `@podgres/pg` Pool resolve from different module paths. Passing a Pool instance to `PrismaPg` causes the adapter to treat it as a config object and create a broken pool.

**Solution:** Pass a connection string config (not a Pool instance) to `PrismaPg`:
```typescript
const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL!,
});
```

**Schema push:** Prisma's schema engine is a native binary that connects via raw TCP — it can't use our WebSocket transport. Schema must be applied via the HTTP query endpoint using `prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script` to generate SQL.

**Setup:**
```json
{
  "overrides": { "pg": "npm:@podgres/pg@^0.3.1" }
}
```
```typescript
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
const prisma = new PrismaClient({ adapter });
```

### Prisma Cold Start Benchmark

**Test database:** `test-prisma` (users + posts, pgBackRest backup)

| Metric | Value |
|--------|-------|
| Cold start (stop → query) | **10.7s** |
| Warm query (GET /users) | 0.4s |
| Warm create (POST /users) | 0.2s |
| First query after idle | 2.0-3.6s (pool reconnection) |

### Prisma Concurrent Benchmark (100 swarm)

| Concurrency | Time | Throughput | Success |
|---|---|---|---|
| 10 (warm) | 431ms | 23.2 req/s | 100% |
| 25 | 1.4s | 18.2 req/s | 96% |
| 50 | 3.8s | 13.3 req/s | 100% |
| 100 | 4.8s | 21.0 req/s | 99% |

The ~1% failure rate is cold WS connection retries (handled by `@podgres/pg` retry logic).

---

## 10. TCP-to-WebSocket Bridge (Prisma CLI)

Prisma's schema engine (`prisma db push`, `prisma migrate dev`) is a native Rust binary that connects to PostgreSQL via raw TCP. It cannot use our WebSocket transport. This breaks all schema management commands.

### Solution: Local TCP→WebSocket Proxy

A lightweight Node.js TCP server that listens on `localhost:5432` (or configurable port) and forwards PostgreSQL wire protocol traffic over WebSocket to Podgres.

```
Prisma CLI (schema-engine)
  → TCP connect to localhost:5432
  → Bridge (Node.js net.Server)
  → WebSocket to podgres.lawalqozim.workers.dev/v1/databases/:id/ws
  → Worker → sql-bridge → PostgreSQL
```

This is the reverse of `@podgres/pg`: where `@podgres/pg` replaces `net.Socket` with WebSocket on the client side, the bridge accepts TCP on the server side and forwards over WebSocket.

### What becomes possible

| Command | Without Bridge | With Bridge |
|---------|---------------|-------------|
| `prisma db push` | ❌ TCP timeout | ✅ |
| `prisma migrate dev` | ❌ TCP timeout | ✅ |
| `prisma migrate deploy` | ❌ TCP timeout | ✅ |
| `prisma migrate status` | ❌ TCP timeout | ✅ |
| `prisma db seed` | ❌ TCP timeout | ✅ |
| `prisma studio` | ❌ TCP timeout | ✅ |
| `psql` | ❌ TCP timeout | ✅ |

### Architecture

```
┌─────────────────────────────────────────────────┐
│  User's machine                                  │
│                                                  │
│  prisma db push ──TCP──→ Bridge (:5432)          │
│  psql          ──TCP──→ Bridge (:5432)          │
│                              │                   │
│                         WebSocket                │
│                              │                   │
└──────────────────────────────┼───────────────────┘
                               │
                          Podgres Worker
                               │
                          sql-bridge
                               │
                          PostgreSQL
```

### Implementation

```typescript
// packages/bridge/src/index.ts
import * as net from 'net';
import WebSocket from 'ws';

const PORT = parseInt(process.env.BRIDGE_PORT || '5432');
const PODGRES_URL = process.env.PODGRES_URL!; // wss://.../v1/databases/:id/ws
const API_KEY = process.env.PODGRES_API_KEY!;

const server = net.createServer((tcpSocket) => {
  const ws = new WebSocket(PODGRES_URL, {
    headers: { Authorization: `Bearer ${API_KEY}` },
  });

  ws.on('open', () => {
    // Forward TCP → WS
    tcpSocket.on('data', (data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    });
    // Forward WS → TCP
    ws.on('message', (data) => {
      tcpSocket.write(data as Buffer);
    });
  });

  ws.on('close', () => tcpSocket.destroy());
  tcpSocket.on('close', () => ws.close());
  ws.on('error', () => tcpSocket.destroy());
  tcpSocket.on('error', () => ws.close());
});

server.listen(PORT, () => {
  console.log(`Podgres bridge listening on localhost:${PORT}`);
});
```

### Usage

```bash
# Start bridge
PODGRES_URL=wss://podgres.lawalqozim.workers.dev/v1/databases/test-prisma/ws \
PODGRES_API_KEY=pod_v1_R75b... \
npx podgres-bridge

# In another terminal — Prisma works transparently
DATABASE_URL=postgres://podgres:pod_v1_R75b...@localhost:5432/test-prisma \
npx prisma db push
```

### Connection String Rewriting

The bridge rewrites the connection string to point at localhost:
```
Original:  postgres://podgres:pod_v1_...@podgres.lawalqozim.workers.dev/test-prisma
Rewritten: postgres://podgres:pod_v1_...@localhost:5432/test-prisma
```

The bridge extracts the database ID from the original hostname/path and uses it to construct the WebSocket URL.

---

## 12. Storage Schema

```typescript
export const databases = sqliteTable('databases', {
  id: text('id').primaryKey(),
  clientId: text('client_id').notNull().unique(),
  region: text('region').notNull(),
  tier: text('tier').notNull().default('free'),
  status: text('status').notNull().default('provisioning'),
  connectionString: text('connection_string'),
  tunnelHostname: text('tunnel_hostname'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  deletedAt: integer('deleted_at', { mode: 'timestamp' }),
});
```

---

## 13. Extensions

All extensions verified working on `standard-1` (PostgreSQL 16.14, Ubuntu 22.04 jammy, PGDG apt repo):

### Tier 1 — Core (included)
| Extension | Type | Version | Verified |
|-----------|------|---------|----------|
| pg_stat_statements | `shared_preload_libraries` + `CREATE EXTENSION` | 1.10 | ✅ Query tracking, stats reset |
| pg_cron | `shared_preload_libraries` + `CREATE EXTENSION` | 1.6 | ✅ `cron.job` table |
| pgaudit | `shared_preload_libraries` + `CREATE EXTENSION` | 16.1 | ✅ Available |
| pg_hint_plan | `shared_preload_libraries` + `CREATE EXTENSION` | — | ✅ Available |

### Tier 2 — Optional (apt packages + `CREATE EXTENSION`)
| Extension | Version | Verified | Use case |
|-----------|---------|----------|----------|
| pgvector | 0.8.5 | ✅ `ARRAY[1,2,3]::vector`, L2 distance | AI/vector search, RAG |
| postgis | 3.6.4 | ✅ `ST_MakePoint`, `ST_AsText` | Geospatial, location queries |
| pgrouting | — | ✅ `CREATE EXTENSION` | Routing, network analysis |
| h3 | 4.2.3 | ✅ `h3_cell_to_boundary`, etc. | Uber H3 hex grid geospatial |
| pg_partman | 5.4.3 | ✅ `CREATE EXTENSION` | Automatic table partitioning |
| pg_repack | 1.5.3 | ✅ `CREATE EXTENSION` | Online table bloat removal |
| hypopg | 1.4.3 | ✅ `hypopg_create_index` | Hypothetical indexes for EXPLAIN |
| rum | 1.3 | ✅ `CREATE EXTENSION` | Full-text search index balancing |

### Extension Architecture
- **Preload extensions** (`shared_preload_libraries = 'pg_stat_statements,pg_cron,pgaudit,pg_hint_plan'`): Hook into Postgres process — must be loaded at startup via `shared_preload_libraries`. These are set in `generatePostgresConf()`.
- **Standard extensions**: Just need `CREATE EXTENSION` in the target database. Added in both provision and restore paths.
- `podgres` database and `template1` both get `pg_stat_statements` so new databases inherit it.
- Other extensions created as needed per-database.

---

## 14. Tier Architecture

### 12.1 Instance Types

Five container classes, each with dedicated instance type:

| Tier | Instance Type | vCPU | RAM | Disk | Sleep After | Max Connections |
|------|--------------|------|-----|------|------------|----------------|
| Free | `basic` | 1/4 | 1 GB | 4 GB | 5m | 10 |
| Starter | `standard-1` | 1/2 | 4 GB | 8 GB | 30m | 25 |
| Pro | `standard-2` | 1 | 6 GB | 12 GB | 2h | 50 |
| Business | `standard-3` | 2 | 8 GB | 16 GB | 24h | 75 |
| Enterprise | `standard-4` | 4 | 12 GB | 20 GB | never | 100 |

### 12.2 Auto-Tuning (pgTune)

Each tier auto-tunes Postgres based on its spec RAM:

| Parameter | Formula | Free | Starter | Pro |
|-----------|---------|------|---------|-----|
| `shared_buffers` | 25% of 80% RAM | 205 MB | 819 MB | 1.2 GB |
| `effective_cache_size` | 60% of 80% RAM | 492 MB | 1.97 GB | 2.9 GB |
| `work_mem` | floor at 64 MB | 64 MB | 64 MB | 64 MB |

### 12.3 Container Isolation

Each client gets a dedicated Sandbox container + Postgres + PgBouncer + pgBackRest. No shared Postgres processes. Containers are evicted after `sleepAfter` inactivity and restored from R2 backup on next query.

### 12.4 Disk Guard

Physical disk usage is measured via `df` and enforced per tier using `TIERS[tier].diskMB` as the denominator. Users never see raw disk space — they see logical storage (GB-month) like Neon.

**Key fix**: Both `/health` and `/usage` endpoints now use the same calculation as the guard: `disk.usedMB / TIERS[tier].diskMB`. Previously `/usage` used physical disk total (`df` total), causing inconsistent percentages.

| Threshold | Behavior |
|-----------|----------|
| < 80% | Normal operation |
| 80–94% | **Writes paused** — SELECT still works, INSERT/UPDATE/DELETE/DDL rejected with HTTP 507 |
| ≥ 95% | **All queries blocked** — upgrade or delete data required |

Every query response includes `X-Disk-Used-MB`, `X-Disk-Limit-MB`, `X-Disk-Percent` headers. The `/health` endpoint returns `disk` object with `degraded` status at 95%. The `/usage` endpoint returns `disk` with warning at 80%+.

**Why physical disk > logical DB size**: PostgreSQL WAL (Write-Ahead Log), pgBackRest archives, indexes overhead, and temp files consume disk beyond `pg_database_size()`. A 200MB logical database can consume 1-2GB physical disk with heavy write activity.

### 12.5 WAL Pruning & Restore Optimization

**WAL (Write-Ahead Log)** accumulates between checkpoints. On a busy database, WAL can grow before being archived and recycled. Three mechanisms work together:

1. **PG WAL recycling** (automatic): After `archive_command` confirms WAL is safe in R2, PG recycles old segments beyond `wal_keep_size`.
2. **pgBackRest archive-push** (async): Ships WAL to R2 via `archive_command`, non-blocking.
3. **Disk guard** (80%/95%): Safety net if WAL accumulates faster than recycling.

**pgBackRest configuration** (optimized for serverless cold-start):

| Setting | Value | Purpose |
|---------|-------|---------|
| `compress-type=zst` | zstd | Fastest modern compression |
| `compress-level=3` | 3 | Balance speed vs ratio |
| `delta=y` | yes | Only restore changed blocks (not full backup) |
| `start-fast=y` | yes | Start backup immediately, no checkpoint wait |
| `repo1-bundle=y` | yes | Bundle files into fewer S3 objects |
| `repo1-hardlink=y` | yes | Reuse identical blocks across backups |
| `process-max=4` | 4 | Parallel compress/transfer (was 2) |
| `archive-async=y` | yes | WAL archiving doesn't block PG |
| `archive-timeout=30` | 30s | Force WAL archive every 30s (was 60) |
| `archive-push-queue-max=10GB` | 10GB | Max WAL queue before blocking |
| `wal_keep_size=256` | 256MB | PG retains max 256MB local WAL (was 1024) |

**Cold-start restore optimizations**:
- `process-max=4`: 2x faster parallel download/apply during restore
- `repo1-hardlink=y`: Reuse identical blocks across backups (reduces download size)
- Recovery wait reduced from 120s to 60s before force promote
- `archive-timeout=30`: Smaller WAL segments = faster recovery apply

**Cold-start restore flow**:
1. `pgbackrest --delta restore` — downloads only changed blocks from R2
2. WAL replay — applies archived WAL segments
3. pg_promote — if stuck in recovery after 60s, force promotion
4. Total cold-start: ~9s via HTTP, ~25s via WebSocket (includes DO boot)

**WAL pruning happens automatically**:
1. Checkpoint completes → old WAL segments marked recyclable
2. `archive-push` ships WAL to R2 asynchronously (archive-timeout=30s)
3. Post-checkpoint, PG recycles WAL beyond `wal_keep_size=256` locally
4. If archiving falls behind, `archive-push-queue-max=10GB` caps disk usage
5. Disk guard at 80% pauses writes as safety net

**For production workloads** (paid tiers), periodic diff backups reduce WAL accumulation window. A diff backup every hour means restore only replays 1 hour of WAL instead of days.

---

## 15. Production Readiness

### Phase Summary

| Phase | Area | Status |
|-------|------|--------|
| **Alpha** | Core infrastructure (container, provisioning, HTTP API, R2 backup, tiers, auth) | ✅ Complete |
| **Beta** | ORM compatibility (WebSocket, `@podgres/pg`, drizzle-kit, LISTEN/NOTIFY, recovery) | ✅ Complete |
| **GA** | Developer experience (`@podgres/client`, docs, billing) | ✅ In progress |
| **Post-GA** | Extras (Outerbase, Prisma, Spectrum, branching, replicas) | 🔜 Future |

### Alpha — Core Infrastructure

| # | What | Status |
|---|---|---|
| 1 | Container: PostgreSQL 16 + PgBouncer + WAL-G + pgvector, postgis, extensions | ✅ |
| 2 | Provisioning pipeline (DO + Sandbox — initdb, user, database) | ✅ |
| 3 | HTTP Query API (sql-bridge Go binary with pgx, typed JSON) | ✅ |
| 4 | Multi-statement SQL + transaction support | ✅ |
| 5 | R2 backup system (WAL archiving + base backup + cold-start restore) | ✅ |
| 6 | Container eviction on idle + auto-restore from R2 | ✅ |
| 7 | Tier system (free/starter/pro/business/enterprise) + auto-tuning (pgTune) | ✅ |
| 8 | API Key authentication (pod_v1_* + sha256 Bearer auth) | ✅ |
| 9 | WAL-G endpoint fix (`AWS_ENDPOINT` vs `AWS_ENDPOINT_URL`) | ✅ |

### Beta — ORM Compatibility

| # | What | Status |
|---|---|---|
| 10 | WebSocket transport (pg wire protocol over wss://) | ✅ |
| 11 | `@podgres/pg` — drop-in `pg` replacement (WebSocketSocket) | ✅ |
| 12 | Published to npm (`@podgres/pg@0.1.0`) | ✅ |
| 13 | drizzle-kit generate + migrate + push over WebSocket | ✅ |
| 14 | Concurrent connection support (100 WS, 99% success) | ✅ |
| 15 | SUPERUSER grant for `CREATE EXTENSION` (pgvector, etc.) | ✅ |
| 16 | LISTEN/NOTIFY (pub/sub over WebSocket, 6/6 deliveries verified) | ✅ |
| 17 | Read-only recovery fix (`recovery_target_action = promote`) | ✅ |
| 18 | WS bypass PgBouncer (direct to Postgres for session support) | ✅ |
| 19 | Recovery optimization (200ms polling, 20s worst case) | ✅ |
| 20 | Schema mismatch retry (SQLSTATE 42703/42P01 auto-retry) | ✅ |
| 21 | sql-bridge `rows.Err()` fix (INSERT/UPDATE/DELETE error handling) | ✅ |

### GA Launch — Developer Experience

| # | What | Status |
|---|---|---|
| 22 | `@podgres/client` (lightweight HTTP SDK for Workers + Node.js) | ✅ Complete |
| 23 | Quickstart docs (copy-paste for 3 access patterns) | 🔜 Next |
| 24 | Analytics Engine metrics (platform-wide QPS/latency) | 🔜 Next |
| 25 | Drizzle demo app (full CRUD operations) | ✅ Complete |
| 26 | Admin metrics API (platform-wide stats) | ✅ Complete |
| 27 | Per-database metrics API | ✅ Complete |
| 28 | Usage/billing API endpoint | ✅ Complete |

### Post-GA

| # | What | Status |
|---|---|---|
| 29 | Outerbase Studio embed (web SQL editor) | 🔜 Future |
| 30 | Prisma driver adapter (`@prisma/adapter-pg` + `@podgres/pg`) | ✅ Complete |
| 31 | Prisma demo app (full CRUD, Pool over WebSocket) | ✅ Complete |
| 32 | TCP-to-WebSocket bridge (Prisma CLI support) | ✅ Complete (sql-bridge in container) |
| 33 | Spectrum for direct psql | 🔜 On launch |

### Branch-to-Browser (CLI)

| # | What | Status |
|---|---|---|
| 34 | `@podgres/cli` — npm package (`podgres dev`, `push`, `generate`, `migrate`, `status`, `reset`) | ✅ Published (v0.5.0) |
| 35 | `podgres dev --branch <name>` — pg_dump → R2 → CLI → PGlite WASM → localhost:5432 | ✅ Working |
| 36 | DO `handleBranch()` — pg_dump --inserts to temp file → readFile → R2 upload | ✅ Working |
| 37 | Worker `POST /branches` (create) + `GET /branches/:name/download` (stream from R2) | ✅ Working |
| 38 | CLI two-step flow: POST create → JSON with r2Key, GET download → SQL dump | ✅ Working |
| 39 | PGlite WASM restore: `db.exec(sql)` applies schema+data, pg-gateway TCP on localhost | ✅ Working |
| 40 | PGlite extension auto-detection: parse `CREATE EXTENSION` → load available WASM extensions | ✅ Working |
| 41 | Extension registry: vector, postgis, pg_textsearch, pg_hashids, pg_ivm, pg_uuidv7, pgtap, age | ✅ Bundled |
| 42 | `--reuse` flag: skip download, boot from local PGDATA cache | ✅ Working |
| 43 | `--mask "users:email,phone"`: PII masking on snapshot | ✅ Working |
| 44 | `--list` / `--delete`: manage local branches | ✅ Working |
| 45 | Branch-named connection string: `postgresql://postgres@localhost:5432/<branch-name>` | ✅ Working |
| 46 | pg-gateway trust auth — no password needed for local dev | ✅ Working |
| 47 | Local psql/IDE connection to branch: `psql postgresql://postgres@localhost:5432/<name>` | ✅ Working |

---

## Architecture Decision: Cloudflare Komodo UI + React Router v7

**Date**: 2026-07-22
**Decision**: Use Cloudflare Komodo UI for user-facing dashboard components, built with React Router v7.

### Why Komodo UI

- **Cloudflare-native**: First-party Cloudflare component library, tight integration with Cloudflare's design language
- **Works with Workers**: Designed to run on Cloudflare Workers/Pages (same runtime as Podgres control plane)
- **React Router v7**: File-based routing with SSR/SSG support, loaders, actions — ideal for the dashboard's data-heavy pages (database list, metrics, logs)

### What Komodo UI provides

- Pre-built components: tables, forms, cards, modals, toasts, navigation
- Consistent with Cloudflare dashboard styling
- Accessible (ARIA-compliant)
- Dark/light theme support

### Implementation plan

- Dashboard at `podgres.lawalqozim.workers.dev/dashboard` (or subdomain)
- Pages: database list, database detail (connection info, metrics, queries), settings, billing
- Uses `@podgres/client` for API calls from the dashboard Worker
- React Router v7 for routing, Cloudflare Workers adapter for deployment

---

## Branch-to-Browser — Local Development Sandbox

**Date**: 2026-07-24

### What it does

`podgres dev --branch <name>` creates a local Postgres sandbox from your cloud database snapshot. Query it with psql, your IDE, or any Postgres client — zero setup, zero cloud dependency after download.

### Flow

```
podgres dev --branch feat
  │
  ├─1. POST /v1/databases/:id/branches { name }
  │     → Worker → DO handleBranch()
  │     → pg_dump --inserts → temp file → readFile → R2 PUT
  │     → Returns { name, sizeMB, r2Key }
  │
  ├─2. GET /v1/databases/:id/branches/:name/download
  │     → Worker reads R2 directly (auth via DO /auth)
  │     → Streams SQL dump to CLI
  │
  ├─3. CLI saves dump.sql to ~/.podgres/branches/<name>/
  │
  ├─4. Detect extensions in SQL → load PGlite WASM extensions
  │     → vector, postgis, pg_textsearch, etc.
  │
  ├─5. PGlite.create({ dataDir, extensions })
  │     → db.exec(sql) — applies schema + data
  │
  ├─6. Close + reopen from PGDATA (persistent)
  │
  └─7. pg-gateway TCP server on localhost:5432
        → psql/IDE/app connects via standard PG wire protocol
```

### Connection string

```
postgresql://postgres@localhost:5432/<branch-name>
```

Branch name is used as the database name — each branch gets its own isolated namespace.

### PGlite Extension Support

The CLI detects `CREATE EXTENSION` statements in the pg_dump output and dynamically loads matching PGlite WASM extensions:

| Extension | Package | Status |
|---|---|---|
| vector | `@electric-sql/pglite-pgvector` | ✅ Auto-loaded |
| postgis | `@electric-sql/pglite-postgis` | ✅ Auto-loaded |
| pg_textsearch | `@electric-sql/pglite-pg_textsearch` | ✅ Auto-loaded |
| pg_hashids | `@electric-sql/pglite-pg_hashids` | ✅ Auto-loaded |
| pg_ivm | `@electric-sql/pglite-pg_ivm` | ✅ Auto-loaded |
| pg_uuidv7 | `@electric-sql/pglite-pg_uuidv7` | ✅ Auto-loaded |
| pgtap | `@electric-sql/pglite-pgtap` | ✅ Auto-loaded |
| age | `@electric-sql/pglite-age` | ✅ Auto-loaded |

Built-in extensions (plpgsql, pg_trgm, btree_gist, hstore, uuid-ossp, pgcrypto, etc.) are always available in PGlite.

### Outerbase Studio

Outerbase can connect to the local PGlite branch via the standard Postgres connection string:
```
postgresql://postgres@localhost:5432/<branch-name>
```
This gives you a visual database editor with table browser, data grid, and SQL editor — all running against your local PGlite snapshot.

### What becomes possible

| Feature | Without Branch-to-Browser | With Branch-to-Browser |
|---|---|---|
| Query local snapshot | ❌ Must query cloud DB | ✅ `psql postgresql://postgres@localhost:5432/feat` |
| IDE integration | ❌ No local Postgres | ✅ DBeaver, DataGrip, pgAdmin connect directly |
| Offline development | ❌ Requires internet | ✅ Fully local after initial download |
| Test against prod data | ❌ Risky queries on cloud | ✅ Safe — local copy, can't break anything |
| Schema exploration | ❌ Must query cloud | ✅ `pg_dump` + local PGlite, browse tables |
| Extension support | ❌ Limited | ✅ vector, postgis, etc. auto-detected |
| Branch isolation | ❌ Single cloud DB | ✅ Multiple local branches, each isolated |
| PII masking | ❌ See real data | ✅ `--mask "users:email,phone"` anonymizes |

---

## pgBackRest Migration — Complete

**Date**: 2026-07-22

Replaced WAL-G with pgBackRest for backup/restore. Key fixes applied during implementation:

| Issue | Root Cause | Fix |
|-------|-----------|-----|
| Error 056: unable to find primary cluster | pgBackRest couldn't find PostgreSQL socket | Added `pg1-socket-path=/tmp` to stanza config |
| Error 056: role "root" does not exist | pgBackRest connected as root (default) | Added `pg1-user=postgres` to stanza config |
| Error 082: WAL not archived (Permission denied) | `archive-push` runs as postgres but config owned by root | `chown postgres:postgres pgbackrest.conf` |
| Error 041: `/tmp/pgbackrest/podgres.stop` Permission denied | Default lock-path `/tmp/pgbackrest/` owned by root | Added `lock-path=/var/spool/pgbackrest` to global config |
| Error 056 on destroy | `handleDestroy` didn't call `setupPgBackRestConfig` | Added config setup before pgbackrest commands |
| stanza-create files owned by root | `stanza-create` runs as root, creates files in `/var/lib/pgbackrest` | Re-chown after stanza-create: `chown -R postgres:postgres /var/lib/pgbackrest` |
| drizzle-kit push fails | `pg_stat_statements` creates views in `public` schema | Install extension in `pg_stat_statements_schema`, add to user `search_path` |

### Benchmark Results

**Test database:** `test-drizzle` (users + posts tables)

| Metric | WAL-G | pgBackRest | Improvement |
|--------|-------|------------|-------------|
| Cold start time | ~21s | **9.3s** | **56% faster** |
| Backup type | Full + WAL replay | Delta restore | Only changed files |
| Compression | lz4 | zstd (level 3) | Better ratio |
| Data integrity | ✅ | ✅ | Timestamps, relations preserved |

### Transport Benchmark (HTTP Proxy vs Pool WebSocket)

| Metric | HTTP Proxy | Pool (WebSocket) |
|--------|-----------|-----------------|
| Cold start | 9.3s | ~1.7s (HTTP wake) + WS connect |
| Warm query | < 10ms | 304ms first, < 10ms after |
| Transactions | ❌ | ✅ |
| Best for | Serverless/edge | Traditional server |

See `PGBACKREST_SPEC.md` for full transport benchmark details.
