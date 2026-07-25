# Podgres — Production Phase (Updated)

**Status**: Beta → GA
**Date**: 2026-07-23
**Author**: Miiglu LTD

---

## Overview

This spec extends `PHASE2_PRODUCTION.md` with four additions:

1. **Prisma Demo → Production Grade** — LISTEN/NOTIFY demo validating real-time features
2. **React Demo Frontend** — Browser-based UI connecting to the demo API
3. **podgres-extended.md Features** — Branch-to-Browser (COMPLETE) + Semantic Replication Hooks feasibility and phase assignment
4. **Branch-to-Browser CLI** — `@podgres/cli` published, PGlite extension auto-detection, local psql/IDE access

---

## 1. Prisma Demo Upgrade — Production Grade

### 1.1 Current State

The existing `examples/prisma-demo` has:
- Full Prisma schema (users, posts, comments, orders, products, embeddings, notifications, sessions, webhooks, audit logs, conversations)
- CRUD routes for `/users`, `/posts`, `/seed`
- Pool WebSocket transport via `@podgres/pg`
- Working cold start, warm queries, concurrent benchmarks

### 1.2 What's Missing

The demo doesn't exercise **LISTEN/NOTIFY** — the feature that proves Podgres's WebSocket transport preserves session state (unlike PgBouncer transaction mode which breaks it).

### 1.3 Upgrade Plan

#### A. LISTEN/NOTIFY Routes

| Route | Method | Purpose |
|-------|--------|---------|
| `POST /realtime/subscribe` | POST | `LISTEN` on a channel via a dedicated `@podgres/pg` Client |
| `GET /realtime/stream` | GET (SSE) | Server-Sent Events streaming NOTIFY payloads to the browser |
| `POST /realtime/publish` | POST | `NOTIFY` a JSON payload on a channel |

**Implementation:**

```typescript
// src/routes/realtime.ts
// Maintains a Map<channel, Set<ReadableStreamDefaultController>>
// When a NOTIFY arrives on a channel, fan out to all SSE listeners

// Subscribe endpoint: creates a dedicated @podgres/pg Client
// that calls LISTEN 'channel_name' and forwards events to SSE stream

// Publish endpoint: calls NOTIFY 'channel_name' 'payload'
```

**Key detail:** Each `LISTEN` requires a dedicated `@podgres/pg` Client with its own WebSocket connection. This is because LISTEN is session-state — it must survive across queries. This is exactly what Podgres's WS transport supports (direct to Postgres, bypassing PgBouncer).

#### B. Event-Driven Routes

| Event | Trigger | Channel | Payload |
|-------|---------|---------|---------|
| Post created | `POST /posts` | `post_created` | `{ id, title, authorName, createdAt }` |
| Order status change | `PATCH /orders/:id/status` | `order_{userId}` | `{ orderId, oldStatus, newStatus }` |
| New comment | `POST /posts/:id/comments` | `post_{postId}` | `{ commentId, postId, authorName, body }` |
| Global feed | Any post created | `global_feed` | `{ type: 'post', ... }` |

#### C. Missing CRUD Routes

| Route | Methods | Models |
|-------|---------|--------|
| `/orders` | GET, POST | Order, OrderItem |
| `/orders/:id/status` | PATCH | Order (status transition) |
| `/products` | GET, POST, PUT, DELETE | Product |
| `/posts/:id/comments` | GET, POST | Comment |
| `/search` | POST | Embedding (pgvector similarity) |

### 1.4 Database Setup

The existing `test-prisma` database already has the schema applied. The demo will:

1. `podgres push` — apply schema via CLI
2. `podgres migrate` — track migrations
3. Seed data via `POST /seed`

---

## 2. React Demo Frontend

### 2.1 Purpose

A browser-based UI that proves Podgres works end-to-end: React frontend → Hono API → Podgres → LISTEN/NOTIFY → SSE → React re-render.

### 2.2 Stack

| Layer | Technology | Why |
|-------|-----------|-----|
| Build | Vite | Fast dev, native ESM |
| UI | React 19 + Tailwind CSS v4 | Modern, minimal |
| State | React Query (TanStack Query) | Cache + refetch |
| Real-time | EventSource (SSE) | Native browser API, no deps |
| API client | fetch + custom hook | Thin wrapper |

### 2.3 Pages

| Page | Route | What it shows |
|------|-------|---------------|
| Dashboard | `/` | Post list, order list, product list |
| Create Post | `/posts/new` | Form → POST → appears in live feed |
| Live Feed | `/feed` | SSE stream of all real-time events |
| Orders | `/orders` | Order management, status transitions |
| Search | `/search` | Semantic search via pgvector |

### 2.4 Real-Time Flow

```
1. User creates post via form
2. React sends POST /posts to Hono API
3. Hono inserts via Prisma → Podgres
4. Hono executes NOTIFY 'post_created' '{...}'
5. Hono returns 201 to React
6. LISTEN client in Hono receives NOTIFY
7. Hono fans out to all SSE connections on 'post_created'
8. React's EventSource receives SSE event
9. React Query invalidates cache, re-renders post list
```

