# Podgres — Production Phase

**Status**: Planning  
**Date**: 2026-07-18  
**Author**: Miiglu LTD

---

## Overview

Phase 2 takes Podgres from working prototype to production-ready DBaaS. Four pillars:

| Pillar | What | Why |
|---|---|---|
| Instrumentation | Usage tracking, query perf, storage metrics | Billing, monitoring, debugging |
| ORM Adapters | HTTP-native Drizzle/Prisma drivers | Developers use their ORM, not raw SQL |
| Read Replicas | Second Sandbox in different region | Scale reads, geo-locality |
| Dashboard + Admin | User UI + admin panel | Self-service, observability |

---

## Pillar 1: Instrumentation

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
Plaintext key returned once. User must save it. Dashboard shows key prefix + last 4 chars for identification.

### 5.2 Request Authentication

Every API call includes the key in an HTTP header:

```
POST /v1/query
Authorization: Bearer pod_v1_aBcDeF...
X-Database-Id: acme
Content-Type: application/json

{ "sql": "SELECT * FROM users WHERE id = $1", "params": [1] }
```

**Validation flow**:
1. Worker parses `Authorization` header, extracts key
2. Resolves `X-Database-Id` to Durable Object
3. DO fetches stored `sha256(key_hash)` from its storage
4. DO computes `sha256(incoming_key)`, compares
5. Match → execute query. No match → 401

### 5.3 Environment Variable Setup

Node.js / NestJS / TypeScript:
```env
PODGRES_API_KEY=pod_v1_aBcDeF...
PODGRES_DB_ID=acme
```

```ts
import { createPodgresClient } from '@podgres/client';

const db = createPodgresClient();

// Raw SQL
const { rows } = await db.query('SELECT * FROM users WHERE id = $1', [1]);
```

Python (Django / FastAPI):
```env
PODGRES_API_KEY=pod_v1_aBcDeF...
PODGRES_DB_ID=acme
```

```python
from podgres import PodgresClient

db = PodgresClient()
rows = db.query("SELECT * FROM users WHERE id = %s", [1])
```

### 5.4 ORM Connection Flow

**Drizzle**: Uses `drizzle-orm/pg-proxy` — sends each query as HTTP POST. Transactions are batched into single multi-statement requests.

```ts
import { drizzle } from 'drizzle-orm/pg-proxy';

const db = drizzle(async (sql, params) => {
  const res = await fetch('https://podgres.dev/v1/query', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.PODGRES_API_KEY}`,
      'X-Database-Id': process.env.PODGRES_DB_ID!,
    },
    body: JSON.stringify({ sql, params }),
  });
  return res.json();
});

// Works normally — Drizzle batches transactions internally
await db.transaction(async (tx) => {
  await tx.insert(users).values({ name: 'Alice' });
  await tx.insert(orders).values({ userId: 1, total: 100 });
});
// → Single HTTP request: BEGIN; INSERT INTO users ...; INSERT INTO orders ...; COMMIT;
```

**Prisma**: Custom adapter via `@prisma/adapter-pg-proxy` pattern. Same flow — all SQL over HTTP POST.

### 5.5 Transaction Model

Transactions work because ORMs can batch into one request:

| ORM | How transactions work |
|---|---|
| Drizzle | `db.transaction(tx => ...)` — all statements in one HTTP call |
| Prisma | `prisma.$transaction([...])` — batch in one HTTP call |
| Raw SQL | `BEGIN; INSERT; COMMIT` — single multi-statement request |

No open TCP connection = no long-lived transactions. Every request is atomic.

### 5.6 Security Boundaries

```
User's App
  │  HTTPS (encrypted in transit)
  ▼
Cloudflare Edge (TLS termination, DDoS protection)
  │  X-Real-IP, rate limiting
  ▼
Worker (validates API key format, routes to DO)
  │  sha256(key) comparison
  ▼
Durable Object (state: key hash, provision config)
  │  Executes only if key matches
  ▼
Sandbox Container (Postgres, no key access)
  │  Queries are parameterized, no shell injection
  ▼
