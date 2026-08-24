# Podgres Dashboard - UI Spec and Build Plan

**Status**: In Progress
**Date**: 2026-08-22
**Depends on**: podgres-user Worker (auth, API proxy), podgres Worker (provisioning, backups, metrics)
**Connected specs**: USER_MODULE.md, PRODUCTION_PHASE_UPDATED.md, SPEC.md

---

## Overview

Standalone React Router v7 dashboard at podgres-dashboard/. Marketing site + authenticated dashboard + docs in one app. Talks to podgres-user Worker (api.podgres.dev) for auth and database management. Outerbase Studio for the SQL editor.

```
Browser --> podgres-dashboard (React Router v7, Cloudflare Pages)
                |
                |-- Public: /, /features, /engine, /pricing, /docs, /privacy, /terms
                |-- Auth: /login, /auth/verify, /auth/logout
                +-- Dashboard: /dashboard/* (protected)
                        |
                        +--> podgres-user Worker (api.podgres.dev)
                                |
                                +--> podgres Worker (service binding)
                                        |
                                  +-----+------+
                                  |  D1 / DO   |
                                  +------------+
```

---

## 1. Stack

| Layer | Choice | Why |
|-------|--------|-----|
| Framework | React Router v7 (framework mode) | SSR on Cloudflare, file-based routing |
| Component Library | @cloudflare/kumo v2.12.0 | Cloudflare's official UI - accessible, themeable, Base UI + Tailwind v4 |
| Icons | @phosphor-icons/react (Kumo peer dep) + @tabler/icons-react (DB/terminal) | Phosphor for Kumo, Tabler for domain-specific |
| Styling | Tailwind CSS v4 + Kumo semantic tokens | bg-kumo-base, text-kumo-default, bg-kumo-brand - no raw colors |
| Theme | Podgres custom Kumo theme | Amber brand (#fb923c), teal accent (#14b8a6), dark surfaces (#0a0a0a) |
| Fonts | Geist Sans + Geist Mono | Same as Miiglu/OnFlyt brand |
| Charts | Kumo Timeseries + recharts | Kumo for standard, recharts for custom |
| Animations | framer-motion | Landing page parallax, hero, feature reveal |
| SQL Editor | Outerbase Studio (self-hosted iframe + postMessage) | Full CRUD without TCP - proxied through dashboard |
| Auth | Magic link (email OTP) via podgres-user Worker | Session cookie, 30min TTL |
| Hosting | Cloudflare Pages (SSR via @cloudflare/vite-plugin) | Edge rendering |
| Package Manager | pnpm | Monorepo-compatible |

### Deps to Install

```bash
pnpm add @cloudflare/kumo @phosphor-icons/react @tabler/icons-react framer-motion recharts clsx tailwind-merge
```

---

## 2. Theme - Podgres Kumo Override

Kumo uses data-theme for theme overrides and data-mode for dark/light. Podgres is dark-only (always data-mode="dark").

### 2.1 Color Tokens to Override

```css
[data-theme="podgres"][data-mode="dark"] {
  /* Brand */
  --color-kumo-brand: oklch(73% 0.18 55);           /* #fb923c amber */
  --color-kumo-brand-hover: oklch(77% 0.17 85);     /* #f59e0b */
  --text-color-kumo-brand: oklch(73% 0.18 55);      /* #fb923c */

  /* Surfaces */
  --color-kumo-canvas: oklch(5% 0 0);               /* #050505 */
  --color-kumo-base: oklch(7% 0 0);                 /* #0a0a0a */
  --color-kumo-elevated: oklch(10% 0 0);            /* #111111 */
  --color-kumo-recessed: oklch(7% 0 0);             /* #0a0a0a */
  --color-kumo-tint: oklch(13% 0 0);                /* #141414 */
  --color-kumo-contrast: oklch(97% 0 0);            /* #f7f7f7 */
  --color-kumo-control: oklch(7% 0 0);

  /* Text */
  --text-color-kumo-default: oklch(97% 0 0);        /* #f7f7f7 */
  --text-color-kumo-strong: oklch(100% 0 0);        /* #ffffff */
  --text-color-kumo-subtle: oklch(45% 0 0);         /* #737373 */
  --text-color-kumo-inactive: oklch(25% 0 0);       /* #404040 */

  /* Borders */
  --color-kumo-hairline: oklch(16% 0 0);            /* #262626 */
  --color-kumo-line: oklch(100% 0 0 / 0.08);

  /* Status */
  --color-kumo-success: oklch(60% 0.15 165);        /* #14b8a6 teal */
  --text-color-kumo-success: oklch(75% 0.15 165);
  --color-kumo-success-tint: oklch(35% 0.08 165 / 0.2);

  --color-kumo-warning: oklch(73% 0.18 55);         /* #fb923c */
  --text-color-kumo-warning: oklch(73% 0.18 55);
  --color-kumo-warning-tint: oklch(35% 0.12 55 / 0.2);

  --color-kumo-danger: oklch(63% 0.24 25);          /* #ef4444 */
  --text-color-kumo-danger: oklch(70% 0.19 22);
  --color-kumo-danger-tint: oklch(35% 0.15 25 / 0.2);
}
```

### 2.2 Sharp Edges Override

```css
[data-theme="podgres"] {
  --radius-sm: 0px;
  --radius-md: 0px;
  --radius-lg: 0px;
  --radius-xl: 0px;
  --radius-full: 9999px;  /* Keep for status dots, avatars */
}
```

### 2.3 Typography

| Element | Style |
|---------|-------|
| Section labels | text-[10px] font-bold uppercase tracking-widest text-kumo-subtle |
| Page headings | text-3xl font-bold tracking-tight text-kumo-strong |
| Status badges | text-[10px] font-mono uppercase tracking-wider |
| Code/conn strings | font-mono text-[13px] |
| Body text | text-sm text-kumo-subtle |

---

## 3. Kumo Components Used

| Component | Use | Kumo API |
|-----------|-----|----------|
| Sidebar | Dashboard shell nav | Provider, Content, Group, GroupLabel, Menu, MenuButton, Trigger, Collapsible, SlidingViews |
| Button | CTAs, actions | variant="primary", "secondary", "ghost", "destructive", "outline" |
| Tabs | DB detail tabs | variant="underline", size="sm" |
| Table | DB list, backups, keys, replicas | Header, Body, Row, Head, Cell, CheckHead, CheckCell |
| LayerCard | Content panels | className="rounded-none p-6" |
| Badge | Status, tiers | Status colors, inverted |
| Input | Forms, search | Standard |
| Select | Tier/region selectors | Standard |
| Dialog | Confirmations, create forms | Trigger, Content, Title, Description, Close |
| Toast | Success/error notifications | createToast API |
| Breadcrumbs | Page navigation | Link, Separator, Current |
| Meter | Balance display, usage | Value display |
| Empty | No databases state | Standard |
| SkeletonLine | Loading states | Standard |
| CodeHighlighted | Code blocks in docs | Syntax highlighting |
| Tooltip | Icon-only button hints | Standard |
| Dropdown | User menu, actions | Trigger, Content, Item, Separator |
| TimeseriesChart | Usage/metrics charts | Kumo chart |
| SensitiveInput | API key display | Masked, toggle visibility |

---

## 4. Pages

### 4.1 Public Pages (no auth)

| Route | Page | Content | Kumo Components |
|-------|------|---------|-----------------|
| / | Landing | Hero (animated terminal mock), feature grid, pricing preview, CTA | Custom hero, LayerCard, Button |
| /features | Features | WAL CDC, realtime SDK, AI pipelines, PITR, replicas | CodeHighlighted, Tabs, Table |
| /engine | Architecture | WAL capture diagram, Go binary in DO sandbox | Custom diagrams, CodeHighlighted |
| /pricing | Pricing | Free/Pro/Enterprise tier cards, usage meter | Badge, Meter, Table, LayerCard |
| /docs | Docs hub | Sidebar nav, Getting Started / SDK / API / CLI / Architecture | Sidebar, TableOfContents, CodeHighlighted |
| /docs/cli | CLI reference | podgres CLI commands, flags, examples | CodeHighlighted, Table |
| /docs/sdk | SDK reference | @podgres/pg, @podgres/realtime, @podgres/pipeline | CodeHighlighted, Table |
| /docs/api | API reference | REST endpoints, request/response schemas | Table, Badge |
| /privacy | Privacy policy | Clean text | Text |
| /terms | Terms of service | Clean text | Text |

### 4.2 Auth Pages

| Route | Page | Content |
|-------|------|---------|
| /login | Magic link request | Email input -> POST /auth/magic-link -> "Check your email" |
| /auth/verify | Verify + redirect | Extract token -> POST /auth/verify -> session cookie -> /dashboard |
| /auth/logout | Logout | Clear session cookie -> redirect to / |

### 4.3 Dashboard Pages (protected)

| Route | Page | Content | Kumo Components |
|-------|------|---------|-----------------|
| /dashboard | Database list | Table: name, status dot, tier, created, queries | Table, Badge, Button, SkeletonLine, Empty |
| /dashboard/new | Create DB | Form: name, tier -> POST /databases -> redirect | Input, Select, Button, Dialog |
| /dashboard/:id | DB detail | Tabs: Overview / Tables / Backups / Usage / Keys / Replicas / Query | Tabs (underline), Table, Button, Dialog, Toast |
| /dashboard/:id -> Overview | Connection string, status, tier, replicas | LayerCard, CodeHighlighted, Badge |
| /dashboard/:id -> Tables | Outerbase Studio iframe | iframe + postMessage |
| /dashboard/:id -> Backups | Backup list + PITR restore | Table, Button, Badge, Dialog |
| /dashboard/:id -> Usage | Query count, storage, bandwidth charts | TimeseriesChart, Meter, Table |
| /dashboard/:id -> API Keys | Create, revoke keys | Table, Button, SensitiveInput, Dialog |
| /dashboard/:id -> Replicas | List, create, delete replicas | Table, Button, Badge, Dialog |
| /dashboard/:id -> Query | SQL editor + result | InputArea, Table, Button |
| /dashboard/billing | Balance, top-up, history | Meter, Table, Button |
| /dashboard/billing/transactions | Transaction log | Table, Pagination |
| /dashboard/billing/usage | Per-DB usage breakdown | TimeseriesChart, Table |
| /dashboard/settings | Account, API keys, sessions, danger zone | Input, Switch, Button, Dialog, Banner |

---

## 5. Shell - Sidebar + Header

### 5.1 Kumo Sidebar

Dark chrome, always. Amber active state. Resizable + peekable.

```tsx
import { Sidebar } from "@cloudflare/kumo";
import { DatabaseIcon, PlusIcon, WalletIcon, ChartBarIcon, BookIcon } from "@phosphor-icons/react";

<Sidebar.Provider defaultOpen resizable peekable defaultWidth={240} minWidth={180} maxWidth={400}>
  <Sidebar>
    <Sidebar.Content>
      <Sidebar.Group>
        <Sidebar.GroupLabel>Databases</Sidebar.GroupLabel>
        <Sidebar.Menu>
          <Sidebar.MenuButton icon={DatabaseIcon} href="/dashboard" active>
            All Databases
          </Sidebar.MenuButton>
          <Sidebar.MenuButton icon={PlusIcon} href="/dashboard/new">
            Create New
          </Sidebar.MenuButton>
        </Sidebar.Menu>
      </Sidebar.Group>
      <Sidebar.Group>
        <Sidebar.GroupLabel>Billing</Sidebar.GroupLabel>
        <Sidebar.Menu>
          <Sidebar.MenuButton icon={WalletIcon} href="/dashboard/billing">
            Credits
          </Sidebar.MenuButton>
          <Sidebar.MenuButton icon={ChartBarIcon} href="/dashboard/billing/usage">
            Usage
          </Sidebar.MenuButton>
        </Sidebar.Menu>
      </Sidebar.Group>
      <Sidebar.Group>
        <Sidebar.GroupLabel>Resources</Sidebar.GroupLabel>
        <Sidebar.Menu>
          <Sidebar.MenuButton icon={BookIcon} href="/docs" target="_blank">
            Docs
          </Sidebar.MenuButton>
        </Sidebar.Menu>
      </Sidebar.Group>
    </Sidebar.Content>
    <Sidebar.Footer>
      <Sidebar.Trigger />
    </Sidebar.Footer>
  </Sidebar>
  <div className="flex-1">{children}</div>
</Sidebar.Provider>
```

### 5.2 Header

- Breadcrumbs from pathname segments
- Balance display (amber, mono)
- User avatar dropdown

---

## 6. Outerbase Studio - SQL Editor

### 6.1 Architecture

```
+-- Dashboard (parent) --------------------------+
|                                                 |
|  +-- Outerbase iframe (studio.podgres.dev) --+  |
|  |  User edits a row inline                   |  |
|  |  -> iframe sends SQL via postMessage       |  |
|  +--------------------------------------------+  |
|                                                 |
|  Parent receives postMessage:                    |
|  -> POST /databases/:id/query                   |
|  -> podgres-user Worker -> Podgres API -> result |
|  -> postMessage back to iframe                   |
+-------------------------------------------------+
```

### 6.2 Implementation

```typescript
// components/dashboard/outerbase-embed.tsx
const OUTERBASE_URL = "https://studio.podgres.dev";

export function OuterbaseEmbed({ databaseId }: Props) {
  const embedUrl = `${OUTERBASE_URL}/embed/postgres`;

  useEffect(() => {
    const handler = async (event: MessageEvent) => {
      if (event.origin !== OUTERBASE_URL) return;
      const { requestId, sql, params } = event.data;
      const res = await fetch(`/api/databases/${databaseId}/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql, params }),
        credentials: "include",
      });
      const data = await res.json();
      event.source?.postMessage({ requestId, data }, { targetOrigin: OUTERBASE_URL });
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [databaseId]);

  return (
    <div className="w-full h-[700px] rounded-none overflow-hidden border border-kumo-hairline">
      <iframe src={embedUrl} className="w-full h-full" title="SQL Editor" />
    </div>
  );
}
```

---

## 7. API Endpoints (podgres-user Worker)

| Method | Path | Purpose |
|--------|------|---------|
| POST | /auth/magic-link | Request magic link email |
| GET | /auth/verify?token=... | Verify token, set session cookie |
| POST | /auth/logout | Destroy session |
| GET | /auth/me | Get current user |
| GET | /dashboard/databases | List user databases |
| POST | /dashboard/databases | Create database |
| GET | /dashboard/databases/:id | Get database detail |
| DELETE | /dashboard/databases/:id | Delete database |
| POST | /dashboard/databases/:id/query | Execute SQL |
| GET | /dashboard/databases/:id/backups | List backups |
| POST | /dashboard/databases/:id/backup | Create backup |
| GET | /dashboard/databases/:id/metrics | Performance metrics |
| GET | /dashboard/databases/:id/usage | Usage stats |
| POST | /dashboard/databases/:id/stop | Stop database |
| GET | /dashboard/databases/:id/api-keys | List DB API keys |
| POST | /dashboard/databases/:id/api-keys | Create DB API key |
| DELETE | /dashboard/databases/:id/api-keys/:keyId | Delete DB API key |
| GET | /dashboard/databases/:id/replicas | List replicas |
| POST | /dashboard/databases/:id/replicas | Create replica |
| DELETE | /dashboard/databases/:id/replicas/:replicaId | Delete replica |
| GET | /dashboard/billing | Get balance + tier |
| GET | /api/keys | List user API keys |
| POST | /api/keys | Create user API key |
| DELETE | /api/keys/:id | Revoke user API key |

---

## 8. File Structure

```
podgres-dashboard/
  app/
    app.css                    # Kumo imports + Podgres theme tokens
    root.tsx                   # HTML shell (Geist fonts, data-mode="dark")
    routes.ts                  # Full route map
    lib/
      api.ts                   # API client (fetch to podgres-user Worker)
      auth.ts                  # Session check, redirect helpers
      cn.ts                    # clsx + tailwind-merge
    components/
      layout/
        shell.tsx              # Sidebar + Header wrapper
        sidebar.tsx            # Kumo Sidebar (dark, amber active)
        header.tsx             # Breadcrumbs, balance, user dropdown
      landing/
        hero.tsx               # Animated terminal mock + parallax grid
        features.tsx           # Feature grid with code examples
        pricing.tsx            # Tier cards
        footer.tsx             # Links, brand
      dashboard/
        db-list.tsx            # Database table
        db-create.tsx          # Create form
        db-detail.tsx          # Tab container
        outerbase-embed.tsx    # Outerbase iframe + postMessage
        backups.tsx            # Backup list + PITR
        usage.tsx              # Charts + stats
        api-keys.tsx           # Key management
        replicas.tsx           # Replica management
        query.tsx              # SQL editor + results
      billing/
        balance.tsx            # Balance + top-up
        transactions.tsx       # Payment history
      settings/
        account.tsx            # Profile, keys, sessions, danger zone
      docs/
        docs-ui.tsx            # CodeBlock, InlineCode, Callout, Table
    routes/
      _app.tsx                 # Protected layout (auth guard + shell)
      _auth.tsx                # Auth layout (login, verify, logout)
      _landing.tsx             # Public layout (hero, footer)
      home.tsx                 # Landing page
      login.tsx                # Magic link form
      auth.verify.tsx          # Token verification
      auth.logout.tsx          # Logout
      dashboard.tsx            # DB list
      dashboard.new.tsx        # Create DB
      dashboard.$id.tsx        # DB detail (tabs)
      dashboard.billing.tsx    # Billing
      dashboard.settings.tsx   # Settings
      features.tsx             # Features page
      engine.tsx               # Architecture page
      pricing.tsx              # Pricing page
      docs.tsx                 # Docs hub
      docs.cli.tsx             # CLI reference
      docs.sdk.tsx             # SDK reference
      docs.api.tsx             # API reference
      privacy.tsx              # Privacy policy
      terms.tsx                # Terms of service
  package.json
  vite.config.ts
  wrangler.jsonc
  tsconfig.json
