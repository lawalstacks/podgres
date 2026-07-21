# Podgres — Production Phase

**Status**: Beta — ORM layer complete, GA next  
**Date**: 2026-07-21  
**Author**: Miiglu LTD

---

## Overview

Phase 2 takes Podgres from working prototype to production-ready DBaaS. Four pillars, two now complete:

| Pillar | Status | What | Why |
|---|---|---|---|
| Instrumentation | 🔜 GA | Usage tracking, query perf, storage metrics | Billing, monitoring, debugging |
| ORM Adapters | ✅ Done | `@podgres/pg` WebSocket drop-in + drizzle-kit | Developers use their ORM, not raw SQL |
| Read Replicas | 🔜 Future | Second Sandbox in different region | Scale reads, geo-locality |
| Dashboard + Admin | 🔜 Future | User UI + admin panel | Self-service, observability |

### What changed from original plan

The original spec proposed an HTTP proxy endpoint (`/orm-proxy`) for ORM compatibility. We went further: built a full WebSocket transport (`@podgres/pg`) that replaces `pg`'s TCP socket with WebSocket, enabling *any* tool that uses `pg` — drizzle-kit, TypeORM, Sequelize, Knex — via npm `overrides`. This is more powerful (transactions, LISTEN/NOTIFY, prepared statements) and requires zero server-side ORM-specific endpoints.

---

## Pillar 1: Instrumentation (🔜 GA)

### 1.1 Per-Query Metrics (inside DO)

Every query through `handleQuery()` collects:

```typescript
interface QueryMetric {
  clientId: string;
  timestamp: number;        // unix ms
  durationMs: number;       // sql-bridge exec time
  queryType: 'read' | 'write' | 'multi' | 'error';
  queryHash: string;        // first 8 chars of sha256(sql) for grouping
  statementCount: number;   // statements in multi-stmt
  rowCount: number;         // rows returned/affected
  error: boolean;
  errorCode?: string;       // SQLSTATE if error
}
```

Accumulated in DO storage:

```typescript
// In DO storage:
{
  usage: {
    cpuMs: number,           // cumulative
    queries: number,         // cumulative
    errors: number,          // cumulative
    storageBytes: number,    // last measure
    reads: number,
    writes: number,
    lastMetricFlush: number, // timestamp
  },
  metrics: QueryMetric[]     // ring buffer, last 1000
}
```

### 1.2 Query Performance (pg_stat_statements)

Built-in Postgres extension. No custom code needed.

**Setup**:
- Add `shared_preload_libraries = 'pg_stat_statements'` to `postgresql.conf`
- `CREATE EXTENSION IF NOT EXISTS pg_stat_statements` during provision
- Tracks: query text (normalized), calls, total_time, mean_time, rows, shared_blks_hit, shared_blks_read

**Access**:
```
SELECT query, calls, mean_exec_time::numeric(6,3) AS ms,
       rows, shared_blks_hit, shared_blks_read
FROM pg_stat_statements
ORDER BY mean_exec_time DESC LIMIT 20;
```

### 1.3 Storage Measurement

| Layer | Method | Frequency |
|---|---|---|
| PGDATA | `du -sb ${PGDATA}` inside container | On stop, on provision |
| R2 WAL | `ARCHIVE.list({prefix})` → sum sizes | Hourly via cron |
| R2 Backups | `ARCHIVE.list({prefix})` → sum sizes | Hourly via cron |

### 1.4 Time-Series via Analytics Engine

Write per-query metrics to **Cloudflare Analytics Engine** for dashboard graphs:

```typescript
// On each query
env.PODGRES_METRICS.writeDataPoint({
  blobs: [clientId, queryType],
  doubles: [durationMs, rowCount],
  indexes: [clientId],
});
```

Enables queries like:
```
SELECT avg(double1) as avg_ms, count(double1) as qps
FROM PODGRES_METRICS
WHERE blob1 = 'acme'
  AND timestamp > NOW() - INTERVAL '1' HOUR
```

### 1.5 D1 Billing Aggregation

Hourly aggregation for billing (unlike Analytics Engine, this persists for invoicing):