**Total latency:** < 100ms from POST to re-render (all edge, no polling).

### 2.5 Project Structure

```
examples/prisma-demo-react/
├── src/
│   ├── App.tsx
│   ├── pages/
│   │   ├── Dashboard.tsx
│   │   ├── CreatePost.tsx
│   │   ├── Feed.tsx
│   │   ├── Orders.tsx
│   │   └── Search.tsx
│   ├── hooks/
│   │   ├── usePosts.ts
│   │   ├── useOrders.ts
│   │   └── useRealtime.ts    # SSE hook
│   └── lib/
│       └── api.ts            # fetch wrapper
├── index.html
├── package.json
├── vite.config.ts
└── tsconfig.json
```

---

## 3. podgres-extended.md Features — Feasibility Analysis

### 3.1 Feature 1: Branch-to-Browser ✅ COMPLETE

**Concept:** `podgres dev --branch feature-alpha` streams a pg_dump snapshot to local PGlite WASM, exposing `postgresql://localhost:5432/<branch>`.

#### Implementation

| Component | Difficulty | Status | Actual |
|-----------|-----------|--------|--------|
| DO handleBranch() — pg_dump → R2 | Low | ✅ Done | `pg_dump --inserts` → temp file → readFile → R2 PUT |
| Worker routes: POST /branches + GET /download | Low | ✅ Done | Auth via DO `/auth`, Worker reads R2 directly |
| CLI two-step flow: create + download | Low | ✅ Done | POST create → JSON, GET download → SQL dump |
| PGlite WASM restore | Low | ✅ Done | `db.exec(sql)` applies schema+data |
| pg-gateway TCP server | Low | ✅ Done | localhost:5432, trust auth |
| Extension auto-detection | Medium | ✅ Done | Parse `CREATE EXTENSION` → load WASM extensions |
| PII masking | Medium | ✅ Done | `--mask "users:email,phone"` |
| Branch management | Low | ✅ Done | `--list`, `--delete`, `--reuse` |
| Branch-named connection string | Low | ✅ Done | `postgresql://postgres@localhost:5432/<branch>` |
| Merge-back | High | 🔜 Future | Diff local vs original → generate migration SQL |
| PITR streaming | Medium | 🔜 Future | `--pitr <timestamp>` flag |

#### Architecture

```
User runs: podgres dev --branch feature-alpha

CLI sends request to Podgres Worker:
  POST /v1/databases/:id/branches
  { name: "feature-alpha", pitr: true }

Worker:
  1. Triggers pgBackRest --type=time --target=<timestamp> on primary
  2. Streams resulting PGDATA as tar.zst over WebSocket
  3. CLI catches tar into temp directory

CLI:
  4. Extracts tar to ~/.podgres/branches/feature-alpha/
  5. Boots PGlite WASM with extracted PGDATA
  6. Starts pg-gateway on localhost:5432
  7. Returns: postgresql://localhost:5432/feature-alpha
```

#### Unique Advantage

No other Postgres provider (Neon, Supabase, PlanetScale) lets you stream a production branch to a local WASM runtime. This is a **killer feature for AI agents** — they can run destructive migrations and tests locally at zero cost to cloud infrastructure.

| Provider | Local branch streaming | AI agent support |
|----------|----------------------|------------------|
| Podgres | ✅ PGlite WASM via CLI | ✅ Native |
| Neon | ❌ Cloud-only branches | ❌ Requires cloud compute |
| Supabase | ❌ Cloud-only branches | ❌ Requires cloud compute |
| PlanetScale | ❌ MySQL only | ❌ No WASM runtime |

---

### 3.2 Feature 2: Edge-Driven Semantic Replication Hooks

**Concept:** When a row is inserted/updated, a Postgres trigger fires `pg_notify` → Cloudflare Queue → Workers AI (Llama 3 for tagging, BGE for embeddings) → pgvector UPDATE. No ETL pipeline needed.

#### Feasibility Assessment

| Component | Difficulty | Status | Effort |
|-----------|-----------|--------|--------|
| Postgres triggers + NOTIFY | Low | Standard Postgres | 0 days |
| NOTIFY → Cloudflare Queue bridge | Medium | Go binary in container (like sql-bridge) | ~3-4 days |
| Cloudflare Queue consumer Worker | Low | Standard CF Worker | ~1 day |
| Workers AI integration | Low | Standard CF API call | ~1 day |
| pgvector UPDATE | Low | Already working | 0 days |
| `podgres.yaml` config parser | Low | YAML → pipeline definition | ~1 day |
| **Total** | | | **~6-7 days** |

#### Architecture

