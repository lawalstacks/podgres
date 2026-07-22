# Podgres User Module — Spec

**Status**: Planning
**Date**: 2026-07-20

---

## Overview

Separate Cloudflare Worker handling user authentication, session management, and the dashboard UI. Talks to the Podgres API Worker internally (service binding) — never exposes DO internals to users directly.

```
Browser ──→ User Worker (auth + UI) ──→ Podgres API Worker (service binding)
                                                │
                                          ┌─────┴──────┐
                                          │  D1 / DO   │
                                          └────────────┘
```

---

## 1. Architecture

### 1.1 Stack

| Layer | Choice | Why |
|-------|--------|-----|
| Framework | Hono (same as API Worker) | Consistent, edge-native |
| Auth | Cloudflare Access + session tokens | Zero setup, users login via Google/GitHub |
| Sessions | KV (30min TTL) | Fast reads, edge-cached |
| UI | **Cloudflare Komodo UI + React Router v7** | First-party CF component library, SSR on Workers, file-based routing |
| Styling | Tailwind CSS v4 | Utility-first, small bundle |
| Deploy | Separate `wrangler.jsonc` | Independent scaling, no blast radius |

### 1.2 Worker Layout

```
podgres-user/
├── src/
│   ├── index.ts            # Routes, middleware
│   ├── auth.ts             # Cloudflare Access validation
│   ├── routes/
│   │   ├── login.ts        # Auth redirects
│   │   ├── databases.ts    # List, create, delete
│   │   ├── api-keys.ts     # User-facing key management
│   │   ├── metrics.ts      # Per-database performance
│   │   └── profile.ts      # Account settings
│   ├── components/         # JSX components
│   │   ├── layout.tsx
│   │   ├── database-card.tsx
│   │   ├── metrics-chart.tsx
│   │   └── key-display.tsx
│   ├── lib/
│   │   ├── api-client.ts   # Service binding to podgres API
│   │   └── session.ts      # KV session helpers
│   └── types.ts
├── wrangler.jsonc
├── tsconfig.json
└── package.json
```

---

## 2. Auth Flow

### 2.1 Option A: Cloudflare Access (Recommended)

Users authenticate via Cloudflare Access (Google OAuth, GitHub, email OTP). The User Worker validates the CF Access JWT on every request.

```
1. Browser hits podgres.dev/dashboard
2. CF Access拦截 → login page (Google/GitHub/email)
3. After auth, CF sets `CF_Authorization` cookie
4. User Worker validates JWT, extracts email/userId
5. Creates/fetches user record in D1
6. Sets session cookie (KV-backed, 30min TTL)
```

**Env vars needed:**
```
CF_ACCESS_TEAM_DOMAIN=miiglu.cloudflareaccess.com
CF_ACCESS_AUDIENCE=aud-XXXXX  # Access app audience tag
```

### 2.2 Option B: Email + Magic Link

Built-in auth if CF Access is too expensive (requires paid plan per seat).

```
POST /auth/send-code  → email OTP (6-digit, 5min TTL in KV)
POST /auth/verify     → returns session cookie
```

### 2.3 User Record (D1)

```typescript
export const users = sqliteTable('podgres_users', {
  id: text('id').primaryKey(),        // crypto.randomUUID()
  email: text('email').notNull().unique(),
  name: text('name'),
  avatarUrl: text('avatar_url'),
  provider: text('provider'),          // 'google' | 'github' | 'email'
  providerId: text('provider_id'),     // sub from OAuth
  createdAt: integer('created_at').default(sql`(unixepoch())`),
  lastLoginAt: integer('last_login_at').default(sql`(unixepoch())`),
});
```

---

## 3. Routes

### 3.1 Auth Routes

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/auth/login` | Redirect to CF Access (or show magic-link form) |
| `GET` | `/auth/callback` | CF Access callback → set session |
| `GET` | `/auth/logout` | Clear session cookie |
| `GET` | `/auth/me` | Return current user info |

### 3.2 Dashboard Routes (SSR)

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/dashboard` | List user's databases |
| `GET` | `/dashboard/new` | Create database form |
| `POST` | `/dashboard/new` | Submit create (proxies to API Worker) |
| `GET` | `/dashboard/:id` | Database detail + connection info |
| `GET` | `/dashboard/:id/api-keys` | Manage API keys |
| `GET` | `/dashboard/:id/metrics` | Query performance chart |
| `GET` | `/dashboard/:id/storage` | Storage breakdown |
| `GET` | `/dashboard/:id/settings` | Destroy, tier change |
| `GET` | `/dashboard/:id/backups` | Backup list |