```typescript
// Schema
export const podgresUsageHourly = sqliteTable('podgres_usage_hourly', {
  id: text('id').primaryKey(),
  clientId: text('client_id').notNull(),
  hour: text('hour').notNull(),           // YYYY-MM-DD-HH
  cpuMs: integer('cpu_ms').default(0),
  queryCount: integer('query_count').default(0),
  errorCount: integer('error_count').default(0),
  storageBytes: integer('storage_bytes').default(0),
  readCount: integer('read_count').default(0),
  writeCount: integer('write_count').default(0),
  createdAt: integer('created_at').default(sql`(unixepoch())`),
});
```

Flushed from DO storage via Queue (async, non-blocking).

---

## Security & Connection Model

### 5.1 Authentication — API Keys

Every database gets scoped API keys. No username/password, no connection strings.

```
Key format:  pod_v1_{base64url(32 random bytes)}
Example:     pod_v1_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789abcdefghijklmnopqr
```

**Storage**: Only `sha256(key)` stored in DO storage — never plaintext.

**Creation**:
```
POST /v1/databases/:id/api-keys
→ { "name": "production" }
→ { "key": "pod_v1_...", "keyId": "k_abc", "createdAt": "..." }
```
Plaintext key returned once. User must save it.

### 5.2 Request Authentication — Two Modes

**HTTP mode** (fetch, curl, Workers): API key in `Authorization: Bearer` header.

```
POST /v1/databases/:id/query
Authorization: Bearer pod_v1_...
Content-Type: application/json
{ "sql": "SELECT * FROM users WHERE id = $1", "params": [1] }
```

**WebSocket mode** (`@podgres/pg`): API key embedded in connection string. The sql-bridge `--ws` inside the container validates the `Authorization: Bearer <key>` header from the WebSocket upgrade request.

```
postgresql://podgres:POD_V1_API_KEY@podgres.workers.dev:443/DATABASE_ID
                     ↑ API key used as password in URL
```

**HTTP validation flow**:
1. Worker parses `Authorization` header, extracts key
2. Routes to PodgresSandbox DO via `getSandboxStub`
3. DO fetches stored `sha256(key_hash)` from storage
4. DO computes `sha256(incoming_key)`, compares
5. Match → execute query. No match → 401

**WebSocket validation flow**:
1. Route handler calls `stub.fetch('http://do/prepare-ws', authHeaders)`
2. DO validates API key via `validateRequestKey` (same sha256 comparison)
3. DO starts sql-bridge `--ws` bridge process with `--api-key` flag
4. Route handler calls `getSandbox().wsConnect(req, 5434)` — tunnels WS to container
5. sql-bridge's WS upgrade handler validates `Authorization: Bearer <key>` against its `--api-key` flag
6. On match: upgrades to WebSocket. On mismatch: 401.
7. Once upgraded, sql-bridge opens a raw TCP tunnel from WebSocket → Postgres :5433
8. No further auth needed — the pg wire protocol frames flow directly

### 5.3 Two Access Patterns

| Pattern | Transport | Use | For |
|---|---|---|---|
| **HTTP API** | `POST /query` via `fetch()` | One-shot queries, Workers, curl | Any runtime |
| **`@podgres/pg`** | WebSocket wss:// (pg wire protocol) | Sessions, transactions, migrations, LISTEN/NOTIFY | Node.js, drizzle-kit, ORMs |

**HTTP mode** — simple, stateless, perfect for Workers:
```ts
const res = await fetch(`https://podgres.workers.dev/v1/databases/${id}/query`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${apiKey}` },
  body: JSON.stringify({ sql: 'SELECT * FROM users', params: [] }),
})
```

**WebSocket mode** — full pg compatibility via `@podgres/pg`:
```json
{
  "dependencies": { "pg": "npm:@podgres/pg@^0.1.0" },
  "overrides": { "pg": "npm:@podgres/pg@^0.1.0" }
}
```
```ts
const { Client } = require('@podgres/pg')
const client = new Client({ connectionString: 'postgresql://podgres:KEY@host:443/DB' })
await client.connect()
const { rows } = await client.query('SELECT * FROM users')
```

### 5.4 Transaction Model

Two modes:

| Mode | How transactions work | Supported by |
|---|---|---|
| **HTTP** | Multi-statement batch: `BEGIN; INSERT; COMMIT` in one request | curl, Workers, Drizzle pg-proxy |
| **WebSocket** | Full pg wire protocol: `BEGIN` → `INSERT` → `COMMIT` across separate `query()` calls | `@podgres/pg` Client/Pool |

WebSocket mode uses a persistent connection (1 WS = 1 postgres session). Each WS bypasses PgBouncer and connects directly to Postgres :5433, preserving session state (LISTEN, prepared statements, SET variables, temp tables).

PgBouncer (transaction mode) is for HTTP queries only — they are stateless one-shots that benefit from connection pooling.

### 5.5 Security Boundaries

```
User's App (HTTP or WebSocket)
  │  HTTPS/WSS (encrypted in transit)
  ▼