```
User writes to Postgres:
  INSERT INTO movies (title, description) VALUES ('Inception', 'A mind-bending thriller...')

Postgres trigger fires:
  NOTIFY podgres_hooks, '{"table":"movies","action":"INSERT","row":{...}}'

NOTIFY → Cloudflare Queue bridge (Go binary in container):
  Catches NOTIFY via LISTEN
  Sends JSON message to CF Queue: semantic_hooks

CF Queue consumer Worker:
  1. Pulls message from queue
  2. Reads podgres.yaml config for table "movies"
  3. Sees: trigger_column="description", pipeline=[tagging, vectorize]
  4. Calls Workers AI: @cf/meta/llama-3-8b-instruct → 3 tags
  5. Calls Workers AI: @cf/baai/bge-large-en-v1.5 → 1536-dim vector
  6. Executes via Podgres HTTP API:
     UPDATE movies SET tags='thriller,sci-fi,mystery',
       description_vector='[0.12, -0.45, ...]'::vector
     WHERE id=1
```

#### `podgres.yaml` Config

```yaml
version: "2026.1"
database:
  id: "podgres_cluster_prod_01"
  scale_to_zero:
    idle_timeout: "5m"

features:
  semantic_replication:
    - table: "movies"
      trigger_column: "description"
      pipeline:
        - action: "tagging"
          model: "@cf/meta/llama-3-8b-instruct"
          prompt: "Analyze the input description and generate exactly 3 comma-separated category tags."
          target_column: "tags"
        - action: "vectorize"
          model: "@cf/baai/bge-large-en-v1.5"
          target_column: "description_vector"
```

#### Unique Advantage

No other Postgres provider has built-in AI processing on row changes. Developers currently set up Kafka + Debezium + Lambda + Workers AI manually. Podgres makes this a config file.

| Provider | Built-in AI on row changes | ETL complexity |
|----------|--------------------------|----------------|
| Podgres | ✅ Declarative config | Zero — handled by platform |
| Neon | ❌ Requires external pipeline | Kafka + Debezium + Lambda |
| Supabase | ❌ Requires Edge Functions | Manual trigger + function |
| PlanetScale | ❌ No triggers | N/A |

---

## 4. Updated Production Phases

### Phase 2 (Current) — ORM + CLI

| # | What | Status |
|---|------|--------|
| 1-9 | Core infrastructure, pgBackRest, WebSocket, @podgres/pg | ✅ Done |
| 10 | @podgres/client HTTP SDK | ✅ Done |
| 11 | Query instrumentation + Analytics Engine | ✅ Done |
| 12 | D1 billing (usageHourly, balances, computeHours, recordUsage) | ✅ Done |
| 13 | Tier types extracted to tiers.ts | ✅ Done |
| 14 | TIER_SPEC.md published | ✅ Done |
| 15 | AE slowest queries: fixed response parsing (`data` not `result`), removed ORDER BY (AE 422), sort in JS | ✅ Done |
| 16 | AE blob4 fingerprint: SQL text stored in blob4 for query identification | ✅ Done |
| 17 | Storage tracking: recordStorageUsage() via pg_database_size() | ✅ Done |
| 18 | Disk guard: physical disk measurement via df + tier-based limits (80% soft / 95% hard) | ✅ Done |
| 19 | Disk info in /health, /usage, and query response headers (X-Disk-*) | ✅ Done |
| 20 | Free tier sleepAfter changed from 5m to 30m | ✅ Done |
| 21 | pgBackRest config: zstd compression, delta restore, bundle mode, async archiving | ✅ Done |
| 22 | Health endpoint verifies read-write (pg_is_in_recovery check) | ✅ Done |
| 23 | DO force-promote after recovery (pg_promote with 60s timeout) | ✅ Done |
| 24 | Seed command retry with exponential backoff on transient PG errors | ✅ Done |
| 25 | Dev server: CHECKPOINT before close + 200ms delay for data persistence | ✅ Done |
| 26 | WAL optimization: archive_timeout=30, process-max=4, repo1-hardlink=y, wal_keep_size=256 | ✅ Done |
| 27 | Restore optimization: process-max=4 (2x faster), recovery wait 60s (was 120s) | ✅ Done |
| 28 | Disk guard fix: /usage endpoint now uses tier limit denominator (not physical disk) | ✅ Done |

### Phase 3 — Production Grade Demo ✅ DONE

| # | What | Effort | Status |
|---|------|--------|--------|
| 15 | Prisma demo: LISTEN/NOTIFY routes (subscribe, stream, publish) | 2 days | ✅ Done |
| 16 | Prisma demo: Event-driven routes (post_created, order_status, comments) | 1 day | ✅ Done |
| 17 | Prisma demo: Missing CRUD routes (orders, products, comments, search) | 2 days | ✅ Done |
| 18 | Prisma demo: Modularize — services, repos, validators, routes per domain | 1 day | ✅ Done |
| 19 | React demo: Vite + React 19 + Tailwind + React Query scaffold | 1 day | ✅ Done |
| 20 | React demo: Dashboard page (post list, order list, product list) | 1 day | ✅ Done |
| 21 | React demo: Create post form + live feed (SSE) | 1 day | ✅ Done |
| 22 | React demo: Order management + status transitions | 1 day | ✅ Done |
| 23 | React demo: Semantic search via pgvector | 1 day | ✅ Done |
| 24 | End-to-end testing: Create → NOTIFY → SSE → React re-render | 1 day | ✅ Done |