### 3.3 Admin Routes

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/admin/databases` | All databases, filterable |
| `GET` | `/admin/databases/:id` | Full detail + impersonate |
| `GET` | `/admin/regions` | Region health |
| `GET` | `/admin/usage` | Global usage trends |

---

## 4. Service Binding

User Worker calls Podgres API Worker via Cloudflare Service Binding:

```typescript
// wrangler.jsonc (user worker)
{
  "services": [
    { "binding": "PODGRES_API", "service": "podgres" }
  ]
}
```

```typescript
// src/lib/api-client.ts
import type { Env } from '../types';

export function createApiClient(env: Env) {
  return {
    async listDatabases(userId: string) {
      const res = await env.PODGRES_API.fetch(
        new Request(`http://internal/v1/databases?userId=${userId}`)
      );
      return res.json();
    },
    async provisionDatabase(userId: string, tier: string, region: string) {
      const res = await env.PODGRES_API.fetch(
        new Request('http://internal/v1/databases', {
          method: 'POST',
          body: JSON.stringify({ clientId: userId, tier, region }),
        })
      );
      return res.json();
    },
    async queryDatabase(clientId: string, sql: string, apiKey: string) {
      const res = await env.PODGRES_API.fetch(
        new Request(`http://internal/v1/databases/${clientId}/query`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ sql }),
        })
      );
      return res.json();
    },
    async getMetrics(clientId: string, apiKey: string) {
      const res = await env.PODGRES_API.fetch(
        new Request(`http://internal/v1/databases/${clientId}/metrics`, {
          headers: { 'Authorization': `Bearer ${apiKey}` },
        })
      );
      return res.json();
    },
  };
}
```

**Note**: All requests to the API Worker authenticate with the user's API key (not a service-level key). The user owns the key, the Worker proxies it. For admin-level actions (list all databases, region health), use a separate admin API key stored as a secret.

---

## 5. Linking Users to Databases

User-worker needs to know which databases belong to which user. Two approaches:

### 5.1 D1 Junction Table

```typescript
export const databaseOwners = sqliteTable('podgres_database_owners', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  clientId: text('client_id').notNull(),       // database identifier
  role: text('role').default('owner'),          // 'owner' | 'member'
  createdAt: integer('created_at').default(sql`(unixepoch())`),
});
```

**Flow**:
1. User creates database via dashboard → User Worker calls API Worker → API Worker provisions
2. User Worker inserts `{ userId, clientId }` into D1
3. Dashboard lists databases by `SELECT * FROM database_owners WHERE userId = ?`

### 5.2 API Worker Returns userId

Alternatively, the API Worker stores `userId` in its own D1 `databases` table and exposes `GET /v1/databases?userId=xxx`. Simple, no junction table needed if user owns at most one.

**Recommended**: Junction table — supports future team sharing (multiple users per database).

---

## 6. UI Components (Wireframe)

### 6.1 Database List (Dashboard Home)

```
┌──────────────────────────────────────────────┐
│  ⚡ Podgres Dashboard                   [New] │
│                                              │
│  ┌─────────────────────────────────────────┐ │
│  │  my-app-db                    ● Active   │ │
│  │  PostgreSQL 16.14  |  weur  |  Free      │ │
│  │  Last queried: 2m ago                    │ │
│  └─────────────────────────────────────────┘ │
│                                              │
│  ┌─────────────────────────────────────────┐ │
│  │  analytics-db                  ● Active  │ │
│  │  PostgreSQL 16.14  |  weur  |  Starter   │ │
│  │  Last queried: 15m ago                   │ │
│  └─────────────────────────────────────────┘ │
└──────────────────────────────────────────────┘
```

### 6.2 Database Detail

```
┌──────────────────────────────────────────────┐
│  ← Back  my-app-db                           │
│  ● Active  |  Free Tier  |  weur             │
│                                              │
│  ┌──────┬──────┬──────┬──────┬──────┐        │
│  │ Ovrw │ Keys │ Perf │ Stor │ Set. │        │
│  └──────┴──────┴──────┴──────┴──────┘        │
│                                              │
│  Connection (HTTP):                          │
│  ┌──────────────────────────────────────┐   │
│  │ https://podgres.dev/v1/query          │   │
│  │ Authorization: Bearer pod_v1_...    │   │
│  └──────────────────────────────────────┘   │
│                                              │
│  API Keys:                                    │
│  ┌──────────────────────────────────────┐   │
│  │ production    •••••••a3B   [Copy]   │   │
│  │ development   •••••••x9K   [Copy]   │   │
│  │                              [+ New] │   │
│  └──────────────────────────────────────┘   │
└──────────────────────────────────────────────┘
```

### 6.3 Performance View

```
┌──────────────────────────────────────────────┐
│  Performance — my-app-db                      │
│                                              │
│  📈 Queries per second (last 24h)            │
│  ┌──────────────────────────────────────┐   │
│  │   ╱╲     ╱╲                          │   │
│  │  ╱  ╲   ╱  ╲    ╱╲                   │   │
│  │ ╱    ╲ ╱    ╲  ╱  ╲                  │   │
│  │╱      ╲      ╲╱    ╲╱╲               │   │
│  └──────────────────────────────────────┘   │
│  06:00         12:00         18:00          │
│                                              │
│  Slowest queries (pg_stat_statements)        │
│  ┌──────────────────────────────────────┐   │
│  │ SELECT * FROM users WHERE ...  245ms │   │
│  │ INSERT INTO orders ...         189ms │   │
│  │ SELECT COUNT(*) FROM ...        98ms │   │
│  └──────────────────────────────────────┘   │
│                                              │
│  Summary:                                    │
│  ┌──────────┬──────────┬──────────┐         │
│  │ 1,234    │ 164ms    │ 0.01%    │         │
│  │ Queries  │ Avg lat  │ Error rt │         │
│  └──────────┴──────────┴──────────┘         │
└──────────────────────────────────────────────┘
```

---

### 6.4 Data Browser (Table Editor)

Users need a visual way to browse tables, edit rows, and run ad-hoc queries. Three options evaluated:

#### Option A: Outerbase Studio Self-Hosted (Recommended)

[Outerbase Studio](https://github.com/outerbase/studio) (5.8k ⭐) is an open-source database GUI. Despite Postgres being labeled "beta", it works with Podgres because **the iframe embed doesn't need direct TCP** — it uses `postMessage` to send SQL to the parent page, which calls Podgres's HTTP API and returns results.

**How the iframe embed works**:
```
┌─ Dashboard (parent) ─────────────────────┐
│                                          │
│  ┌─ Outerbase iframe ───────────────┐    │
│  │  User edits a row inline         │    │
│  │  → iframe sends SQL via          │    │
│  │    postMessage to parent         │    │
│  └──────────────────────────────────┘    │
│                                          │
│  Parent receives postMessage:            │
│  → POST /v1/databases/:id/query         │
│  → Returns result to iframe via          │
│    postMessage back                      │
└──────────────────────────────────────────┘
```

**Features available**:
- **Data Editor**: Inline cell editing, insert/delete rows, bulk select, stage changes before commit
- **Schema Editor**: Create/modify/drop columns without SQL
- **Query Editor**: Multi-statement, auto-complete, function hints
- **Self-hosted**: No data leaves your infra — the iframe is pure UI, all SQL goes through Podgres API

**Implementation**:
```typescript
// Database detail page — "Tables" tab
const OUTERBASE_URL = env.OUTERBASE_SELF_HOSTED_URL; // e.g. https://studio.podgres.dev