Cloudflare Edge (TLS termination, DDoS protection)
  │  
  ▼
Worker (validates API key format, routes to DO or Sandbox)
  │  sha256(key) comparison in DO
  ▼
Durable Object (state: key hash, provision config)
  │  Executes HTTP queries via sql-bridge -file
  ▼
Sandbox Container (Postgres, no key access for HTTP)
  │  WS: sql-bridge --ws validates key, tunnels raw TCP to :5433
  │  HTTP: sql-bridge -file connects to PgBouncer :5432
  ▼
Postgres (data at rest)
```

| Layer | What it protects |
|---|---|
| API key | Database access — rotate via dashboard |
| DO storage | Key hashes — never leaves DO memory |
| sql-bridge `--ws` | Validates WS upgrade `Authorization` header before tunnel |
| Sandbox | HTTP queries: no key access — only receives pre-validated queries |
| R2 | Backups are isolated per-client prefix |
| Cloudflare Edge | DDoS, TLS, rate limiting built-in |

### 5.6 ORM Compatibility

**Drizzle Kit** — Works via npm `overrides` redirecting `pg` → `@podgres/pg`:

```ts
// drizzle.config.ts
export default defineConfig({
  dialect: "postgresql",
  schema: "./schema.ts",
  dbCredentials: {
    url: "postgresql://podgres:KEY@podgres.workers.dev:443/DB_ID"
  },
});
```

```bash
npx drizzle-kit generate   # ✅ Works
npx drizzle-kit migrate    # ✅ Works
npx drizzle-kit push       # ✅ Works
```

**Drizzle ORM (in-app)** — Two options:

1. WebSocket via `@podgres/pg` overrides (same as drizzle-kit):
```ts
const client = new Client({ connectionString: '...' })
await client.connect()
const db = drizzle(client)
```

2. HTTP via `drizzle-orm/pg-proxy`:
```ts
const db = drizzle(async (sql, params) => {
  const res = await fetch('https://podgres.workers.dev/v1/databases/DB/query', {
    method: 'POST', headers: { Authorization: `Bearer KEY` },
    body: JSON.stringify({ sql, params }),
  })
  return res.json()
})
```

**Prisma** — 🔜 Future. Prisma uses its own engine, not `pg`. A driver adapter would be needed.

**TypeORM, Sequelize, Knex** — Should work via `overrides` (untested).

### 5.7 Environment Variable Cheat Sheet

| Framework | Env Vars | Client |
|---|---|---|
| Node.js (WS mode) | Connection string | `pg` overrides → `@podgres/pg` |
| Node.js (HTTP mode) | `PODGRES_API_KEY`, `PODGRES_DB_ID` | Raw `fetch()` or `@podgres/client` (future) |
| NestJS | Same options | Same |
| Python / FastAPI | `PODGRES_API_KEY`, `PODGRES_DB_ID` | Raw `httpx` (future `podgres` pip) |
| Next.js | Same | Same |
| Workers | `env.PODGRES_API_KEY` | Raw `fetch()` or `@podgres/client/workers` (future) |

---

## Migrations

### Solution

Migrations work via `@podgres/pg` — a drop-in `pg` replacement with WebSocket transport. Any tool that uses `pg` under the hood works via npm `overrides`.

#### Drizzle Kit (recommended)
Drizzle Kit calls `require('pg')` internally. With `overrides` redirecting `pg` → `@podgres/pg`, it works transparently over WebSocket:

```ts
// schema.ts
export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name'),
  createdAt: timestamp('created_at').defaultNow(),
});
```

```json
// package.json
{
  "dependencies": { "pg": "npm:@podgres/pg@^0.1.0" },
  "overrides": { "pg": "npm:@podgres/pg@^0.1.0" }
}
```

```bash
npx drizzle-kit generate   # ✅ Generates SQL from schema diff
npx drizzle-kit migrate    # ✅ Applies migrations over WebSocket
npx drizzle-kit push       # ✅ Pushes schema directly
```

Drizzle tracks applied migrations in a `__drizzle_migrations` table automatically.

#### Raw SQL (curl / any language)
Multi-statement DDL via HTTP:

```bash
curl -X POST https://podgres.workers.dev/v1/databases/DB_ID/query \
  -H "Authorization: Bearer pod_v1_..." \
  -d '{"sql": "CREATE TABLE users (id serial primary key, email text unique); ALTER TABLE users ADD COLUMN name text;"}'
