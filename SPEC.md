# Podgres — Edge Database for Cloudflare Workers

**Status**: Implementation  
**Date**: 2026-07-15  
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
┌──────────────────────────────────────────────────────────────────┐
│  User's App (Worker, curl, browser, etc.)                        │
│  ┌────────────────────────────────────────────────────────────┐   │
│  │ HTTPS fetch → { "sql": "SELECT * FROM users",             │   │
│  │                  "params": [] }                            │   │
│  └────────────────────────┬───────────────────────────────────┘   │
│                           │ Worker → DO stub                      │
│                           ▼                                       │
│  ┌────────────────────────────────────────────────────────────┐   │
│  │ PodgresSandbox (Container DO)                               │   │
│  │                                                             │   │
│  │  POST /query ──→ write JSON file ──→ sql-bridge (Go)       │   │
│  │                                         │ pgx               │   │
│  │                                         ▼                   │   │
│  │                                   ┌──────────┐              │   │
│  │                                   │PgBouncer │              │   │
│  │                                   │:5432     │              │   │
│  │                                   └────┬─────┘              │   │
│  │                                        │                    │   │
│  │                                   ┌────▼─────┐              │   │
│  │                                   │PostgreSQL│              │   │
│  │                                   │16 :5433  │              │   │
│  │                                   │local NVMe│              │   │
│  │                                   └────┬─────┘              │   │
│  │                                        │                    │   │
│  │                                   ┌────▼─────┐              │   │
│  │                                   │  WAL-G   │──▶ R2 (S3)  │   │
│  │                                   └──────────┘              │   │
│  └────────────────────────────────────────────────────────────┘   │
│                                                                   │
│  Control Plane (Worker)                                           │
│  ┌────────────────────────────────────────────────────────────┐   │
│  │  PodgresDO → provision, destroy, status                    │   │
│  │  D1 → metadata (Drizzle ORM)                               │   │
│  │  R2 → WAL archives (S3-compatible)                         │   │
│  └────────────────────────────────────────────────────────────┘   │
└──────────────────────────────────────────────────────────────────┘
```

### Connectivity Matrix

| Interface | Works now? | User setup | Use case |
|---|---|---|---|
| HTTP Query API (`POST /query`) | ✅ Free | None | Apps, Workers, curl |
| sql-bridge (Go) query engine | ✅ Free | None | Production-grade SQL→JSON |
| Outerbase Studio (web SQL) | 🔜 Future | None | Browser-based DB admin |
| psql via cloudflared | ✅ Free | Install cloudflared | Power users, debugging |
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
5. sql-bridge (Go + pgx) connects to PgBouncer on :5432, executes parameterized query
6. pgx maps Postgres types to native Go types, serializes to JSON
7. DO parses stdout JSON, returns to client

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
// 1. initdb → fresh Postgres cluster
// 2. postgresql.conf (WAL archiving)
// 3. WAL-G env + wrapper script
// 4. Start Postgres on :5433
// 5. Wait pg_isready
// 6. Create user + database
// 7. WAL-G backup-push (initial base backup → R2)
// 8. Start PgBouncer on :5432
// 9. Query API is live (sql-bridge → PgBouncer → Postgres)
```

### Cold Start (After Sleep)

```typescript
// On wake:
// 1. Check PGDATA presence
// 2. If missing: WAL-G backup-fetch LATEST → recovery
// 3. If present: start Postgres normally
// 4. Wait pg_isready
// 5. Start PgBouncer
// 6. Query API is live
```

### Graceful Shutdown

```typescript
// On destroy or idle:
// 1. WAL-G backup-push (final base backup → R2)
// 2. pg_ctl stop -m fast
// 3. destroy()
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

1. **Continuous archiving**: `postgresql.conf` sets `archive_mode = on` with `archive_command = wal-g wal-push %p`. Every time Postgres finishes a WAL segment (16MB by default, or every `archive_timeout = 60s`), it's compressed and uploaded to R2.

2. **Base backups**: `wal-g backup-push PGDATA` runs on first boot (after initdb) and on destroy. A base backup is the starting point for recovery; WAL segments replay on top.

3. **Restore**: On cold start, `wal-g backup-fetch PGDATA LATEST` downloads the latest base backup, then Postgres replays all WAL segments from R2 in recovery mode.

4. **Storage layout in R2**:
   ```
   podgres-archive/
     clients/
       test-c11/
         basebackups_005/         ← base backup (compressed)
         wal_005/                  ← WAL segments (incremental)
   ```

### Production readiness checklist

- [x] Base backup on first boot
- [x] Continuous WAL archiving (every 60s or on segment switch)
- [x] Base backup on destroy
- [x] Cold-start recovery from R2
- [ ] WAL-G backup verification cron (periodic restore test)
- [ ] Backup retention policy (delete old WALs)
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

### `DELETE /v1/databases/:id`
Destroy database. Runs WAL-G base backup, stops Postgres, deletes R2 data, soft-deletes D1 row.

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

### How it's built
- Multi-stage Docker build: `golang:1.23-alpine` → compiles static binary → copied to runtime image
- Binary size: ~8MB (statically linked, no libc dependency)
- Dependencies: `github.com/jackc/pgx/v5` (Postgres driver)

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

## 9. ORM Compatibility Path (Future)

### Phase 1 — HTTP SDK
```ts
import { createClient } from '@podgres/client'
const db = createClient({ databaseId: 'acme' })
await db.query('SELECT * FROM users')
```

### Phase 2 — Drizzle HTTP Driver
```ts
import { drizzle } from 'drizzle-orm/pg-proxy'
const db = drizzle(async (sql, params) => {
  const res = await fetch(`https://api.podgres.dev/v1/db/query`, {
    method: 'POST',
    body: JSON.stringify({ sql, params }),
  })
  return res.json()
})
await db.select().from(users)
```

### Phase 3 — Prisma Driver Adapter
```ts
const adapter = new PodgresAdapter(env)
const prisma = new PrismaClient({ adapter })
```

### Phase 4 — psql via cloudflared (power users)
```
cloudflared access tcp --hostname acme.podgres.dev --url localhost:5432
psql -h localhost -p 5432 -U podgres -d acme
```

---

## 10. Storage Schema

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

## 11. Pricing

| Tier | Price | Queries | Extensions | PITR |
|---|---|---|---|---|
| Free | $0 | 10k/day | All | 24h |
| Pro | $15/mo | 100k/day | All | 7 days |
| Scale | $49/mo | Unlimited | All | 30 days |

Containers sleep when idle — pay only for active CPU + R2 storage.

---

## 12. Build Phases

| Phase | What | Status |
|---|---|---|
| 1 | Container: Postgres + PgBouncer + WAL-G | ✅ Done |
| 2 | Provisioning pipeline (DO + Sandbox) | ✅ Done |
| 3 | HTTP Query API (psql --csv) | ✅ Done |
| 4 | sql-bridge (Go + pgx, production query engine) | ✅ Done |
| 5 | R2 backup system (base backup + WAL archiving) | ✅ Done |
| 6 | Workers SDK / client library | 🔜 Future |
| 7 | Outerbase Studio embed | 🔜 Future |
| 8 | ORM adapters (Drizzle pg-proxy, Prisma) | 🔜 Future |
| 9 | Spectrum for direct psql (launch) | 🔜 On launch |