Postgres (data at rest)
```

| Layer | What it protects |
|---|---|
| API key | Database access — rotate via dashboard |
| DO storage | Key hashes — never leaves DO memory |
| Sandbox | No key access — only receives pre-validated queries |
| R2 | Backups are isolated per-client prefix |
| Cloudflare Edge | DDoS, TLS, rate limiting built-in |

### 5.7 Environment Variable Cheat Sheet

| Framework | Env Vars | Client |
|---|---|---|
| Node.js | `PODGRES_API_KEY`, `PODGRES_DB_ID` | `@podgres/client` |
| NestJS | Same + ConfigModule | `@podgres/client` |
| Python / FastAPI | Same | `podgres` (pip) |
| Django | Same + `DATABASES` custom backend | `django-podgres` |
| Next.js | Same + `NEXT_PUBLIC_*` for client | `@podgres/client` |
| Workers | `env.PODGRES_API_KEY` in binding | `@podgres/client/workers` |

---

## Migrations

### Problem
Most migration tools (Prisma Migrate, Alembic, Flyway) expect a persistent TCP connection. Podgres is HTTP-native.

### Solution — Three Approaches

#### Approach 1: Raw SQL (already works)
Multi-statement DDL sent via the query API. Users manage their own migration files and apply them manually:

```bash
# Apply migration
curl -X POST https://podgres.dev/v1/query \
  -H "Authorization: Bearer pod_v1_..." \
  -d '{"sql": "CREATE TABLE IF NOT EXISTS _podgres_migrations (id serial primary key, name text unique, applied_at timestamptz default now()); ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url text; INSERT INTO _podgres_migrations (name) VALUES ('\''002_add_avatar'\'');"}'
```

Simple, works today, no dependencies. Best for small teams.

#### Approach 2: Drizzle Kit (recommended for Node.js)
Drizzle Kit works over the pg-proxy HTTP adapter. Users define schema in TypeScript and run `drizzle-kit push` or `drizzle-kit generate` + `drizzle-kit migrate` — all over HTTP:

```ts
// schema.ts — standard Drizzle schema
export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name'),
  createdAt: timestamp('created_at').defaultNow(),
});
```

```bash
# Drizzle Kit generates SQL migration files from schema diffs
npx drizzle-kit generate
# Drizzle Kit applies migrations over HTTP POST (through our proxy)
npx drizzle-kit migrate
```

Drizzle tracks applied migrations in a `__drizzle_migrations` table automatically.

#### Approach 3: Podgres CLI (universal)
Custom CLI that works with any language:

```bash
# Install
npm install -g @podgres/cli
# or
pip install podgres-cli

# Configure
export PODGRES_API_KEY=pod_v1_...
export PODGRES_DB_ID=acme

# Run migrations from SQL files
podgres migrate ./migrations/
```

**How it works**:
1. Reads SQL files from `./migrations/` (sorted by name: `001_create_users.sql`, `002_add_index.sql`)
2. Sends each file as a multi-statement query via the HTTP API
3. Tracks applied migrations in `_podgres_migrations` table
4. Skips already-applied migrations (idempotent)

**Migration file format**:
```sql
-- 001_create_users.sql
CREATE TABLE users (
  id serial primary key,
  email text not null unique,
  name text,
  created_at timestamptz default now()
);

-- Seed data (optional, runs as part of same multi-statement)
INSERT INTO users (email, name) VALUES ('admin@example.com', 'Admin');
```

```sql
-- 002_add_avatar.sql
ALTER TABLE users ADD COLUMN avatar_url text;
CREATE INDEX idx_users_email ON users (email);
```

**CLI output**:
```
$ podgres migrate ./migrations/
✓ 001_create_users.sql  (12.3ms)
✓ 002_add_avatar.sql    (3.1ms)
  → Database is up to date
```

### Recommendation

| Use case | Approach |
|---|---|
| Solo dev, small project | Raw SQL via query API |
| Node.js / TypeScript team | Drizzle Kit + pg-proxy |
| Python / Django / multi-language | Podgres CLI |
| CI/CD pipeline | Podgres CLI (idempotent, no DB state needed) |

All three are supported — users pick their comfort level.

## Pillar 2: HTTP ORM Adapters

### 2.1 Architecture

ORM → HTTP → Podgres Query API → sql-bridge → Postgres.

```
Drizzle ORM ──→ drizzle-orm/pg-proxy ──→ POST /query ──→ sql-bridge
Prisma       ──→ @prisma/adapter-pg-proxy ──→ POST /query ──→ sql-bridge
```

### 2.2 Drizzle pg-proxy Driver

Add a `/proxy/drizzle` endpoint that accepts Drizzle's proxy format:

```typescript
// Drizzle calls this function for every query
const db = drizzle(async (sql: string, params: any[]) => {
  const res = await fetch(`https://podgres.dev/v1/databases/${id}/query`, {
    method: 'POST',
    body: JSON.stringify({ sql, params }),
  });
  const data = await res.json();
  // Drizzle expects { rows: any[] }
  return { rows: data.rows ?? [] };
});