```

#### Implementation detail
`@podgres/pg` bundles pg source code and replaces its `net.Socket` with `WebSocketSocket` (esbuild net-alias plugin). The WebSocket connects to the Podgres worker, which tunnels it to sql-bridge `--ws` inside the container, which opens a raw TCP tunnel to Postgres :5433. The pg wire protocol flows unmodified — pg's startup, auth, Parse/Bind/Execute, and termination sequences all work natively.

### Recommendation

| Use case | Approach |
|---|---|
| Node.js / TypeScript team | Drizzle Kit + `@podgres/pg` overrides |
| Any language, CI/CD | Raw SQL via HTTP API |
| Python / Django | Raw HTTP via `httpx` (future `podgres` pip client) |

Both approaches are supported and tested.

## Pillar 2: ORM Adapters — `@podgres/pg`

### 2.1 Architecture Decision

We chose **WebSocket `pg` drop-in** over HTTP proxy. Rationale:

| Approach | Pros | Cons |
|---|---|---|
| HTTP proxy endpoint | Simple, no client dep | Per-ORM adapter needed, no LISTEN/NOTIFY, no real transactions |
| `@podgres/pg` (WebSocket) | Works with ANY `pg`-based tool, full session support | Requires npm `overrides`, Node.js only |

The WebSocket approach covers drizzle-kit, TypeORM, Sequelize, Knex — all future-proof. No per-ORM adapter code needed.

### 2.2 How It Works

```
drizzle-kit → require('pg') → @podgres/pg (via overrides)
  → pg wire protocol over WebSocket
  → Worker route handler → DO /prepare-ws (auth + bridge start)
  → getSandbox().wsConnect(req, 5434) → tunnel WS to container
  → sql-bridge --ws (raw TCP tunnel) → Postgres :5433
```

Key details:
- pg source is bundled at build time via esbuild (devDependency, not runtime)
- `require('net')` inside pg's source is aliased to `WebSocketSocket` (socket.ts)
- `ssl: false` forced in client constructor (wss:// handles encryption)
- `database: 'podgres'` override + connectionString stripped to prevent re-parsing
- WS bypasses PgBouncer (direct to Postgres) for LISTEN/NOTIFY and session support

### 2.3 HTTP Client Package (Future)

A lightweight `@podgres/client` (HTTP only, no pg bundling) is planned:

```typescript
npm install @podgres/client

import { Podgres } from '@podgres/client';
const db = new Podgres({ databaseId: 'acme', apiKey: '...' });
await db.query('SELECT * FROM users WHERE id = $1', [1]);
```

~50 lines, thin `fetch()` wrapper. Useful for Workers and simple Node.js scripts that don't need `pg` wire protocol.

---

## Pillar 3: Read Replicas (🔜 Future)

### 3.1 Architecture

```
┌─ Primary Sandbox (weur) ─────────────────────┐
│ Postgres:5433 ← PgBouncer:5432               │
│                                               │
│ WAL-G → R2 (continuous archiving)             │
│ pglogical → publishes changes to R2 or Queue  │
└───────────────────────────────────────────────┘
                        │
                        │ WAL streaming
                        ▼