### Phase 4 — Semantic Replication Hooks

| # | What | Effort | Status |
|---|------|--------|--------|
| 24 | NOTIFY → Cloudflare Queue bridge (Go binary in container) | 3-4 days | 🔜 Future |
| 25 | Cloudflare Queue consumer Worker | 1 day | 🔜 Future |
| 26 | Workers AI integration (Llama 3 tagging + BGE embedding) | 1 day | 🔜 Future |
| 27 | `podgres.yaml` config parser | 1 day | 🔜 Future |
| 28 | pgvector UPDATE pipeline | 1 day | 🔜 Future |

### Phase 5 — Branch-to-Browser + Merge-back + PITR

| # | What | Effort | Status |
|---|------|--------|--------|
| 29 | Worker endpoint: pg_dump streaming → R2 upload | 1 day | ✅ Done |
| 30 | CLI `podgres dev --branch` — download snapshot + PGlite + pg-gateway | 2 days | ✅ Done |
| 31 | CLI `podgres merge --branch` — diff local vs cloud + generate migration SQL + apply | 2-3 days | ✅ Done |
| 32 | PITR streaming: `--pitr <timestamp>` flag (stop PG → pgBackRest restore → pg_dump → stream) | 1-2 days | 🔜 Future |
| 33 | PII masking: `--mask <table:col1,col2>` flag (post-restore SQL redaction) | 1-2 days | ✅ Done |
| 34 | Local branch management: `--list`, `--delete`, `--reuse` | 1 day | ✅ Done |
| 35 | PGlite extension auto-detection (parse CREATE EXTENSION → load WASM extensions) | 1 day | ✅ Done |
| 36 | Extension registry: vector, postgis, pg_textsearch, pg_hashids, pg_ivm, pg_uuidv7, pgtap, age | 1 day | ✅ Done |
| 37 | Branch-named connection string: `postgresql://postgres@localhost:5432/<branch>` | 0.5 day | ✅ Done |
| 38 | `@podgres/cli@0.5.0` published to npm | 0.5 day | ✅ Done |
| 39 | CLI `podgres seed --branch` — pg_dump data-only → bulk INSERT via WebSocket + truncate + verify | 1-2 days | ✅ Done |
| 40 | CLI `podgres seed --verify-only` — skip dump/insert, verify existing data | 0.5 day | ✅ Done |
| 41 | CLI `podgres seed --deep-verify` — md5 checksums per table for corruption detection | 1 day | ✅ Done |
| 42 | Merge: ALTER COLUMN TYPE with USING clause for type casting | 0.5 day | ✅ Done |
| 43 | Merge: FK dependency ordering (CREATE TABLE before ALTER TABLE FKs) | 0.5 day | ✅ Done |
| 44 | Merge: Extension auto-provisioning (CREATE EXTENSION from local dump) | 1 day | ✅ Done |
| 45 | Merge: Per-statement execution with individual transaction rollback | 0.5 day | ✅ Done |
| 46 | Merge: `--stop-on-error` flag | 0.5 day | ✅ Done |
| 47 | PGlite: 256MB initialMemory + chunked SQL restore (5MB chunks) for large dumps | 1 day | ✅ Done |
| 48 | PGlite: CHECKPOINT before close + 200ms delay for data persistence | 0.5 day | ✅ Done |
| 49 | Auto-port finding for pg-gateway (5432-5450 range) | 0.5 day | ✅ Done |
| 50 | Disk guard: physical disk measurement + tier-based limits (80% soft, 95% hard) | 1 day | ✅ Done |
| 51 | Disk info in /health, /usage, and query response headers | 0.5 day | ✅ Done |

#### Architecture — Full Flow