// Usage — standard Drizzle
await db.select().from(users).where(eq(users.email, email));
```

### 2.3 Prisma Adapter

Prisma requires `@prisma/adapter-pg-proxy`. Our query endpoint returns:
- `rows`: array of row objects
- `fields`: column names (for Prisma to map types)

```prisma
generator client {
  provider        = "prisma-client-js"
  previewFeatures = ["driverAdapters"]
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")  // proxied through our HTTP API
}
```

### 2.4 Implementation

New endpoint: `POST /v1/databases/:id/orm-proxy`

Same as `/query` but returns response in ORM-native format (Drizzle/Prisma compatible). Detects adapter via header (`X-ORM-Adapter: drizzle` or `X-ORM-Adapter: prisma`).

### 2.5 HTTP Client Package

```typescript
npm install @podgres/client

import { Podgres } from '@podgres/client';

const db = new Podgres({ databaseId: 'acme', apiKey: '...' });
await db.query('SELECT * FROM users WHERE id = $1', [1]);
```

---

## Pillar 3: Read Replicas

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

### 3.4 Limitations (v1)
- Asynchronous replication — lag depends on WAL shipping speed
- Manual region selection — no automatic geo-routing yet
- One replica per database initially

---

## Pillar 4: User Dashboard + Admin

### 4.1 User-Facing API Endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/databases` | Create |
| `GET` | `/v1/databases` | List all |
| `GET` | `/v1/databases/:id` | Status |
| `DELETE` | `/v1/databases/:id` | Destroy |
| `POST` | `/v1/databases/:id/stop` | Evict + restore |
| `POST` | `/v1/databases/:id/query` | Run SQL |
| `POST` | `/v1/databases/:id/orm-proxy` | ORM query |
| `GET` | `/v1/databases/:id/metrics` | Query perf, usage |
| `GET` | `/v1/databases/:id/storage` | Storage breakdown |
| `GET` | `/v1/databases/:id/backups` | List R2 backups |
| `POST` | `/v1/databases/:id/restore` | PITR to timestamp |
| `POST` | `/v1/databases/:id/replicas` | Create replica |
| `GET` | `/v1/databases/:id/replicas` | List replicas |
| `DELETE` | `/v1/databases/:id/replicas/:rid` | Delete replica |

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

## Build Phases

| Phase | What | Time |
|---|---|---|
| 1 | pg_stat_statements + config rebuild | Immediate |
| 2 | Per-query metrics + DO storage accumulation | Week 1 |
| 3 | Analytics Engine write | Week 1 |
| 4 | D1 billing table + Queue flush | Week 2 |
| 5 | Storage measurement (R2 list + PGDATA du) | Week 2 |
| 6 | Metrics API endpoints | Week 2 |
| 7 | ORM proxy endpoint | Week 3 |
| 8 | @podgres/client npm package | Week 3 |
| 9 | Read replica (single) | Week 4-5 |
| 10 | User dashboard (MVP) | Week 5-6 |
| 11 | Admin panel (MVP) | Week 6 |
| 12 | Beta testing + polish | Week 7-8 |

---

## Key Decisions

1. **pg_stat_statements is free** — already in Postgres, just needs loading. Skip building our own query analysis.
2. **Analytics Engine for perf data, D1 for billing** — Analytics Engine is write-optimized for time-series; D1 is for immutable billing records.
3. **ORM proxy is a thin wrapper** — no complex SQL parsing. Drizzle/Prisma send parameterized SQL, we pass through to sql-bridge. Just need response format negotiation.
4. **Single replica first** — prove the pglogical streaming works before adding multi-region topology.
5. **Dashboard SSR on Workers** — same stack as Miiglu dashboard, low latency.
