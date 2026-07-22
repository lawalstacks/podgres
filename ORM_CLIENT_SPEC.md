# Podgres ORM Adapters & Client SDK — Spec

**Status**: Active — `@podgres/pg` implemented, drizzle-kit working, drizzle-demo fully functional  
**Date**: 2026-07-22

---

## Overview

`@podgres/pg` is a drop-in replacement for `pg` (node-postgres) that works with Podgres. Instead of building per-ORM adapters, it bundles `pg` source code and replaces its TCP transport with WebSocket. Any tool depending on `pg` works via npm `overrides`.

### Runtime Access Matrix

| Runtime | Access method | Drizzle ORM? | Use case |
|---------|--------------|--------------|----------|
| **Cloudflare Worker** | HTTP `fetch` → POST /query | ✅ `drizzle-orm/pg-proxy` | Production app serving requests |
| **Node.js backend** | WebSocket `@podgres/pg` (overrides) | ✅ Same (via pg driver) | Express, Next.js API, CRON, scripts |
| **drizzle-kit CLI** | WebSocket `@podgres/pg` (overrides) | ✅ Migration tooling | `generate`, `migrate`, `push`, `pull` |
| **curl / any language** | HTTP POST /query | ❌ Raw only | Debugging, quick scripts |

Workers don't need `@podgres/pg`. They use plain `fetch()` or Drizzle's HTTP proxy driver — stateless, no persistent connection. `@podgres/pg` is for Node.js runtimes that need sessions, transactions, and `pg` wire protocol compatibility.

```
Node.js / drizzle-kit (via overrides):
  require('pg') → @podgres/pg
    ↓ WS mode: Client/Pool → pg wire protocol over wss://
    ↓ Worker route → DO /prepare-ws → sandbox.wsConnect()
    ↓ sql-bridge --ws (raw TCP tunnel) → Postgres :5433

Worker / curl (native HTTP):
  fetch() → POST /v1/databases/:id/query
    ↓ sql-bridge -file → PgBouncer :5432 → Postgres :5433
```

---

## Layer 1: `@podgres/pg` (Drop-in `pg` Replacement)

**This is the primary ORM compatibility layer.** Instead of building per-ORM HTTP proxy endpoints, we bundle `pg` source code with a WebSocket transport override. Any tool that depends on `pg` works via npm `overrides`.

### 1.1 Overrides

```json
{
  "dependencies": {
    "pg": "npm:@podgres/pg@^0.1.0"
  },
  "overrides": {
    "pg": "npm:@podgres/pg@^0.1.0"
  }
}
```

When drizzle-kit calls `require('pg')`, Node resolves to `@podgres/pg`. The package exports the same classes (`Client`, `Pool`, `PoolClient`) with the same API surface.

### 1.2 Connection String

```
postgresql://podgres:POD_V1_API_KEY@podgres.YOUR_WORKER.workers.dev:443/DATABASE_ID
   ↑ignored  ↑API key         ↑hostname                ↑port ↑database ID
```

Parsed in `connection.ts`:
- `password` → API key
- `pathname` (strip `/`) → database ID
- `hostname` + `port` → WebSocket endpoint

### 1.3 WebSocket Transport

Bundled `pg` source code has `require('net')` replaced with our `WebSocketSocket` class via esbuild net-alias plugin:

```
pg source → require('net') → WebSocketSocket (socket.ts)
  → opens wss://worker.dev/v1/databases/DB_ID/ws
  → sends pg wire protocol frames as binary WebSocket messages
```

### 1.4 Server-Side WS Handling

```
Worker route:
1. Check D1 — db exists + active
2. stub.fetch('http://do/prepare-ws') — authenticate API key, ensure Postgres + bridge running
3. getSandbox(ns, id).wsConnect(req, 5434) — tunnel WS to container:5434

Container:
4. sql-bridge --ws :5434 — persistent pgx connection per WebSocket
5. PgBouncer :5432 — mediates between pgx and Postgres :5433
```

### 1.5 Client Configuration