```

---

## 9. Build Phases

| Phase | What | Depends On |
|-------|------|------------|
| 1 | Install deps + theme + shell (Sidebar, Header, routes, auth guard) | podgres-user Worker running |
| 2 | Auth flow (magic link -> session -> protected routes) | Phase 1 |
| 3 | Dashboard: DB list + create + detail (Overview tab) | Phase 2 |
| 4 | Outerbase embed + Query tab | Phase 3 |
| 5 | Backups, Usage, API Keys, Replicas tabs | Phase 3 |
| 6 | Billing + Settings | Phase 3 |
| 7 | Landing page (animated hero, feature grid, pricing) | Phase 1 |
| 8 | Docs (Sidebar nav, CodeHighlighted) | Phase 1 |
| 9 | Polish, deploy to Cloudflare Pages | All |

---

## 10. Reference Designs

### Miiglu/OnFlyt Dashboard (design reference)

- Amber/teal brand, Geist font, rounded-none buttons
- glass-panel cards (solid surface + 1px border)
- Uppercase mono labels (text-[10px] font-bold uppercase tracking-widest)
- Always-dark sidebar (bg-neutral-950)
- Amber underline tabs
- framer-motion throughout
- Button: whileHover={{ scale: 1.02 }}, whileTap={{ scale: 0.98 }}

### Key Files to Reference

| File | Purpose |
|------|---------|
| apps/dashboard/app/app.css | Miiglu design tokens - amber/teal palette, Geist font |
| apps/dashboard/app/components/ui/Button.tsx | Reference button - rounded-none, motion hover/tap |
| apps/dashboard/app/components/shell/Sidebar.tsx | Reference sidebar - always bg-neutral-950 |
| apps/dashboard/app/components/landing/HeroSection.tsx | Reference hero - parallax grid, amber accent blocks |
| apps/dashboard/app/components/docs/DocsUI.tsx | Reference docs components - CodeBlock, InlineCode, Callout, Table |
| podgres/USER_MODULE.md | Dashboard pages, Outerbase Studio spec, API architecture |
| podgres/SPEC.md | WAL CDC, realtime SDK, architecture |
| podgres/PRODUCTION_PHASE_UPDATED.md | Phase 8 (WAL CDC), Phase 9 (CPP), Pipeline Dashboard |
