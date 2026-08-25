# Podgres — Engineering Case Study & Broadcast Package

**Version**: 1.0 · **Date**: 2026-08-24 · **Author**: Miiglu LTD
**Purpose**: The single canonical document for everything Podgres — architecture, status, moat,
roadmap, and ready-to-adapt material for blog posts, conference talks, podcasts, discussions,
and internal learning. All other specs (`SPEC.md`, `REPLICA_SPEC.md`, `PGBACKREST_SPEC.md`, …)
are detail references linked from here.

---

## Table of Contents

1. [The Pitch](#1-the-pitch)
2. [Where We Are — Status as of 2026-08-24](#2-where-we-are--status-as-of-2026-08-24)
3. [Architecture](#3-architecture)
   - 3.1 System diagram
   - 3.2 Query flow (HTTP + WebSocket)
   - 3.3 Cold start & restore flow
   - 3.4 Read replica replication flow
   - 3.5 Backup & PITR flow
   - 3.6 Control-plane ERD
4. [The Monorepo — Every Package Explained](#4-the-monorepo--every-package-explained)
5. [The Moat — What No Other Platform Has](#5-the-moat--what-no-other-platform-has)
6. [Roadmap — Done, Current, Next](#6-roadmap--done-current-next)
7. [Engineering War Stories (Talk Material)](#7-engineering-war-stories-talk-material)
8. [Broadcast Kit — Blog, Podcast, Conference Formats](#8-broadcast-kit--blog-podcast-conference-formats)
9. [Learning Path — What This Project Teaches](#9-learning-path--what-this-project-teaches)
10. [References & Research Links](#10-references--research-links)

---

## 1. The Pitch

> **Podgres is real PostgreSQL 16 running inside a Cloudflare Durable Object container —
> with wire protocol over WebSockets, WAL-based CDC without Kafka, branches that stream
> to your browser as WASM, and a free tier that actually scales to zero.**

One sentence for each audience:

| Audience | One-liner |
|---|---|
| Developer | "Your Postgres is 1ms from your Worker instead of 150ms from us-east-1." |
| Architect | "A full stateful database lifecycle — provisioning, backup, PITR, replication, billing — on serverless primitives." |
| Investor | "Serverless Postgres on Cloudflare's edge with a genuine scale-to-zero free tier; infrastructure cost tracks usage to zero." |
| Podcast host | "We put Postgres inside a Durable Object. Here's everything that went wrong first." |

---

## 2. Where We Are — Status as of 2026-08-24

### Shipped & verified

| Capability | State | Notes |
|---|---|---|
| PostgreSQL 16 in Container DOs | ✅ Prod | NVMe-local data, PgBouncer transaction pooling for HTTP |
| HTTP query API | ✅ Prod | Parameterized SQL, multi-statement, transactions via `sql-bridge` (Go/pgx) |
| WebSocket wire protocol | ✅ Prod | `@podgres/pg` drop-in for `pg`; drizzle-kit push/migrate/push work |
| LISTEN/NOTIFY | ✅ Prod | WS bypasses PgBouncer → direct :5433 session connections |
| Scale-to-zero + auto-restore | ✅ Prod | Idle eviction; cold start via delta restore (~1–3 s) |
| Backups | ✅ Prod | `pg_dump` → BRANCHES R2; list/download straight from R2 (no DO wake) |
| PITR | ✅ Prod | pgBackRest continuous WAL archive → R2; restore to any second |
| Read replicas | ✅ **Beta** | WAL logical replication via Queues; same-URL read routing; auto-rebuild; tier-gated |
| CDC pipeline | ✅ Prod | WAL capture in-container → CF Queues (<50 ms class latency) |
| **CPP — Change Processing Pipeline** | 🟡 Backbone ready | Transport layer live (per-replica queues); processing engine (`podgres.yaml`, 9 action classes, `@podgres/pipeline` SDK) spec'd ~1 wk — see §3.7 |
| **@podgres/realtime SDK** | 🔜 Planned (~3–4 d) | Supabase-style `.channel().on()` subscriptions over the same WAL backbone; queue-backed replay on reconnect — see §3.7 |
| Billing | ✅ Prod | Per-second compute hours, storage metering, balances, disk guard 80/95 % |
| Dashboard | ✅ Prod | 8 tabs: Overview, Tables (CRUD grid), Query editor, Backups+PITR, Replicas (beta), API Keys, Settings, Connect |
| Auth model | ✅ Prod | Database-scoped API keys (`pod_v1_*`), SHA-256 hashed, revocable |

### Hardened this cycle (Aug 2026)

- **Status race fix**: `/status` trusts D1 `active` even before first heartbeat — kills false "stopped" right after provisioning.
- **Start/stop lifecycle end-to-end**: `POST /start` worker route → user-worker service → dashboard Start button with confirmation modals everywhere.
- **Backup UX rewrite**: downloads stream from R2 directly; zero Durable Object wakes for list/download (cost + latency win).
- **Query-stats hygiene**: all infra SQL (WAL agent, schema snapshots, health probes) filtered out of customer stats via `INTERNAL_QUERY_PATTERNS`.
- **Storage truth split**: logical size (`pg_database_size`) shown to users; physical `df` used for enforcement — no more "my 900 MB DB says it uses 3 GB".
- **Kumo Dialog migration**: entire dashboard normalized to Kumo's `DialogRoot/DialogTitle/…` component family; every destructive action now has a confirmation modal.
- **Funding gate**: paid tiers seed at $0 with a funding-warning modal (Fund Now / Create Anyway) — matches Railway-style expectations.
- **Replicas beta UI**: beta badge on the tab, beta banner (free during beta, manual failover), live Connect dialog with connection string + LSN lag + heartbeat, rebuild action, 5 s polling while provisioning, free-tier upgrade panel.

### Known gaps (tracked)

- Replica promote/failover is manual-only during beta.
- DDL history: design settled (event triggers + snapshot-diff fallback) — build pending.
- `api.podgres.dev` DNS + Spectrum/TCP story still routed through staging endpoints.
- Paddle billing integration pending (balances exist; checkout does not).

---

## 3. Architecture

### 3.1 System Diagram

```mermaid
flowchart TB
    subgraph Client["Client Land"]
        APP["User App<br/>(Node, Edge, Browser)"]
        ORM["drizzle-kit / Prisma / psql"]
        CLI["@podgres/cli"]
        DASH["Dashboard<br/>(podgres-dashboard)"]
    end

    subgraph CF["Cloudflare Edge"]
        subgraph Control["Control Plane"]
            UW["podgres-user<br/>(user accounts, auth, dashboard API)"]
            WK["Podgres Worker<br/>(routes, billing, replicas, backups)"]
            D1[("D1<br/>metadata, balances,<br/>replica registry")]
            AE[("Analytics Engine<br/>query stats")]
        end

        subgraph Data["Data Plane (per-database)"]
            RDO["PodgresDO<br/>(provision/lifecycle router)"]
            CDO["PodgresSandbox<br/>(Container DO)"]
            subgraph Container["Container"]
                PG[("PostgreSQL 16<br/>:5433")]
                PB["PgBouncer :5432"]
                SB["sql-bridge (Go)<br/>HTTP + WS modes"]
                WA["wal-agent"]
                BR["pgBackRest"]
            end
        end

        R2A[("R2 ARCHIVE<br/>WAL + PITR +<br/>stats + schema")]
        R2B[("R2 BRANCHES<br/>branch tarballs +<br/>dashboard backups")]
        Q["Queues<br/>(CDC + WAL shipping)"]
        AI["Workers AI"]
    end

    APP -->|"HTTP POST /query"| WK
    APP -->|"WS wire protocol"| WK
    ORM -->|"WS (drizzle-kit)"| WK
    CLI -->|"branch push/pull"| WK
    DASH --> UW --> WK

    WK --> D1
    WK --> AE
    WK --> RDO --> CDO
    CDO === Container

    SB --> PB --> PG
    SB -->|"LISTEN/NOTIFY direct"| PG
    WA -->|"WAL ship"| Q
    Q --> R2A
    BR <--> R2A
    CDO -->|"pg_dump backups"| R2B
    Q -->|"row changes"| AI
```

**Key decision**: one Container DO per database = hard isolation + a real local NVMe disk +
the entire Linux userspace (we compile pgBackRest, run PgBouncer, ship a Go binary) inside
Cloudflare's runtime model.

### 3.2 Query Flow — Two Transports, One Truth

```mermaid
sequenceDiagram
    participant C as Client
    participant W as Podgres Worker
    participant DO as PodgresSandbox DO
    participant SB as sql-bridge (Go)
    participant PG as PostgreSQL 16

    rect rgb(240, 240, 255)
    note over C,PG: HTTP path — pooled, serverless-friendly
    C->>W: POST /v1/databases/:id/query {sql, params}
    W->>W: validate pod_v1 key (sha256) + billing guard
    W->>DO: fetch stub, forward request
    DO->>SB: write query JSON file
    SB->>PG: exec via PgBouncer :5432 (transaction pool)
    PG-->>SB: rows (pgx typed)
    SB-->>DO: JSON result file
    DO-->>C: typed JSON response
    end

    rect rgb(255, 250, 240)
    note over C,PG: WebSocket path — full wire protocol
    C->>W: wss:// upgrade (/ws)
    W->>DO: tunnel WS frames
    DO->>SB: relay to --ws mode :5434
    SB->>PG: raw wire protocol DIRECT (bypasses PgBouncer)
    Note over SB,PG: sessions, transactions,<br/>prepared statements, LISTEN/NOTIFY
    PG-->>C: streaming protocol frames
    end
```

Why two paths: HTTP gives any language a zero-driver REST DB and survives serverless churn;
WebSocket keeps *real* Postgres semantics (session state, pub/sub) that HTTP shims always break.

### 3.3 Cold Start & Restore Flow (scale-to-zero)

```mermaid
sequenceDiagram
    participant U as User query
    participant DO as PodgresSandbox
    participant R2 as R2 ARCHIVE
    participant PG as PostgreSQL

    U->>DO: request arrives (container evicted)
    DO->>DO: ensurePostgres() — container boots
    DO->>PG: start postgres, pg_is_in_recovery()?
    alt fresh volume present
        PG-->>DO: not in recovery → serve immediately
    else empty volume
        DO->>R2: pgbackrest restore --delta (latest backup)
        R2-->>DO: changed files only, parallel download
        DO->>PG: replay archived WAL up to last record
        PG-->>DO: consistent → open
        DO->>DO: re-arm wal-agent, verify schema (retry on 42P01/42703)
    end
    DO-->>U: response (total added latency ~1–3 s)
```

Cold-start engineering details worth their own talk: combined recovery poll loop
(200 ms interval, worst case ~20 s → typical ~1–3 s), stale-schema retry on specific
SQLSTATEs, and preserving the pgBackRest repo across restarts so delta restores stay cheap.

### 3.4 Read Replica Replication Flow (beta)

```mermaid
sequenceDiagram
    participant P as Primary container
    participant WA as wal-agent (primary)
    participant Q as Cloudflare Queue
    participant R as Replica container
    participant S as SELECT client

    Note over P: every commit appends WAL
    WA->>Q: logical changes (batched, per-table)
    Q->>R: deliver (at-least-once, ordered)
    R->>R: apply + track appliedLSN/receivedLSN
    S->>R: ?mode=ro or auto-routed SELECT
    Note over R: broken? → triggerReplicaRebuild()<br/>re-seed from latest backup → resume stream
```

- Same connection URL: worker classifies reads/writes; explicit `?mode=ro|wo` override.
- Lag visible in dashboard Connect dialog (applied vs received LSN + heartbeat).
- Auto-rebuild fires from read path AND cron sweep; atomic claim prevents double-rebuild.
- Tier limits enforced in control plane (Free 0 / Starter–Pro 1 / Business 2 / Enterprise 4).

### 3.5 Backup & PITR Flow

```mermaid
flowchart LR
    subgraph Nightly["Dashboard backup (on demand)"]
        A[POST /backup] --> B[DO: pg_dump -Fc]
        B -->|tarball| R2B[("R2 BRANCHES<br/>backups/{clientId}/backup-{ts}.tar")]
        R2B --> L["List/Download<br/>(direct R2 read — DO stays asleep)"]
    end
    subgraph Continuous["Continuous (always on)"]
        PG[(PostgreSQL)] -->|archive_command| BR[pgBackRest]
        BR -->|WAL segments| R2A[("R2 ARCHIVE<br/>clients/{id}/backup/")]
        R2A --> PITR["PITR restore<br/>to any second"]
    end
```

Two complementary systems: pg_dump for human-facing, portable, one-click backups;
pgBackRest for machine-time recovery (delta restore, parallelism, zstd, retention policies).
Dashboard backup list/download never wakes the DO — an intentional cost/latency optimization.

### 3.6 Control-Plane ERD (D1)

```mermaid
erDiagram
    USERS ||--o{ DATABASES : owns
    DATABASES ||--o{ REPLICAS : has
    DATABASES ||--o{ USAGE_HOURLY : meters
    DATABASES ||--o{ COMPUTE_HOURS : meters
    USERS ||--|| BALANCES : has
    REPLICAS ||--o| REPLICA_STATE : tracks

    USERS {
        string id PK
        string email
    }
    DATABASES {
        string clientId PK
        string userId FK
        string name
        string region
        string tier "free / starter / pro / business / enterprise"
        string status "provisioning / active / failed / stopped / deleted"
        float storageBytes
        int diskMB "enforcement limit"
        datetime createdAt
    }
    BALANCES {
        string userId PK
        int balance_cents
        datetime updatedAt
    }
    USAGE_HOURLY {
        string clientId FK
        int hourBucket
        int queries
        float computeHours
        float storageMB
        int errors
    }
    COMPUTE_HOURS {
        string clientId FK
        string sessionId
        datetime startedAt
        datetime stoppedAt
        float hours "<60s sessions not charged"
    }
    REPLICAS {
        string replicaId PK
        string clientId FK
        string region
        string tier
        string status "provisioning / active / broken / rebuilding / deleted"
        string mode
        datetime createdAt
    }
    REPLICA_STATE {
        string replicaId PK
        string primaryClientId
        string appliedLsn
        string receivedLsn
        datetime lastHeartbeat
    }
```

Billing semantics live here too: queries blocked when balance ≤ $0 on paid tiers;
free tier consumes 50 free compute-hours/month; disk guard pauses writes at 80 %
and blocks all queries at 95 % of the tier's `diskMB`.

### 3.7 The Change Stream — Realtime SDK + CPP

Everything below rides on one backbone that's **already in production** for replicas:
wal-agent captures WAL in-container (Go binary, logical replication slot, pgoutput decoding),
per-replica/per-subscriber Queues deliver ordered events with push consumers + DLQ,
and DDL fans out through the same path. Two products sit on top:

#### Layer 1 — `@podgres/realtime` SDK (client-side change streams)

Subscribe to database changes like Supabase, but sourced from WAL inside the same container:

```typescript
import { createClient } from '@podgres/realtime'

const podgres = createClient({ url: 'wss://…', apiKey: 'pod_v1_…' })

podgres
  .channel('orders')
  .on('UPDATE', { table: 'orders', filter: "status = 'shipped'" }, (payload) => {
    console.log('Order shipped:', payload.new)
  })
  .subscribe()
```

Why it beats pass-through realtime (the Supabase comparison):

| Layer | Supabase Realtime | Podgres Realtime |
|---|---|---|
| CDC source | Elixir cluster (network hop) | Go binary **in the DB's own container** (zero hop) |
| Latency | 200–400 ms typical, 500 ms+ at load | <50 ms class |
| Filtering | RLS re-checked per subscriber per event (DB tax × N subscribers) | Filtered in the WAL reader (zero DB cost) |
| Delivery | Fire-and-forget; missed events on reconnect | Queue-backed replay on reconnect |
| DELETE filtering | ❌ (soft-delete workaround) | ✅ filtered in reader |

Status: **planned (~3–4 days)** — connection management, event parsing, reconnect+replay,
developer API.

#### Layer 2 — CPP: Change Processing Pipeline (process before/alongside delivery)

CPP is *not just* AI hooks — it's a general change-processing engine. Every row change can run
through a configurable per-table pipeline of nine action classes:

```mermaid
flowchart LR
    W[(Row INSERT / UPDATE / DELETE)] --> WAL[(WAL capture<br/>same container)]
    WAL --> P["Processing Pipeline<br/>(configurable per table)"]
    P --> A1["Enrich · AI tags,<br/>embeddings, summaries"]
    P --> A2["Validate ·<br/>reject / flag"]
    P --> A3["Compute · deltas,<br/>aggregates"]
    P --> A4["Sync · denormalized<br/>tables"]
    P --> A5["Notify · route by<br/>change type"]
    P --> A6["Transform · normalize,<br/>extract"]
    P --> A7["Workflow · conditional<br/>(total > $1000 → approval)"]
    P --> A8["Webhook fan-out"]
    P --> A9["Audit log"]
    P --> S[("Deliver to<br/>realtime subscribers")]
```

Declared in `podgres.yaml` (dashboard-managed) for standard flows:

```yaml
features:
  change_processing:
    - table: orders
      on: ["INSERT", "UPDATE"]
      pipeline:
        - action: compute_delta          # keep inventory in sync
          source_column: quantity
          target_table: inventory
          target_column: stock
          operation: subtract
        - action: webhook                # conditional fan-out
          url: "https://api.shipping.com/orders"
          condition: "NEW.status = 'shipped'"
        - action: ai_tag                 # enrichment when it earns its place
          model: "@cf/meta/llama-3-8b-instruct"
          source_column: notes
          target_column: tags
```

…and programmatic via `@podgres/pipeline` SDK when logic outgrows YAML:

```typescript
import { definePipeline } from '@podgres/pipeline'

export default definePipeline({
  table: 'orders',
  on: ['INSERT', 'UPDATE'],
  steps: [
    { name: 'validate',
      handler: (change) =>
        change.new.total > 10000 ? { reject: 'Order too large' } : { proceed: true } },
    // …custom steps in real code
  ],
})
```

**Three authoring surfaces — one pipeline definition.** CPP is deliberately not just for
developers. The same pipeline can be built three ways:

| Surface | Who it's for | How |
|---|---|---|
| **Visual canvas (no-code)** | Non-technical users: founders, ops, PMs, analysts | Drag-and-drop flow editor in the dashboard — pick a table, drop action cards (Validate, AI Tag, Webhook, Vectorize…), connect them, hit **Test** to run against sample data, then deploy. Schema auto-discovery means no SQL ever. Under the hood the canvas *generates* `podgres.yaml`; every deploy is versioned with one-click rollback |
| **`podgres.yaml`** | Developers who live in git | Declarative config, reviewable in PRs — and it's the exact artifact the canvas produces, so both worlds stay in sync |
| **`@podgres/pipeline` SDK** | Engineers with custom logic | Full TypeScript `definePipeline` when a step needs real code |

Think "Zapier that lives inside your database" — but event-driven from WAL, sub-50 ms,
and with the database's own transactional guarantees behind every action.

**Status**: transport live; engine spec'd (~1 week): yaml parser, pipeline framework,
nine actions, `@podgres/pipeline` SDK, visual editor (React Flow scaffold, schema
auto-discovery, action library, test mode with sample data, live execution logs +
metrics, version history + rollback).

**Competitive frame**: Supabase Realtime is pass-through only — processing means hand-writing
Edge Functions; Neon needs Kafka+Debezium+Lambda; PlanetScale has no triggers. And nobody —
not Zapier-connected anything — offers non-technical users a no-code pipeline editor that is
*native to the database* with WAL-level events. Podgres ships both the stream *and* the
processor, editable by the whole team, not just whoever holds the API keys.

---

## 4. The Monorepo — Every Package Explained

| Path | Artifact | Language | Role |
|---|---|---|---|
| `podgres/` | **Main Worker** | TypeScript | Routing, billing engine, API keys, backup orchestration, replica control, admin APIs. Deploys to `*.workers.dev` |
| `podgres/src/do/PodgresDO.ts` | Router DO | TS | Provision/lifecycle/status for databases; seeds config into sandboxes |
| `podgres/src/do/PodgresSandbox.ts` | Sandbox DO (~3k lines) | TS | The heart: container supervision, query proxying, WAL agent mgmt, disk guards, api-keys store, schema snapshots, stats emission |
| `podgres/sql-bridge/` | **sql-bridge binary** | **Go (pgx)** | HTTP↔SQL bridge inside the container: file mode (HTTP queries) + `--ws` mode (raw wire tunnel). Type-safe JSON, transactions, LISTEN/NOTIFY passthrough |
| `podgres/packages/pg/` | **@podgres/pg** | TS | Drop-in replacement for `pg` — swaps TCP socket for WebSocket transport; drizzle-kit compatible |
| `podgres/packages/client/` | @podgres/client | TS | Typed HTTP query client for apps that prefer REST |
| `podgres/packages/cli/` | **@podgres/cli** (`podgres`) v0.5.2 | TS | Migration tool over WebSocket (push/generate/migrate); branch-to-browser via **PGlite WASM**; extension auto-detect from dump; **merge-back** DDL generation |
| `podgres-user/` | User Worker | TS | Accounts, sessions, dashboard API gateway (OpenAPI/zod routes), proxies to main worker with per-DB keys |
| `podgres-dashboard/` | Dashboard SPA | React Router 8 + **Cloudflare Kumo** + ECharts | Overview metrics/timeseries, Tables CRUD grid w/ pagination+editing, SQL editor, Backups/PITR, Replicas beta, API Keys, Connect wizard |
| *(planned)* `packages/realtime/` | **@podgres/realtime** | TS | Client SDK for WAL-sourced change streams — `.channel('posts').on('INSERT', {table}, cb).subscribe()`; reconnect + queue-backed replay. See §3.7 Layer 1 |
| *(planned)* `packages/pipeline/` | **@podgres/pipeline** | TS | Programmatic CPP pipelines (`definePipeline`) for logic beyond `podgres.yaml` YAML. See §3.7 Layer 2 |
| `services/*` | Platform satellites | mixed | From the parent platform monorepo (aggregator, cleanup, metrics-poller…) — shared infra patterns |

**Data stores**: D1 (control plane), R2 ×2 (`ARCHIVE`: WAL/PITR/stats/schema snapshots;
`BRANCHES`: branch tarballs + dashboard backups), Analytics Engine (per-query telemetry),
Queues (CDC + WAL shipping), Containers (stateful PG).

---

## 5. The Moat — What No Other Platform Has

### 5.0 Two flagships

Every capability below matters, but **two features carry the brand** — they are what every
post, talk, and landing page leads with:

1. **BTB — Branch-to-Browser** (`podgres dev`): stream any cloud branch into a local
   PGlite WASM instance, extensions auto-loaded, edit locally, **merge-back** generated DDL
   safely to the cloud. No other provider has a local round-trip workflow.
2. **CPP — Change Processing Pipeline**: WAL-sourced change streams (<50 ms, same container)
   plus a per-table processing engine — validate, compute, sync, notify, transform,
   conditional workflows, webhooks, audit, AI enrichment — authored three ways: a
   **drag-and-drop canvas for non-technical users** ("Zapier inside your database"),
   `podgres.yaml` for devs, and `@podgres/pipeline` SDK for custom code. Everyone else
   is pass-through.

Everything else (wire protocol over WS, scale-to-zero economics, vanilla PG) is *supporting*
moat that makes the two flagships possible and defensible.

Consolidated from `UNIQUE_FEATURES.md` (2026-07-25), updated for current status:

| # | Capability | Podgres | Neon | Supabase | PlanetScale | Turso |
|---|---|---|---|---|---|---|
| 1 | **Real managed free tier + true scale-to-zero** (isolated container, 4 GB disk, 50 free hrs) | ✅ | ⚠️ 0.5 GB | ⚠️ shared | ❌ killed | ⚠️ SQLite |
| 2 | **Branch-to-Browser** — `podgres dev` streams any branch to local **PGlite WASM**, extensions auto-loaded from dump | ✅ unique | ❌ | ❌ | ❌ | ⚠️ libSQL only |
| 3 | **Merge-back** — local branch edits → generated DDL → safe apply to cloud (FK ordering, per-statement rollback) | ✅ unique | ❌ | ❌ | ❌ | ⚠️ manual diff |
| 4 | **Full wire protocol over WebSocket** — sessions, prepared statements, **LISTEN/NOTIFY** at the edge | ✅ | ⚠️ partial | ⚠️ TCP only | ❌ | ❌ (SQLite) |
| 5 | **Same-container CDC** — WAL → Queue in-process, <50 ms class, no Kafka/Elixir sidecar | ✅ | variable | 200–400 ms | ❌ | n/a |
| 6 | **Realtime SDK + CPP change processing** — Supabase-style subscriptions with queue-backed replay; per-table pipelines (validate/compute/sync/webhook/workflow/AI/audit) before delivery | 🟡 backbone live, SDK+engine ~2 wk | ⚠️ pass-through only | ⚠️ Elixir cluster, fire-and-forget | ❌ | ❌ |
| 7 | **Edge-native economics** — no egress within CF; DO colocation makes Worker→DB ≈ 1 ms | ✅ | ❌ AWS-hosted | ❌ AWS-hosted | ❌ | ⚠️ different stack |
| 8 | **100% vanilla PostgreSQL** — real extensions, real wire, no Vitess/no custom storage layer | ✅ | ⚠️ custom pageserver | ✅ | ⚠️ Vitess | ❌ SQLite |

**Positioning statement** (use verbatim):
*Other serverless Postgres providers give you a database. Podgres gives you Branch-to-Browser
— production branches running locally in your browser — and CPP, a change-processing engine
that turns every row change into actions before anyone else even sees it. Same Postgres,
same connection string, a free tier that scales honestly to zero.*

**Honest weaknesses** (credibility material for talks): replica promote/failover manual during
beta; no TCP/Spectrum path yet (WS+HTTP only); smaller ecosystem than Supabase's; single-cloud
(Cloudflare) by design — which is also the moat.

### 5.1 Competitive AI Landscape (researched 2026-08)

What "AI features" actually means across platforms today:

| Platform | Vector store | Embeddings | Managed RAG | Agent/AI tooling |
|---|---|---|---|---|
| **Supabase** | pgvector (HNSW/IVFFlat), hybrid semantic+keyword | Open models (`gte-small`) in Edge Functions; BYO OpenAI/HF/LangChain | Headless Vector Search toolkit; doc-chat templates | LangChain/LlamaIndex guides |
| **Neon (Lakebase)** | pgvector + **Lakebase Search** (`lakebase_vector`: IVF+RaBitQ, 1 B+ vectors, 50–100× faster builds than HNSW, scale-to-zero-safe object-storage indexes) + `lakebase_text` (BM25) | **Neon AI Gateway** (hosted open-weight models) | RAG starter kits, hybrid in one SQL query | **The aggressive one**: MCP server, Claude Code plugin, Cursor plugin, Copilot agents, Agent Skills, `app.build`, agents provision DBs via API with zero human login |
| **MongoDB Atlas** | Atlas Vector Search (dedicated-tier pricing) | **Voyage AI** (acquired 2025, first-party embedding models) | Atlas retrieval in driver SDKs | Framework integrations |
| **Xata** | Native `vector` type + KNN, keyword+vector hybrid | Built-in generation | Yes (search-first positioning) | LangChain |
| **Turso** | Vectors natively in libSQL (`F32_BLOB`) | BYO | — | Embedded replicas story |
| **PlanetScale** | ⚠️ MySQL/Vitess — no native vector story | ❌ | ❌ | ❌ |

**Four patterns everyone converged on:**

1. Vectors live in the OLTP database (Pinecone-style separation lost)
2. Hybrid search (vector + BM25 fused in SQL) is table stakes
3. Embeddings moved in-house — nobody wants your data sent to OpenAI
4. The new battleground is **agents**, not developers (MCP servers are the #1 discovery channel)

**How Podgres wins with BTB + CPP instead of copying:**

- Neon needed custom storage-tier extensions to make vector search survive scale-to-zero.
  Our answer is architectural: CPP's optional **Vectorize mirror** searches while the
  container sleeps — no DB query at all. Different mechanism, same pain, ours also powers
  realtime and processing.
- Supabase's AI toolkit is assemble-it-yourself Edge Functions. CPP makes enrichment a
  config line on infrastructure already running (WAL backbone).
- BTB is untouched by anyone's AI roadmap — it's a *workflow* moat, not an *inference* moat,
  and it's exactly what AI agents need: a safe local sandbox to test changes against real
  data shape before applying.

**Deliberately secondary** (track, don't chase — revisit after BTB/CPP ship):
MCP server wrapping our existing HTTP/WS APIs (~1 wk), first-party `/ai/embed` endpoint
(days), hybrid search recipe (pgvector + FTS helpers), dashboard SQL copilot via Workers AI.

---

## 6. Roadmap — Done, Current, Next

### ✅ Phases 1–6 (complete)

1. Core: PG16-in-DO, sql-bridge, HTTP+WS query paths, PgBouncer topology
2. Persistence: WAL archiving → R2, idle eviction, auto-restore, cold-start tuning
3. pgBackRest migration: parallel delta restore, zstd, PITR to any second
4. CDC: same-container WAL capture → Queues → Workers AI hooks
5. Branches: tarball branching, PGlite dev workflow, merge-back
6. Replicas: WAL logical replication via Queues, auto-rebuild, same-URL routing (**beta**)

### 🔨 Current cycle (in flight)

- Dashboard polish wave: dialog system normalization, confirmation modals everywhere,
  funding gate, replicas beta UX, API-key education UI *(this document §2)*
- **DDL history** (design locked): event trigger writes to hidden `podgres_meta.ddl_log`
  at provision time; lazy-heal on History-tab open; snapshot-diff fallback for pre-trigger
  databases; 500-row retention; excluded from stats via internal-query guards
- **@podgres/realtime SDK** (planned, ~3–4 days): WAL-sourced subscriptions with
  Supabase-style ergonomics — see §3.7 Layer 1
- **CPP engine** (~1 week): `podgres.yaml` parser, pipeline framework, nine action classes,
  `@podgres/pipeline` SDK — see §3.7 Layer 2
- **CPP visual canvas** (~1–2 weeks): drag-and-drop flow editor for non-technical users —
  schema auto-discovery, action library, sample-data test mode, live execution logs,
  version history + rollback; generates the same `podgres.yaml` devs hand-write
- Deploy + end-to-end verification sweep (provision → status → start/stop → backup →
  download → PITR → funding flow)

### 🗺️ Next

| Item | Why it matters | Sketch |
|---|---|---|
| **Replica promote/failover** | Exit beta; HA story | Promote = detach + reseed API keys + flip D1 routing; RTO target <60 s |
| **Paddle checkout** | Monetization closes the loop | Balances exist; add checkout webhooks → balance top-ups |
| **Log streaming** | Observability parity | Container logs → tail in dashboard (LOG_STREAMING specs exist) |
| **Integrations tab** | Growth surface | INTEGRATIONS_TAB_PLAN.md drafted |
| **Multi-region primaries** | Latency + compliance story | JURISDICTION_STORAGE.md groundwork |
| **TCP endpoint** (Spectrum or tunnel) | psql-native crowd | cloudflared path exists today; evaluate Spectrum economics |
| **Schema history UI** | Ships with DDL history | Timeline view fed by `ddl_log` + diffs |
| **Backup schedules + retention policies** | Enterprise checkbox | Cron-driven pg_dump with per-tier retention |
| **Secondary AI bets** (see §5.1) | Keep pace, don't chase | MCP server (~1 wk) · `/ai/embed` endpoint · hybrid search recipe · dashboard SQL copilot — all *after* BTB + CPP ship |

---

## 7. Engineering War Stories (Talk Material)

Ready-made narratives — each maps to a real fix in the codebase:

1. **"We put Postgres inside a Durable Object"** — why containers-in-serverless beats
   proxy-to-AWS for edge latency; what breaks (signals, disks, eviction) and how the sandbox
   supervisor handles them.
2. **"The wire protocol survives"** — tunneling raw PG wire over WebSockets so `psql`,
   drizzle-kit, and LISTEN/NOTIFY keep working where HTTP shims give up. PgBouncer bypass
   rationale included.
3. **"Cold starts are a distributed systems problem"** — eviction → delta restore → WAL replay
   → schema verification retry loops; the 90 s → 20 s → 1–3 s journey.
4. **"CDC without Kafka"** — capturing WAL in the same container as the database; ordering,
   at-least-once delivery, and why we deleted the sidecar.
5. **"Two kinds of gigabytes"** — logical `pg_database_size()` vs physical `df`; why user-facing
   numbers and enforcement limits must be measured separately (support-ticket prevention).
6. **"Your stats are lying"** — internal-query hygiene: how WAL agents and health probes were
   polluting customer analytics until `isInternalQuery()` guards.
7. **"The race between D1 and reality"** — heartbeat-vs-status race after provisioning; trusting
   the source of truth that's *cheaper to be wrong about*.
8. **"Backups users can hold"** — portable pg_dump tarballs in R2, downloaded without waking the
   database; pgBackRest stays for machines, dumps for humans.
9. **"Charging for air"** — wall-clock compute hours vs per-query billing; the <60 s session
   grace rule and the $0-seed funding gate UX.

---

## 8. Broadcast Kit — Blog, Podcast, Conference Formats

### Blog posts (ready to outline from this doc)

| Title | Angle | Source sections |
|---|---|---|
| "Postgres in a Durable Object: our whole architecture in one diagram" | Deep dive | §3.1–3.3 |
| "LISTEN/NOTIFY at the edge: keeping the wire protocol honest" | Protocol engineering | §3.2, war story 2 |
| "Scale-to-zero that actually zeroes: cold-start engineering" | Performance | §3.3, war story 3 |
| "CDC without Kafka: WAL capture in the same container" | Real-time | §3.4, war story 4 |
| "Zapier inside your database: no-code pipelines on WAL events" | No-code/non-technical audience | §3.7 Layer 2 canvas |
| "Branch to browser: your production DB as a WASM file" | Demo-heavy | Moat #2/#3 |
| "How we bill for serverless Postgres (and why per-query was wrong)" | Business+eng | §3.6, war story 9 |
| "Read replicas on Queues: replication with no servers to run" | Beta launch post | §3.4 |

### Podcast talking points (30–45 min arc)

1. Origin: "Cloudflare edge + free TCP = rethink the DB interface entirely" → HTTP-first
2. Live demo script: create DB → drizzle-kit push over WS → kill container → query →
   2 s delta restore → create replica → route a read
3. The failure montage: swallowed INSERT errors (`rows.Err()`!), phantom columns after wake,
   the 80/95 disk guard story
4. Moat discussion vs Neon/Supabase (§5 table — bring receipts)
5. Free-tier economics: isolated containers vs shared noisy neighbors
6. Close: roadmap teasers (promote/failover, DDL timeline, Paddle)

### Conference talk formats

| Format | Deck skeleton |
|---|---|
| **Lightning (5 min)** | Pitch → §3.1 diagram → live cold-start timer demo → moat table flash |
| **Standard (25 min)** | §1 pitch → §3.1 → deep dive on ONE flow (pick §3.3 or §3.4) → war stories 1/3/4 → roadmap |
| **Workshop (90 min)** | Monorepo tour (§4) → run drizzle-demo locally against staging → branch-to-browser hands-on → merge-back exercise |

### Discussion threads / social snippets

- Poll: "What broke your serverless DB trust? (a) connection limits (b) cold starts (c) egress bills"
- Thread: "We replaced WAL-G with pgBackRest and cut cold starts ~60%. Delta restore explained 🧵"
- Hot take: "If your 'serverless Postgres' needs a sidecar Elixir cluster for realtime, it isn't."

---

## 9. Learning Path — What This Project Teaches

Ordered curriculum for new engineers (or a content series):

1. **Postgres internals you'll touch**: WAL & logical replication, `pg_stat_statements`,
   event triggers (DDL audit design), `pg_dump -Fc` vs physical backups, PgBouncer pool modes
2. **Go**: building `sql-bridge` with `pgx` — typed scans, `rows.Err()` discipline,
   dual-mode binaries (file + WS)
3. **Cloudflare platform**: Containers + DOs as stateful VMs, D1 as control plane, R2 layout
   design, Queues for replication transport, Analytics Engine ingestion, Workers AI binding
4. **TypeScript platform work**: authoring `@podgres/pg` (transport swap under a stable API),
   publishing dual-mode packages, React Router 8 + Kumo design-system dashboards
5. **Distributed systems lessons**: status races & sources of truth, at-least-once apply +
   idempotency, disk guards as backpressure, measuring logical vs physical usage
6. **Product engineering**: tier gating, funding gates, beta labeling, confirmation UX,
   docs-as-moat (this repo's spec culture)

Each item links to real code — ask in-repo: `src/do/PodgresSandbox.ts` (most of #1/#5),
`sql-bridge/main.go` (#2), `packages/pg/src` (#4).

---

## 10. References & Research Links

### PostgreSQL core

- PostgreSQL 16 docs — https://www.postgresql.org/docs/16/
- WAL / Reliability & Write-Ahead Log — https://www.postgresql.org/docs/16/wal.html
- Logical Replication — https://www.postgresql.org/docs/16/logical-replication.html
- Event Triggers (DDL audit design) — https://www.postgresql.org/docs/16/event-triggers.html
- pg_stat_statements — https://www.postgresql.org/docs/16/pgstatstatements.html
- LISTEN/NOTIFY — https://www.postgresql.org/docs/16/sql-notify.html
- Backup & PITR (base + WAL) — https://www.postgresql.org/docs/16/continuous-archiving.html

### Backup tooling

- pgBackRest docs — https://pgbackrest.org/user-guide.html
- pgBackRest GitHub (v2.54 source build in Dockerfile) — https://github.com/pgbackrest/pgbackrest
- WAL-G (predecessor) — https://github.com/wal-g/wal-g
- pg_dump format `-Fc` — https://www.postgresql.org/docs/16/app-pgdump.html

### Cloudflare platform

- Containers (beta docs) — https://developers.cloudflare.com/containers/
- Durable Objects — https://developers.cloudflare.com/durable-objects/
- D1 — https://developers.cloudflare.com/d1/
- R2 S3-compatible API — https://developers.cloudflare.com/r2/
- Queues — https://developers.cloudflare.com/queues/
- Analytics Engine — https://developers.cloudflare.com/analytics-engine/
- Workers AI — https://developers.cloudflare.com/workers-ai/

### Wire protocol & drivers

- PostgreSQL Frontend/Backend protocol — https://www.postgresql.org/docs/16/protocol.html
- pgx (Go driver powering sql-bridge) — https://github.com/jackc/pgx
- node-postgres (`pg`) — https://node-postgres.com/
- Electric-SQL PGlite (WASM Postgres) — https://github.com/electric-sql/pglite

### ORM ecosystem compatibility targets

- Drizzle ORM (+ `drizzle-kit`) — https://orm.drizzle.team/
- Drizzle pg-proxy driver — https://orm.drizzle.team/docs/get-started-postgresql#drizzle-proxy
- Prisma datasource `postgresql` — https://www.prisma.io/docs/orm/reference/connection-urls

### Competitive research

- Neon architecture (pageserver/safekeepers) — https://neon.tech/docs/introduction/architecture-overview
- Supabase Realtime (Elixir CDC) — https://supabase.com/docs/guides/realtime
- PlanetScale/Vitess notes — https://planetscale.com/blog
- Turso/libSQL — https://docs.turso.tech/

### Internal spec cross-references (this repo)

| Topic | Document |
|---|---|
| Product spec (canonical) | `podgres/SPEC.md` |
| Unique features & positioning | `podgres/UNIQUE_FEATURES.md` |
| Replication design | `podgres/REPLICA_SPEC.md`, `REPLICATION_RESEARCH_REPORT.md` |
| Replica beta ops | `podgres/REPLICA_BETA.md` |
| Backup tooling | `podgres/PGBACKREST_SPEC.md` |
| Bridge internals | `podgres/BRIDGE_SPEC.md` |
| Wire protocol guide | `podgres/PG_WIRE_PROTOCOL_GUIDE.md` |
| WS routing | `podgres/WS_ROUTING_SPEC.md` |
| WAL agent reliability | `podgres/WAL_AGENT_RELIABILITY_SPEC.md` |
| Merge-back algorithm | `podgres/MERGE_SPEC.md` |
| Tiers & pricing | `podgres/TIER_SPEC.md`, `podgres/TIERS.md` |
| ORM client | `podgres/ORM_CLIENT_SPEC.md` |
| Phase plans | `podgres/phase-1-plan.md`, `PHASE2_PRODUCTION.md`, `PRODUCTION_PHASE_UPDATED.md` |
| Storage jurisdiction | `podgres/JURISDICTION_STORAGE.md` |
| Extended features deep dive | `podgres/podgres-extended.md` |
| Status snapshot (July) | `podgres/STATUS.md` |

---

## Version History

| Date | Change |
|---|---|
| 2026-08-24 | Initial case study: status through Aug cycle, full architecture diagrams, moat tables, roadmap, broadcast kit |