```typescript
const { Client } = require('@podgres/pg');  // or import { Client } from '@podgres/pg'

const client = new Client({
  connectionString: 'postgresql://podgres:KEY@host:443/db-id',
  ssl: false,  // always uses wss://, SSL config accepted but ignored
});
```

Internal overrides:
- `ssl: false` forced in constructor
- `database: 'podgres'` overrides the URL path-derived db name
- `connectionString` stripped before passing to parent `PgClient` constructor

### 1.6 Drizzle End-to-End

Works with drizzle-kit without any proxy endpoint:

```typescript
// drizzle.config.ts
import { defineConfig } from 'drizzle-kit';
export default defineConfig({
  dialect: "postgresql",
  schema: "./db/schema.ts",
  dbCredentials: {
    url: "postgresql://podgres:KEY@host:443/db-id"
  },
});
```

```bash
npm install @podgres/pg
npx drizzle-kit generate   # ✅ Works
npx drizzle-kit migrate    # ✅ Works
npx drizzle-kit push       # ✅ Works
```

### 1.7 Prisma Driver Adapter (Future)

Prisma uses its own engine binary, not `pg`. A future adapter would need `@prisma/driver-adapter-utils`:

```ts
const adapter = new PodgresAdapter(env)
const prisma = new PrismaClient({ adapter })
```

Blocked until Prisma supports custom adapters over WebSocket.

---

## Layer 2: @podgres/client (Future HTTP SDK)

A lightweight HTTP-only SDK (no `pg` bundling) for simple use cases. **Not yet built** — use `@podgres/pg` (Layer 1) for now.

### 2.1 Relationship to @podgres/pg

| Package | Transport | Use case |
|---------|-----------|----------|
| `@podgres/pg` | WebSocket (pg wire protocol) | ORMs, migrations, transactions, drizzle-kit |
| `@podgres/client` (future) | HTTP (POST /query) | Simple queries, Workers, serverless |

Both will be available. `@podgres/client` is a smaller, lighter dependency when you don't need full `pg` compatibility.

### 2.2 Installation (Future)

```bash
npm install @podgres/client
```

### 2.3 Usage (Design)

```typescript
import { Podgres } from '@podgres/client';

const db = new Podgres({
  databaseId: 'my-app-db',
  apiKey: 'pod_v1_...',
});

// Raw SQL
const { rows } = await db.query('SELECT * FROM users WHERE id = $1', [1]);

// Typed queries
interface User { id: number; name: string; email: string; }
const users = await db.query<User>('SELECT * FROM users WHERE active = $1', [true]);
```

### 2.4 Workers Binding (Future)

```typescript
import { PodgresWorker } from '@podgres/client/worker';

const db = new PodgresWorker({
  binding: env.PODGRES,
  databaseId: 'my-app-db',
  apiKey: env.PODGRES_API_KEY,
});
```

Uses service binding (no HTTP round-trip to edge).

### 2.5 Other Languages (Future)

| Language | Package | Status |
|----------|---------|--------|
| TypeScript/Node.js | `@podgres/client` | 🔜 Build |
| Python | `podgres` (pip) | 🔜 Future |
| Go | `github.com/miiglu/podgres-go` | 🔜 Future |

---

## Layer 3: Raw HTTP (Reference)

Works from any language, no SDK needed:

```bash
curl -X POST https://podgres.miiglu.workers.dev/v1/databases/my-db/query \
  -H "Authorization: Bearer pod_v1_..." \
  -H "Content-Type: application/json" \
  -d '{"sql": "SELECT * FROM users WHERE id = $1", "params": [1]}'
```

Response:
```json
{
  "rows": [{ "id": 1, "name": "Alice" }],
  "fields": [{ "name": "id", "dataTypeID": 23 }, { "name": "name", "dataTypeID": 25 }],
  "rowCount": 1
}
```

---

## 3. Error Handling

All layers return consistent errors:

```json
{
  "error": "Database is provisioning",
  "code": "PODGRES_NOT_ACTIVE",
  "status": 400
}
```