┌─ Replica Sandbox (af-south) ─────────────────┐
│ Postgres:5433 in hot standby (read-only)      │
│ pglogical subscriber                           │
│ Reads served locally, <1ms for AFRICA Workers  │
└───────────────────────────────────────────────┘
```

### 3.2 Implementation

**Primary side**:
- Enable `wal_level = logical` (already `replica`, bump to `logical`)
- `CREATE PUBLICATION podgres_pub FOR ALL TABLES;`

**Replica side**:
- Second `PodgresSandbox` with different ID (e.g. `clientId-replica-af-south`)
- `backup-fetch` from R2 (same as cold start)
- `CREATE SUBSCRIPTION podgres_sub CONNECTION '...' PUBLICATION podgres_pub;`
- Postgres runs in hot standby — reads only

**Routing**:
- Primary: `db.weur.podgres.dev` (read-write)
- Replica: `db.af-south.podgres.dev` (read-only, automatic via query type detection)
- Future: connection strings split reads/writes per region

### 3.3 Replica Management

| Operation | Method |
|---|---|
| Create replica | `POST /v1/databases/:id/replicas { region }` |
| Promote replica | `POST /v1/replicas/:id/promote` |
| Delete replica | `DELETE /v1/replicas/:id` |
| List replicas | `GET /v1/databases/:id/replicas` |

### 3.4 Sharding (🔜 Investigate)

Splitting data across multiple independent databases, each holding a subset. Two levels:

- **Application-level** (user owns routing): User provisions separate Podgres databases per shard, routes queries themselves. Zero infra complexity on Podgres side.
- **Proxy-level** (Podgres owns routing): Transparent query-aware proxy (like Vitess/Citus) between client and Postgres. Significant engineering. Not viable for v1.

**Podgres approach**: User-layer by default. Document the pattern. Proxy-level sharding is post-GA if demand arises. Most edge apps are better served by read replicas + regional data sharding at the app level.

### 3.5 Write Replicas (🔜 Investigate)

Write replicas (multi-master / active-active) where every replica accepts writes. Significantly more complex than read replicas:

- **Conflict resolution**: Two concurrent UPDATEs to the same row in different regions — no consensus without application-level CRDT or last-writer-wins
- **Postgres lacks built-in multi-master** — would need pglogical bidirectional with custom conflict handlers, or a middleware like pgBDR
- **Industry state**: No major Postgres provider offers write replicas. Neon, Supabase, AWS Aurora all avoid it. CockroachDB does it but isn't Postgres-compatible

**Podgres approach**: Not planned for v1. If needed, the most viable path is application-level — provision separate databases per region and let the app manage sync. Most edge apps already handle this (regional data shards).

### 3.5 Limitations (v1)
- Asynchronous replication — lag depends on WAL shipping speed
- Manual region selection — no automatic geo-routing yet
- One replica per database initially
- Write replicas not supported

---

## Pillar 4: User Dashboard + Admin (🔜 Future)

### 4.1 User-Facing API Endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/databases` | Create |
| `GET` | `/v1/databases` | List all |
| `GET` | `/v1/databases/:id` | Status |
| `DELETE` | `/v1/databases/:id` | Destroy |
| `POST` | `/v1/databases/:id/stop` | Evict + restore |
| `POST` | `/v1/databases/:id/query` | Run SQL |
| `WS` | `/v1/databases/:id/ws` | WebSocket pg wire protocol (used by `@podgres/pg`) |
| `POST` | `/v1/databases/:id/orm-proxy` | ORM query (not needed — use `@podgres/pg` overrides) |
| `GET` | `/v1/databases/:id/metrics` | Query perf, usage |
| `GET` | `/v1/databases/:id/storage` | Storage breakdown |
| `GET` | `/v1/databases/:id/backups` | List R2 backups |
| `POST` | `/v1/databases/:id/restore` | PITR to timestamp |
| `POST` | `/v1/databases/:id/replicas` | Create replica |
| `GET` | `/v1/databases/:id/replicas` | List replicas |
| `DELETE` | `/v1/databases/:id/replicas/:rid` | Delete replica |
| `POST` | `/v1/databases/:id/branches` | Create branch |
| `GET` | `/v1/databases/:id/branches` | List branches |
| `DELETE` | `/v1/databases/:id/branches/:bid` | Delete branch |

### 4.2 User Dashboard (React Router v7)

Minimal but functional:

```
/dashboard
  ├── /                       Database list + create
  ├── /:id                    Database detail
  │   ├── Overview            Status, region, connection strings
  │   ├── Tables              Schema browser + row editor
  │   ├── Performance         Queries/sec, latency, slow queries
  │   ├── Storage             PGDATA + R2 usage over time
  │   ├── Backups             Backup list, PITR restore
  │   └── Settings            Destroy, region, tier
```

**Components**:
- Table browser (read-only, no Outerbase dependency)
- Performance charts (from Analytics Engine)
- Connection string panel (with copy buttons)
- Backup timeline visualization

### 4.3 Admin Panel

Separate from user dashboard. For Miiglu ops.