```
=== DOWNLOAD (podgres dev) ===

User runs: podgres dev --branch feature-alpha

CLI → Worker:
  POST /v1/databases/:id/branches
  { name: "feature-alpha" }

Worker → DO handleBranch():
  1. Container wakes (empty sandbox)
  2. DO runs restoreFromBackup() — pgBackRest restores from R2 (automatic)
  3. PG starts — data is live
  4. pg_dump --inserts → /tmp/branch_feat.sql (read-only, zero impact on live DB)
  5. readFile({encoding: 'none'}) → collect chunks → Uint8Array
  6. R2 PUT: branches.put(clientId/feature-alpha.tar, buf)
  7. Returns JSON: { name, sizeMB, r2Key }

CLI → Worker:
  GET /v1/databases/:id/branches/feature-alpha/download
  Worker reads R2 directly (auth via DO /auth endpoint)
  Streams SQL dump to CLI

CLI:
  8. Saves dump.sql to ~/.podgres/branches/feature-alpha/
  9. Parses CREATE EXTENSION → loads PGlite WASM extensions (vector, postgis, etc.)
  10. PGlite.create({ dataDir, extensions }) → db.exec(sql) applies schema + data
  11. Close + reopen from PGDATA (persistent)
  12. pg-gateway TCP server on localhost:5432
  13. Returns: postgresql://localhost:5432/feature-alpha

=== MERGE BACK (podgres merge) === [PLANNED]

User runs: podgres merge --branch feature-alpha

CLI:
  1. pg_dump local PGlite state → current.sql
  2. Diff original.sql vs current.sql → generates migration SQL
  3. Applies migration to production via podgres migrate
  4. Branch marked as merged

=== PITR (podgres dev with time travel) === [PLANNED]

User runs: podgres dev --branch feature-alpha --pitr "2026-07-24T10:00:00Z"

Worker → DO → Container:
  1. Container wakes
  2. Stop PG
  3. pgBackRest --type=time --target=<ts> restore (from R2)
  4. Start PG
  5. pg_dump --inserts → stream

CLI:
  6. Same as download flow (detect extensions → PGlite → pg-gateway)
```

#### Merge-back Differentiator

| Provider | Local branch | Push changes back |
|----------|-------------|-------------------|
| Podgres | ✅ PGlite WASM via CLI | ✅ Auto-generated migration SQL (planned) |
| Neon | ❌ Cloud-only branches | ❌ No local workflow |
| Supabase | ❌ Cloud-only branches | ❌ No local workflow |
| PlanetScale | ❌ MySQL only | ❌ No branching |
| Turso | ✅ libSQL local | ⚠️ Manual diff required |

### Phase 6 — Read Replicas (per PHASE2_PRODUCTION.md)

| # | What | Effort | Status |
|---|------|--------|--------|
| 33 | Second Sandbox in different region | 1 week | 🔜 Future |
| 34 | pglogical replication setup | 2-3 days | 🔜 Future |
| 35 | Read/write routing | 1-2 days | 🔜 Future |

### Phase 7 — User Dashboard + Admin

| # | What | Effort | Status |
|---|------|--------|--------|
| 36 | User Worker scaffold + auth | 1 week | 🔜 Future |
| 37 | Dashboard: database list, create, detail | 1 week | 🔜 Future |
| 38 | Dashboard: metrics, performance, backups | 1 week | 🔜 Future |
| 39 | Admin panel | 1 week | 🔜 Future |

---

## 5. What Makes Podgres Unique

| Differentiator | Why it matters | Competitors |
|----------------|----------------|-------------|
| **Branch-to-Browser** | AI agents test locally at zero cost | None — Neon/Supabase require cloud sandboxes |
| **PGlite Extension Auto-Detection** | Extensions auto-loaded from pg_dump — no manual config | None — users must manually configure WASM extensions |
| **Merge-back (two-way)** | Changes auto-generate migration SQL for production | Turso: manual diff; Neon/Supabase: no local workflow |
| **PITR streaming** | Time-travel to any point-in-time, stream to local PGlite | Neon: cloud-only PITR; Supabase: no PITR |
| **Semantic Replication Hooks** | AI processing on row changes without ETL | None — requires Kafka/Debezium manually |
| **Scale-to-Zero with Edge Buffer** | DO stays alive, buffers queries while container sleeps | Neon/Supabase drop connections on cold start |
| **WAL CDC (same-container)** | Real-time change capture with <50ms latency, zero network hop | Supabase: 200-400ms (separate Elixir cluster) |
| **LISTEN/NOTIFY over WebSocket** | Real-time pub/sub works in serverless | Most serverless Postgres break this |
| **pgBackRest delta restore** | 9.3s cold start (56% faster than WAL-G) | Neon: ~10s, Supabase: ~15-30s |
| **One connection string for everything** | ORMs, drizzle-kit, Prisma all work via `pg` overrides | Neon has driver adapters, Supabase has direct TCP |
| **Change Processing Pipeline** | Config-driven AI enrichment, webhooks, validation on row changes | Supabase: pass-through only (no processing) |
| **Pipeline Dashboard** | Visual drag-and-drop builder for non-technical users | None — requires coding or external tools |
| **Pipeline SDK** | Programmatic pipelines for complex logic | None — manual trigger/function code |

---

## 6. Realtime Architecture — LISTEN/NOTIFY vs WAL CDC

### 6.1 LISTEN/NOTIFY (Current Demo)

LISTEN/NOTIFY is PostgreSQL's built-in pub/sub. The developer manually fires notifications via triggers:

```sql
-- Developer writes this for EVERY table they want to watch
CREATE OR REPLACE FUNCTION notify_post_change() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('post_created', json_build_object(
    'id', NEW.id, 'title', NEW.title
  )::text);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER on_post_change AFTER INSERT ON posts
  FOR EACH ROW EXECUTE FUNCTION notify_post_change();
```

#### Limitations

