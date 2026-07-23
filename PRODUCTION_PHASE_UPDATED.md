# Podgres — Production Phase (Updated)

**Status**: Beta → GA
**Date**: 2026-07-23
**Author**: Miiglu LTD

---

## Overview

This spec extends `PHASE2_PRODUCTION.md` with three additions:

1. **Prisma Demo → Production Grade** — LISTEN/NOTIFY demo validating real-time features
2. **React Demo Frontend** — Browser-based UI connecting to the demo API
3. **podgres-extended.md Features** — Branch-to-Browser + Semantic Replication Hooks feasibility and phase assignment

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

### 3.1 Feature 1: Branch-to-Browser

**Concept:** `podgres dev --branch feature-alpha` streams a pgBackRest PITR snapshot to local PGlite WASM, exposing `postgresql://localhost:5432`.

#### Feasibility Assessment

| Component | Difficulty | Status | Effort |
|-----------|-----------|--------|--------|
| pgBackRest PITR to tar | Low | pgBackRest supports `--type=time` + `--target` | Already works |
| Tar streaming over WebSocket | Medium | Binary frame protocol over existing WS | ~2-3 days |
| PGlite WASM runtime | Low | npm package (`@electric-sql/pglite`) | 0 days |
| pg-gateway (TCP→WASM bridge) | Low | npm package (`@electric-sql/pg-gateway`) | 0 days |
| CLI command (`podgres dev`) | Low | New command in existing CLI | ~1 day |
| PII masking (column redaction) | Medium | pgBackRest restore options or post-restore SQL | ~1-2 days |
| **Total** | | | **~5-7 days** |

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

### Phase 3 — Production Grade Demo (NEXT)

| # | What | Effort | Status |
|---|------|--------|--------|
| 15 | Prisma demo: LISTEN/NOTIFY routes (subscribe, stream, publish) | 2 days | 🔜 Next |
| 16 | Prisma demo: Event-driven routes (post_created, order_status, comments) | 1 day | 🔜 Next |
| 17 | Prisma demo: Missing CRUD routes (orders, products, comments, search) | 2 days | 🔜 Next |
| 18 | React demo: Vite + React 19 + Tailwind + React Query scaffold | 1 day | 🔜 Next |
| 19 | React demo: Dashboard page (post list, order list, product list) | 1 day | 🔜 Next |
| 20 | React demo: Create post form + live feed (SSE) | 1 day | 🔜 Next |
| 21 | React demo: Order management + status transitions | 1 day | 🔜 Next |
| 22 | React demo: Semantic search via pgvector | 1 day | 🔜 Next |
| 23 | End-to-end testing: Create → NOTIFY → SSE → React re-render | 1 day | 🔜 Next |

### Phase 4 — Semantic Replication Hooks

| # | What | Effort | Status |
|---|------|--------|--------|
| 24 | NOTIFY → Cloudflare Queue bridge (Go binary in container) | 3-4 days | 🔜 Future |
| 25 | Cloudflare Queue consumer Worker | 1 day | 🔜 Future |
| 26 | Workers AI integration (Llama 3 tagging + BGE embedding) | 1 day | 🔜 Future |
| 27 | `podgres.yaml` config parser | 1 day | 🔜 Future |
| 28 | pgvector UPDATE pipeline | 1 day | 🔜 Future |

### Phase 5 — Branch-to-Browser

| # | What | Effort | Status |
|---|------|--------|--------|
| 29 | pgBackRest PITR streaming protocol | 2-3 days | 🔜 Future |
| 30 | CLI `podgres dev --branch` command | 1 day | 🔜 Future |
| 31 | PGlite WASM + pg-gateway integration | 1 day | 🔜 Future |
| 32 | PII masking (column redaction) | 1-2 days | 🔜 Future |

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
| **Semantic Replication Hooks** | AI processing on row changes without ETL | None — requires Kafka/Debezium manually |
| **Scale-to-Zero with Edge Buffer** | DO stays alive, buffers queries while container sleeps | Neon/Supabase drop connections on cold start |
| **LISTEN/NOTIFY over WebSocket** | Real-time pub/sub works in serverless | Most serverless Postgres break this |
| **pgBackRest delta restore** | 9.3s cold start (56% faster than WAL-G) | Neon: ~10s, Supabase: ~15-30s |
| **One connection string for everything** | ORMs, drizzle-kit, Prisma all work via `pg` overrides | Neon has driver adapters, Supabase has direct TCP |

---

## 6. Dual-Market Positioning

| Target Audience | Core Value Proposition | Leveraged Tech |
|----------------|----------------------|----------------|
| **CTOs & Core Infra Devs** | **The High-Performance Postgres Engine.** Slashes cloud invoices to zero when idle. Eliminates PgBouncer complexity. | Cloudflare DO, Go pgx Pooler, pgBackRest |
| **AI Product Teams** | **The Data Operating System for AI Agents.** Safe local sandboxes. Automated vector embeddings. Self-structuring data layer. | Workers AI, Cloudflare Queues, PGlite WASM, pg-gateway |