export function TablesTab({ clientId, apiKey }: Props) {
  const embedUrl = `${OUTERBASE_URL}/embed/postgres`;

  // Listen for postMessage from Outerbase iframe
  useEffect(() => {
    const handler = async (event: MessageEvent) => {
      if (event.origin !== OUTERBASE_URL) return;
      const { requestId, sql, params } = event.data;
      // Proxy to Podgres API
      const res = await fetch(`/v1/databases/${clientId}/query`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql, params }),
      });
      const data = await res.json();
      // Send response back to iframe
      event.source?.postMessage({ requestId, data }, OUTERBASE_URL);
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, []);

  return (
    <div class="w-full h-[700px] rounded-lg overflow-hidden border">
      <iframe src={embedUrl} class="w-full h-full" title="Outerbase Studio" />
    </div>
  );
}
```

**Deployment**: Run as a separate Cloudflare Worker (static assets) or Docker container.

#### Option B: CloudBeaver (Full-Featured, Heavy)

[CloudBeaver](https://github.com/dbeaver/cloudbeaver) (4.9k ⭐) is DBeaver's web version. Full Postgres support (not beta), ERD diagrams, import/export, session management. But **heavy**: Java backend, ~1GB Docker image, needs a persistent server. Overkill for v1.

#### Option C: Custom Read-Only Table Browser (Fallback)

Build a lightweight table browser directly in the dashboard for quick lookups without any external dependency. No inline editing, but zero infra:

```
┌──────────────────────────────────────────────┐
│  Tables  │  [users] [orders] [products] v     │
├──────────────────────────────────────────────┤
│  id │ name      │ email            │ created │
│ ────┼───────────┼──────────────────┼─────────│
│  1  │ Alice     │ alice@x.com      │ 2d ago  │
│  2  │ Bob       │ bob@x.com        │ 1d ago  │
│  3  │ Charlie   │ charlie@x.com    │ 5h ago  │
│                                       [→]    │
└──────────────────────────────────────────────┘
```
- `SELECT * FROM table LIMIT 100` via API Worker
- Pagination, sort, column picker
- Read-only in v1, inline edit in v2

#### Recommendation

**Ship Outerbase Studio (self-hosted) for v1** — it gives full CRUD with minimal build effort. Add the custom read-only table browser as a fallback for the database overview page (quick glance without loading iframe). CloudBeaver is overkill until users ask for ERD/import features.

| Feature | Outerbase | CloudBeaver | Custom |
|---------|-----------|-------------|--------|
| Inline edit | ✅ | ✅ | ❌ v1 |
| Add/delete rows | ✅ | ✅ | ❌ v1 |
| Bulk select | ✅ | ✅ | ❌ |
| Schema editor | ✅ | ✅ | ❌ |
| Embed via iframe | ✅ | ✅ | N/A |
| Postgres support | Beta (works via HTTP) | Full | Full |
| Deploy size | ~500MB Docker | ~1GB Java | None |
| Self-host effort | Docker pull | Docker compose | Build from scratch |

**Build**: Phase 5 — deploy Outerbase Studio container, add iframe + postMessage handler to database detail page.

---

## 7. wrangler.jsonc

```jsonc
{
  "name": "podgres-user",
  "main": "src/index.ts",
  "compatibility_date": "2026-07-01",
  "assets": {
    "directory": "public",
    "binding": "ASSETS"
  },
  "services": [
    {
      "binding": "PODGRES_API",
      "service": "podgres"
    }
  ],
  "vars": {
    "CF_ACCESS_TEAM_DOMAIN": "miiglu.cloudflareaccess.com",
    "SENTENCE_TTL_SEC": 1800
  },
  "kv_namespaces": [
    { "binding": "SESSIONS", "id": "..." }
  ],
  "d1_databases": [
    { "binding": "DB", "database_name": "podgres-user", "database_id": "..." }
  ],
  "env": {
    "production": {
      "vars": {
        "CF_ACCESS_AUDIENCE": "aud-xxxx"
      }
    }
  }
}
```

---

## 8. Build Phases

| Phase | What | Depends On |
|-------|------|------------|
| 1 | User Worker scaffold + route structure | None |
| 2 | Auth (CF Access JWT validation) | Cloudflare Access setup |
| 3 | D1 user schema + session KV | D1 database |
| 4 | Dashboard: list databases + create form | Phase 3 |
| 5 | Dashboard: database detail + API key display + Outerbase embed | Phase 4 |
| 6 | Dashboard: performance metrics view | API Worker metrics endpoint |
| 7 | Dashboard: settings (destroy, tier change) | Phase 5 |
| 8 | Admin routes | Phase 3 |
| 9 | Polish + deploy | All |

---

## 9. Open Questions

1. **CF Access cost** — need to check if per-seat pricing is acceptable or if we build email OTP
2. **Custom domain** — podgres.dev? dashboard.podgres.dev?
3. **Team support** — v1 skip? or build junction table from day 1?
4. **Dark mode** — ship in v1? tailwind handles it easily