```
/admin
 ├── /databases               All databases, filterable
 │   └── /:id                 Full detail + impersonation
 ├── /regions                 Region health, capacity
 ├── /alerts                  Active alerts (slow restores, errors)
 └── /usage                   Global usage trends
```

**Admin capability**:
- View any database metrics
- View slow queries across all tenants
- View restore times, error rates
- Manual storage measurement
- Region-level health monitoring (are containers spawning correctly in af-south?)

### 4.4 Stack

| Layer | Technology | Why |
|---|---|---|
| Framework | React Router v7 (SSR) | Edge-rendered on Cloudflare Workers |
| API Client | OpenAPI-generated | Type-safe, auto-documented |
| Charts | Recharts + Analytics Engine | Native time-series, zero egress |
| Auth | Workers JWT | Stateless, edge-native |

---

## Pillar 5: Database Branching (🔜 Future)

Branching creates independent, read-write clones of a database — like `git branch` for your data. Each branch is a full, isolated Podgres instance provisioned from a snapshot of the parent.

### 5.1 Why Branching

| Use case | Without branching | With branching |
|---|---|---|
| Test migrations | Run against production (risky) or dev (different data shape) | Branch → test migration → delete branch |
| Preview environments | Shared staging DB, collisions | Isolated DB per PR, auto-deleted on merge |
| Experimentation | One shared dev DB, no safety net | Branch, break it, delete it |
| Data seeding | Run seed scripts repeatedly | Branch from seeded parent, always fresh |

### 5.2 Architecture

Branching reuses the existing backup/restore pipeline — no shared storage layer needed:

```
Parent: podgres_v1_acme (Sandbox DO + Container)
  │  WAL-G → R2: clients/acme/basebackups_005/LATEST
  │
  │  POST /v1/databases/acme/branches { name: "feat-preview" }
  ▼
Control Plane
  │  1. Triggers backup-push on parent (ensures fresh snapshot)
  │  2. Provisions new DO + Container (acme-branch-feat-preview)
  │  3. New container backup-fetches from parent's R2 prefix
  │  4. New container starts Postgres, creates credentials
  │  5. Returns: postgresql://...@.../acme-branch-feat-preview
  │
  ▼
Branch: acme-branch-feat-preview (separate Sandbox, own DO, own R2 prefix)
  - Fully independent: read-write from birth
  - Own API keys, own connection string
  - Parent continues unaffected
  - No streaming replication — independent Postgres process
```

**Backward WAL archive**: The branch inherits the parent's WAL archive at branch time, then writes its own WAL to `clients/acme-branch-feat-preview/` going forward. The parent's archive is read-only for the branch — it shares the base backup but diverges immediately.