| Limitation | Impact |
|-----------|--------|
| **Manual trigger per table** | Forget a table → silent gap in realtime feed |
| **No old row data** | UPDATE/DELETE don't include previous values unless manually constructed |
| **8KB payload limit** | Large rows get truncated |
| **No database-level filtering** | Receive everything, filter in application code |
| **No guaranteed delivery** | Lost if no listener at time of NOTIFY |
| **No change history** | Can't query "what changed in the last 5 minutes" |

### 6.2 WAL-Level CDC (Planned)

WAL CDC reads PostgreSQL's Write-Ahead Log via logical replication slots. Every change to every table is captured automatically — no triggers needed.

```sql
-- One-time setup
ALTER SYSTEM SET wal_level = 'logical';
CREATE PUBLICATION podgres_realtime FOR TABLE posts, orders, comments;
SELECT pg_create_logical_replication_slot('podgres_slot', 'pgoutput');

-- Reader polls the slot — all changes captured automatically
SELECT * FROM pg_logical_slot_peek_changes('podgres_slot', NULL, NULL,
  'proto_version', '1',
  'publication_names', 'podgres_realtime'
);
```

#### How It Compares

| | LISTEN/NOTIFY | WAL CDC |
|---|--------------|---------|
| **Who captures changes** | Developer (via triggers) | PostgreSQL (automatically) |
| **Coverage** | Only tables with triggers | All published tables |
| **Setup per table** | Write trigger + function | Add table to publication |
| **Old row data** | Manual trigger construction | Automatic from WAL |
| **Payload limit** | 8KB | None (full row) |
| **Filtering** | Application code only | Filter at WAL reader (zero DB cost) |
| **Delivery** | Lost if no listener | Replay from last known position |
| **Change history** | None | WAL retained for configured period |

#### Analogy

LISTEN/NOTIFY = a doorbell. You install it on one door. If someone enters through a window, you don't know.

WAL CDC = security cameras. Every entrance is recorded automatically. You just watch the feed.

### 6.3 pgBackRest vs WAL CDC — Same WAL, Different Purpose

Both read PostgreSQL's WAL, but for completely different use cases:

| | pgBackRest | WAL CDC |
|---|-----------|---------|
| **Reads from** | Archived segments (disk/R2) | Replication slot (memory) |
| **Purpose** | Backup, restore, cold start | Real-time change streaming |
| **Latency** | Minutes (batch) | Milliseconds (streaming) |
| **Retention** | Days/weeks (R2 storage) | Seconds/minutes (slot retention) |
| **Status** | ✅ Implemented | 🔜 To be implemented |

They coexist without conflict:

```
PostgreSQL
    ├── writes WAL to disk
    │       ↓
    │   pgBackRest archives to R2
    │       ↓
    │   Backup / restore / cold start (9.3s)
    │
    └── replication slot (in-memory)
            ↓
        Go binary reads CDC
            ↓
        Realtime subscribers (<50ms)
```

### 6.4 Podgres Realtime Architecture

```
PostgreSQL (writes WAL automatically)
    ↓ (same container)
Go binary (WAL reader in Durable Object sandbox)
    ├── Reads logical replication slot
    ├── Decodes WAL via pgoutput
    ├── Filters by subscriber config (table, schema, column values)
    └── Delivers to WebSocket subscribers
        ↓
    @podgres/realtime SDK (client-side)
        ├── Manages connection
        ├── Parses change events
        ├── Handles reconnection + replay
        └── Exposes developer-friendly API
```

### 6.5 Comparison with Supabase Realtime

| Layer | Supabase | Podgres |
|-------|----------|---------|
| **CDC source** | WAL logical replication (Elixir cluster) | WAL logical replication (Go binary in sandbox) |
| **Infrastructure** | Separate Elixir cluster (network hop) | Same container as DB (zero hop) |
| **Latency** | 200-400ms | <50ms |
| **Filtering** | RLS per subscriber (DB cost per event) | Filter in WAL reader (zero DB cost) |
| **Delivery** | Fire-and-forget | Queue-backed (replay on reconnect) |
| **Change processing** | Pass-through only | Configurable pipeline (AI, webhooks, validation) |
| **SDK** | `@supabase/supabase-js` | `@podgres/realtime` (planned) |
| **Developer API** | `.on('postgres_changes', { ... })` | `.on('INSERT', { table: 'posts' }, ...)` (planned) |

#### Supabase Weaknesses

- **Single-threaded WAL processing** — ordered but latency climbs under load (200-400ms at moderate write rates, 500ms+ at high)
- **RLS tax** — 100 subscribers × 1 INSERT = 100 authorization reads against DB per event
- **No delivery guarantees** — fire-and-forget, missed events on reconnect require full re-fetch
- **DELETE events can't be filtered** — need soft deletes as workaround
- **Separate Elixir cluster** — network hop between DB and realtime engine

### 6.6 Change Processing Pipeline

Beyond raw CDC, Podgres can process changes before delivery:

```
Row INSERT/UPDATE/DELETE
    ↓
PostgreSQL WAL (automatic capture)
    ↓
Go binary (decode + filter)
    ↓
Processing pipeline (configurable per table)
    ├── Enrich with AI (embeddings, tags, summaries)
    ├── Validate data (reject/flag invalid entries)
    ├── Compute derived fields (totals, aggregates)
    ├── Sync denormalized tables
    ├── Route notifications (different channels per change type)
    ├── Transform data (normalize addresses, extract metadata)
    ├── Conditional workflows (order > $1000 → approval flow)
    ├── Webhook fan-out (send to external services)
    └── Audit logging (full change history)
    ↓
Deliver to subscribers
```

#### Config Example

```yaml
features:
  change_processing:
    - table: "orders"
      on: ["INSERT", "UPDATE"]
      pipeline:
        - action: "compute_delta"
          source_column: "quantity"
          target_table: "inventory"
          target_column: "stock"
          operation: "subtract"
        
        - action: "webhook"
          url: "https://api.shipping.com/orders"
          condition: "NEW.status = 'shipped'"
        
        - action: "ai_tag"
          model: "@cf/meta/llama-3-8b-instruct"
          source_column: "notes"
          target_column: "tags"

    - table: "posts"
      on: ["INSERT"]
      pipeline:
        - action: "vectorize"
          model: "@cf/baai/bge-large-en-v1.5"
          source_column: "content"
          target_column: "embedding"
        
        - action: "webhook"
          url: "https://hooks.slack.com/services/..."
          condition: "NEW.published = true"
```

### 6.7 `@podgres/realtime` SDK (Planned)

Developer API matching Supabase's ergonomics:

```typescript
import { createClient } from '@podgres/realtime'

const podgres = createClient({ 
  url: 'wss://podgres.lawalqozim.workers.dev/...',
  apiKey: 'pod_v1_...'
})

// Subscribe to all INSERTs on posts table
podgres
  .channel('posts')
  .on('INSERT', { table: 'posts' }, (payload) => {
    console.log('New post:', payload.new)
  })
  .subscribe()

// Subscribe to status changes with filtering
podgres
  .channel('orders')
  .on('UPDATE', { table: 'orders', filter: "status = 'shipped'" }, (payload) => {
    console.log('Order shipped:', payload.new)
  })
  .subscribe()

// Subscribe to all changes across multiple tables
podgres
  .channel('feed')
  .on('*', { schema: 'public' }, (payload) => {
    console.log('Change:', payload.op, payload.table, payload.new)
  })
  .subscribe()
```

### 6.8 Pipeline SDK (Planned)

For complex logic beyond what `podgres.yaml` config covers, a programmatic SDK:

```typescript
import { definePipeline } from '@podgres/pipeline'

export default definePipeline({
  table: 'orders',
  on: ['INSERT', 'UPDATE'],
  steps: [
    {
      name: 'validate',
      handler: (change) => {
        if (change.new.total > 10000) return { reject: 'Order too large' }
        if (!change.new.user_id) return { reject: 'Missing user_id' }
        return { proceed: true }
      }
    },
    {
      name: 'compute_inventory_delta',
      type: 'derived_field',
      source: 'quantity',
      target_table: 'inventory',
      target_column: 'stock',
      operation: 'subtract'
    },
    {
      name: 'ai_tag',
      type: 'ai_enrichment',
      model: '@cf/meta/llama-3-8b-instruct',
      source: 'notes',
      target: 'tags',
      prompt: 'Generate 3 comma-separated category tags for this order.'
    },
    {
      name: 'vectorize',
      type: 'ai_enrichment',
      model: '@cf/baai/bge-large-en-v1.5',
      source: 'description',
      target: 'embedding'
    },
    {
      name: 'notify_shipping',
      type: 'webhook',
      url: 'https://api.shipping.com/orders',
      condition: (change) => change.new.status === 'shipped',
      headers: { 'Authorization': 'Bearer ${env.SHIPPING_API_KEY}' }
    },
    {
      name: 'audit_log',
      type: 'audit',
      table: 'audit_log',
      capture: ['old', 'new']
    }
  ]
})
```

#### Config vs SDK

| | `podgres.yaml` | Pipeline SDK |
|---|---------------|-------------|
| **Audience** | Non-technical users, simple cases | Developers, complex logic |
| **Setup** | Visual dashboard or YAML file | Code in your project |
| **Custom logic** | Limited to built-in actions | Unlimited (any JS/TS code) |
| **Version control** | YAML file in repo | Code in repo |
| **Deploy** | Save to dashboard | `podgres pipeline deploy` |
| **Use case** | "Tag posts with AI on insert" | "Validate, enrich, route, audit with custom conditions" |

### 6.9 Pipeline Dashboard (Planned)

Visual drag-and-drop builder for non-technical users:

```
┌──────────────────────────────────────────────────────────────┐
│  Pipeline Builder                                  [Save] [Deploy] │
├──────────┬───────────────────────────────────────────────────┤
│ TRIGGERS  │                                                   │
│           │  orders                                            │
│ □ INSERT  │  ┌────────────┐                                    │
│ □ UPDATE  │  │ on: INSERT  │                                    │
│ □ DELETE  │  │ table: orders│                                   │
│           │  └──────┬─────┘                                    │
│           │         │                                          │
│ ACTIONS   │  ┌──────▼─────┐  ┌──────────┐  ┌──────────┐      │
│           │  │  Validate   │→ │  AI Tag   │→ │ Webhook  │      │
│ ○ Validate│  └────────────┘  └──────────┘  └──────────┘      │
│ ○ AI Tag  │  source: notes  model: llama-3  url: slack        │
│ ○ Webhook │                                                   │
│ ○ Vectorize│  ┌──────────┐                                    │
│ ○ Custom  │  │ Audit Log │  [Test] [View YAML]               │
│           │  └──────────┘                                     │
└──────────┴───────────────────────────────────────────────────┘
```

#### Dashboard Features

| Feature | Description |
|---------|-------------|
| **Table selector** | Pick from database schema (auto-discovered) |
| **Trigger picker** | Checkboxes for INSERT, UPDATE, DELETE |
| **Action library** | Drag actions from sidebar (Validate, AI Tag, Webhook, Vectorize, Custom) |
| **Visual flow** | Connect actions in sequence with visual edges |
| **Config panel** | Click an action to configure (model, source column, target column, etc.) |
| **Test mode** | Run with sample data before deploying |
| **YAML export** | View/download generated `podgres.yaml` |
| **Version history** | Roll back to previous pipeline versions |
| **Multi-pipeline** | Multiple pipelines per table, different triggers |

#### How It Works

```
User designs pipeline in dashboard
    ↓
Dashboard generates podgres.yaml
    ↓
YAML saved to user's account (D1)
    ↓
Go binary in sandbox reads YAML
    ↓
Pipeline executes on every matching change
    ↓
Dashboard shows live execution logs + metrics
```

### 6.10 Updated Production Phases

#### Phase 8 — WAL CDC + Realtime SDK

| # | What | Effort | Status |
|---|------|--------|--------|
| 40 | `wal_level = logical` + replication slot setup in sandbox | 2 days | 🔜 Future |
| 41 | Go binary: WAL reader with pgoutput decoder | 3-4 days | 🔜 Future |
| 42 | Replication slot management (create, monitor, cleanup) | 2 days | 🔜 Future |
| 43 | Subscriber filtering (table, schema, column values) | 2 days | 🔜 Future |
| 44 | Queue-backed delivery (replay on reconnect) | 2-3 days | 🔜 Future |
| 45 | `@podgres/realtime` SDK (client library) | 3-4 days | 🔜 Future |
| 46 | End-to-end testing: INSERT → WAL → SDK callback | 2 days | 🔜 Future |

#### Phase 9 — Change Processing Pipeline

| # | What | Effort | Status |
|---|------|--------|--------|
| 47 | `podgres.yaml` config parser | 1 day | 🔜 Future |
| 48 | Processing pipeline framework (Go binary) | 3-4 days | 🔜 Future |
| 49 | Workers AI integration (tagging + vectorize) | 2 days | 🔜 Future |
| 50 | Webhook fan-out action | 1-2 days | 🔜 Future |
| 51 | Conditional workflow action | 2 days | 🔜 Future |
| 52 | Audit logging action | 1 day | 🔜 Future |
| 53 | `@podgres/pipeline` SDK (programmatic pipelines) | 2-3 days | 🔜 Future |

#### Phase 10 — Pipeline Dashboard

| # | What | Effort | Status |
|---|------|--------|--------|
| 54 | Dashboard scaffold (React + React Flow) | 2-3 days | 🔜 Future |
| 55 | Table schema auto-discovery | 1-2 days | 🔜 Future |
| 56 | Action library (Validate, AI Tag, Webhook, Vectorize, Custom) | 3-4 days | 🔜 Future |
| 57 | Visual flow editor (drag-and-drop) | 3-4 days | 🔜 Future |
| 58 | YAML generator + validator | 1-2 days | 🔜 Future |
| 59 | Test mode (run with sample data) | 2 days | 🔜 Future |
| 60 | Live execution logs + metrics | 2 days | 🔜 Future |
| 61 | Version history + rollback | 1-2 days | 🔜 Future |

---

## 7. Dual-Market Positioning

| Target Audience | Core Value Proposition | Leveraged Tech |
|----------------|----------------------|----------------|
| **CTOs & Core Infra Devs** | **The High-Performance Postgres Engine.** Slashes cloud invoices to zero when idle. Eliminates PgBouncer complexity. | Cloudflare DO, Go pgx Pooler, pgBackRest |
| **AI Product Teams** | **The Data Operating System for AI Agents.** Safe local sandboxes. Automated vector embeddings. Self-structuring data layer. | Workers AI, Cloudflare Queues, PGlite WASM, pg-gateway |