| HTTP | Code | Meaning |
|------|------|---------|
| 401 | `PODGRES_AUTH_ERROR` | Missing/invalid API key |
| 404 | `PODGRES_NOT_FOUND` | Database ID doesn't exist |
| 400 | `PODGRES_NOT_ACTIVE` | Database not ready yet |
| 400 | `PODGRES_QUERY_ERROR` | SQL error (includes `sqlState`) |
| 429 | `PODGRES_RATE_LIMITED` | Too many requests |
| 502 | `PODGRES_CONTAINER_ERROR` | Container failed to start |
| 504 | `PODGRES_TIMEOUT` | Query exceeded timeout |

---

## 4. Build Phases

| Phase | What | Status |
|-------|------|--------|
| 1 | `@podgres/pg` — esbuild bundle + net-alias plugin | ✅ Done |
| 2 | WebSocketSocket — `net.Socket` replacement using `ws` | ✅ Done |
| 3 | Client class — ssl:false, database override, connString fix | ✅ Done |
| 4 | WebSocket transport — bridge `--ws` mode, WS↔pgx tunnel | ✅ Done |
| 5 | drizzle-kit generate over WebSocket | ✅ Done |
| 6 | drizzle-kit migrate over WebSocket | ✅ Done |
| 7 | Concurrent connections (100 WS, 99% success) | ✅ Done |
| 8 | Transactions over WebSocket (BEGIN/COMMIT) | ✅ Done |
| 9 | Drizzle demo app (full CRUD operations) | ✅ Done |
| 10 | Admin metrics API (platform-wide stats) | ✅ Done |
| 11 | Per-database metrics API | ✅ Done |
| 12 | Usage/billing API endpoint | ✅ Done |
| 13 | sql-bridge `rows.Err()` fix | ✅ Done |
| 14 | Recovery optimization (200ms polling) | ✅ Done |
| 15 | Schema mismatch retry | ✅ Done |
| 16 | Publish `@podgres/pg` to npm | 🔜 Next |
| 17 | HTTP-only `sql` template tag (Neon-compatible) | 🔜 Next |
| 18 | `@podgres/client` (first-party HTTP SDK) | 🔜 Future |
| 19 | Workers binding variant | 🔜 Future |
| 20 | Python / Go clients | 🔜 Future |
| 21 | Prisma adapter | 🔜 Future |
| 22 | Documentation site (copy-paste examples) | 🔜 Future |

---

## 5. Resolved Questions

1. **Parameter injection** — ✅ Resolved. `$1`, `$2` work natively over WebSocket via bundled pg wire protocol. The sql-bridge `--ws` mode maintains a persistent pgx connection per WS, so parameter binding is handled by pg's own protocol. Arrays, nulls, dates all work as pg's native protocol handles them.
2. **Connection pooling** — ✅ Resolved. `@podgres/pg` bundles pg's Pool class, which manages real WebSocket connections. Each Pool instance maintains up to `max` WebSocket connections. One WS = one persistent pgx connection via sql-bridge.
3. **Migration tools** — ✅ Resolved. drizzle-kit generate, migrate, and push all work end-to-end over WebSocket. Tested with schema containing users table (id, name, email, created_at).
4. **Prisma Migrate** — ❌ Not yet resolved. Prisma uses its own engine binary, not `pg`. A driver adapter would be needed but is not implemented yet. Prisma may need the Spectrum tunnel for direct pg connections.
5. **Error handling in sql-bridge** — ✅ Resolved. Added `rows.Err()` checks after `rows.Close()` and `for rows.Next()` loop. INSERT/UPDATE/DELETE errors now properly surface to clients.
6. **Schema recovery on wake** — ✅ Resolved. Added `pg_is_in_recovery()` check in `ensurePostgres()` with optimized 200ms polling loop.
7. **Schema mismatch retry** — ✅ Resolved. Auto-retry once on SQLSTATE 42703/42P01 errors after 2s delay.