### 5.3 API

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/databases/:id/branches` | Create branch `{ name, tier? }` |
| `GET` | `/v1/databases/:id/branches` | List branches with status |
| `DELETE` | `/v1/databases/:id/branches/:bid` | Destroy branch |

**Create response**:
```json
{
  "branchId": "b_8f3a2c",
  "name": "feat-preview",
  "connectionString": "postgresql://podgres:KEY@podgres.workers.dev:443/acme-branch-feat-preview",
  "status": "active",
  "parentId": "acme",
  "createdAt": 1721600000000
}
```

### 5.4 Branch Lifecycle

| Phase | What happens |
|---|---|
| **Creating** | Control plane triggers backup-push on parent, provisions new Sandbox DO + Container, container does backup-fetch → start Postgres → create creds → mark active |
| **Active** | Full read-write, independent, billed as a separate database |
| **Deleting** | Final backup-push to R2 (retained for configurable period), then destroy container + DO |
| **Deleted** | Metadata retained for N days for accidental-delete recovery, then pruned |

### 5.5 Limitations (v1)

- Branch takes a full snapshot — not instant (depends on WAL-G backup-push time)
- Each branch is a full container: consumes resources independently
- No merge/upstream sync — branches never re-sync with parent after creation
- Manual deletion required — no auto-expiry yet
- Branches inherit parent's tier by default, can be overridden on create

### 5.6 Future Improvements

| Improvement | Why |
|---|---|
| **WAL-based branching** | Create branch from a point in time (PITR), not just latest — for "branch at migration X" |
| **Thin clones** | Share base data via WAL replay instead of full copy — faster branch creation |
| **Auto-expiry** | TTL branches: `--expires-in 24h` |
| **PR integration** | GitHub webhook → auto-create branch, run tests, auto-delete |
| **Schema diff** | After branch work, diff against parent for migration generation |

---

## Cloudflare Tool Usage

| Tool | Use | Why |
|---|---|---|
| **Analytics Engine** | Time-series query metrics | Cheaper than D1 for high-volume writes, native time-window queries |
| **D1 (SQLite)** | Billing aggregation, db metadata | Persistent, ACID, good for low-volume structured data |
| **R2** | WAL/backup storage, storage metrics | Already used, list() gives us storage accounting |
| **Queues** | Async metric flush, billing aggregation | Decouple write-heavy paths from request path |
| **Workflows** | Provisioning pipeline (future) | Complex multi-step provisioning with retries |
| **KV** | Connection string cache, backup handles | Fast reads for dashboard |
| **Containers / Sandbox** | Read replicas | Second sandbox per client for replica |

---

## Build Phases (Actual)

| Phase | What | Status |
|---|---|---|
| 1 | pg_stat_statements + shared_preload_libraries config | ✅ Done |
| 2 | WebSocket transport (sql-bridge `--ws` mode, raw TCP tunnel) | ✅ Done |
| 3 | `@podgres/pg` — esbuild bundle + net-alias + WebSocketSocket | ✅ Done |
| 4 | PgBouncer config fixes (user, pidfile, stale socket, auth_type=trust) | ✅ Done |
| 5 | WS bypass PgBouncer (direct Postgres for LISTEN/NOTIFY + sessions) | ✅ Done |
| 6 | Read-only recovery fix (`recovery_target_action = promote`) | ✅ Done |
| 7 | drizzle-kit generate + migrate + push end-to-end | ✅ Done |
| 8 | Concurrent load test (100 WS, 99% success) | ✅ Done |
| 9 | `@podgres/pg` published to npm (`@podgres/pg@0.1.0`) | ✅ Done |
| 10 | `@podgres/client` HTTP SDK | ✅ Done |
| 11 | Query instrumentation (classifyQuery, Analytics Engine write, pg_stat_statements) | ✅ Done |
| 12 | D1 hourly billing aggregation (schema, billing.ts, recordUsage in handleQuery, /usage endpoint) | 🔜 Next |
| 13 | Shared tier types extracted to src/tiers.ts (reusable by dashboard) | ✅ Done |
| 14 | TIER_SPEC.md published — official tier definitions + pricing | ✅ Done |
| 13 | Read replica (single) | 🔜 Future |
| 15 | Database branching — snapshot-based clones | 🔜 Future |
| 16 | User dashboard (MVP) | 🔜 Future |
| 17 | Admin panel (MVP) | 🔜 Future |

**Key change from original plan**: Phase 7 (ORM proxy endpoint) was replaced by the more powerful WebSocket `@podgres/pg` approach. No server-side ORM-specific endpoints needed.

---

## Key Decisions

1. **pg_stat_statements is free** — already in Postgres, just needs loading. Skip building our own query analysis.
2. **Analytics Engine for perf data, D1 for billing** — Analytics Engine is write-optimized for time-series; D1 is for immutable billing records.
3. **`@podgres/pg` over HTTP proxy** — Instead of building per-ORM adapter endpoints, bundle `pg` source with WebSocket transport. Any `pg`-dependent tool works via npm `overrides`. Zero server-side ORM code needed.
4. **WS bypasses PgBouncer** — PgBouncer transaction mode breaks LISTEN/NOTIFY. WS connections are persistent anyway (no pooling benefit), so route them directly to Postgres :5433 for full session support.
5. **`recovery_target_action = promote`** — Postgres auto-promotes after WAL replay on cold start. Without this, databases stay read-only after container eviction + restore.
6. **API key in connection string** — Drizzle Kit and pg tools need a single URL string. We encode API key as password in `postgresql://podgres:KEY@host:443/DB_ID` format. The key is extracted by `@podgres/pg`'s connection parser and sent as `Authorization: Bearer` header in the WebSocket upgrade.
7. **Single replica first** — prove the pglogical streaming works before adding multi-region topology.
8. **Dashboard SSR on Workers** — same stack as Miiglu dashboard, low latency.
9. **Snapshot-based branching over pglogical** — Each branch is an independent container provisioned from a WAL-G backup snapshot. Not thin clones or streaming replicas. Simpler to build, fully isolated, no shared-storage complexity. Acceptable trade-off: branch creation takes as long as a backup-push (~seconds), not instant.
