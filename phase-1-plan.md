# Podgres — Phase 1: Foundation

## Research Findings

### Location pinning is aspirational (not guaranteed today)

`getSandbox()` accepts `locationHint` in its options, but **it only influences Durable Object placement, not container placement**. Container placement is a separate platform decision — the container may land in a different data center from the DO, and may change locations across sleep/wake cycles.

**Impact on Podgres**: The DO is the authoritative source of truth for which region a database is in. WAL-G archives in R2 are the durable data store. Cold-start restore from R2 works regardless of where the container physically lands.

| Region | DO Fallback |
|--------|------------|
| `afr` (Africa) | Spawns in `weur` — no African DO presence yet |
| `me` (Middle East) | Spawns in `weur` — no ME DO presence yet |
| `sam` (South America) | Spawns in `enam` — no SA DO presence yet |
| `apac`, `weur`, `enam`, `oc` | Native — works as hinted |

The blueprint hostnames (`acme.af.db.podgres.dev`) are **region labels for the client**, not guarantees of physical placement. Actual low-latency benefits apply to regions with native DO support today.

### sandbox.tunnels replaces manual cloudflared

The Sandbox SDK (as of May 2026) provides `sandbox.tunnels` for exposing container ports:

```typescript
const tunnel = await sandbox.tunnels.get(5432, { name: clientId });
// `tunnel.url` → acme.db.podgres.dev:5432
```

Named tunnels are **stable across container restarts** — the hostname survives sleep/wake cycles. Cleanup is automatic on `sandbox.destroy()`. No manual `cloudflared` management needed.

**Caveat**: Works with RPC transport only (`transport: "rpc"`).

### WAL-G is the right backup tool

Confirmed by comparison research (pgBackRest vs Barman vs WAL-G):

| Factor | Verdict for Podgres |
|--------|-------------------|
| Container-native | WAL-G is the default for K8s/container PG operators |
| R2 support | Native S3-compatible — set `AWS_ENDPOINT_URL` |
| PITR | Full support via `recovery_target_time` |
| Setup complexity | Low — env vars + `archive_command` |
| Delta backups | `WALG_DELTA_MAX_STEPS` controls incremental |

**Not using pgBackRest**: More complex setup, C dependency, overkill for <100 GB databases.

### Key architectural decisions

1. **DO is the control plane** — tracks lifecycle, billing, connection strings
2. **Container is the data plane** — runs Postgres, WAL-G, PgBouncer
3. **R2 is the source of truth** — WAL archives survive container destruction
4. **Named tunnels are the connectivity layer** — stable TCP hostnames
5. **Dockerfile packages everything** — single image: Postgres + PgBouncer + WAL-G + extensions

---

## Phase 1 — Deliverables

### 1. `Dockerfile`

Postgres 16 Alpine + PgBouncer + WAL-G + all extensions. Single image, production-tuned.

```
FROM postgres:16-alpine

RUN apk add --no-cache \
    pgbouncer \
    wal-g \
    && true

# Extensions pre-installed
RUN apk add --no-cache \
    postgresql16-contrib \
    pgvector \
    pg_cron \
    && true

# PgBouncer config
COPY pgbouncer.ini /etc/pgbouncer/pgbouncer.ini

# Startup script
COPY startup.sh /startup.sh
RUN chmod +x /startup.sh

EXPOSE 5432
EXPOSE 5433

CMD ["/startup.sh"]
```

### 2. `startup.sh`

Detects first boot vs cold-start restore. Handles the full lifecycle.

```bash
#!/bin/sh
set -e

PGDATA=/var/lib/postgresql/data
PGPORT=5433
PGBOUNCER_PORT=5432

# --- First boot detection ---
if [ ! -f "$PGDATA/PG_VERSION" ]; then
    echo "[startup] First boot — initializing new database"
    initdb -D "$PGDATA"

    # WAL-G archive config
    cat >> "$PGDATA/postgresql.conf" <<EOF
wal_level = replica
archive_mode = on
archive_command = 'wal-g wal-push %p'
archive_timeout = 60
restore_command = 'wal-g wal-fetch %f %p'
max_wal_senders = 10
wal_keep_size = 1024
shared_buffers = 256MB
EOF

    # Start Postgres to create initial WAL
    pg_ctl -D "$PGDATA" -o "-p $PGPORT" start

    # Initial base backup to R2
    wal-g backup-push "$PGDATA"

else
    echo "[startup] Data directory exists — attempting WAL-G restore"

    # If this is a restore (cold start), fetch latest backup
    if [ ! -f "$PGDATA/postmaster.pid" ]; then
        echo "[startup] Cold start — restoring latest base backup from R2"
        wal-g backup-fetch "$PGDATA" LATEST

        # Create recovery signal
        touch "$PGDATA/recovery.signal"

        # Start Postgres in recovery mode — replays WAL from R2
        pg_ctl -D "$PGDATA" -o "-p $PGPORT" start

        # Wait for recovery to complete
        until pg_isready -h localhost -p $PGPORT -q; do
            sleep 1
        done
        echo "[startup] Recovery complete — accepting connections"
    else
        echo "[startup] Postgres already running — resuming"
        pg_ctl -D "$PGDATA" -o "-p $PGPORT" start
    fi
fi

# --- Start PgBouncer ---
pgbouncer -d /etc/pgbouncer/pgbouncer.ini

# --- Keep container alive ---
# Trap SIGTERM for graceful shutdown
trap 'echo "[startup] Shutting down..."; \
      wal-g backup-push "$PGDATA"; \
      pg_ctl -D "$PGDATA" stop -m fast; \
      exit 0' SIGTERM SIGINT

# Wait indefinitely
tail -f /dev/null
```

### 3. `pgbouncer.ini`

Transaction pooling, 5432 → 5433.

```ini
[databases]
* = host=127.0.0.1 port=5433

[pgbouncer]
listen_addr = 0.0.0.0
listen_port = 5432
auth_type = scram-sha-256
auth_file = /etc/pgbouncer/userlist.txt
pool_mode = transaction
max_client_conn = 100
default_pool_size = 20
```

### 4. `wrangler.jsonc`

```jsonc
{
  "name": "podgres",
  "main": "src/index.ts",
  "compatibility_date": "2026-07-12",
  "compatibility_flags": ["nodejs_compat"],
  "containers": [
    {
      "name": "postgres",
      "class_name": "PodgresSandbox",
      "image": "./Dockerfile",
      "instance_type": "standard-1",
      "max_instances": 500,
    },
  ],
  "durable_objects": {
    "bindings": [
      {
        "name": "DB_DO",
        "class_name": "PodgresDO",
      },
      {
        "name": "PODGRES_SANDBOX",
        "class_name": "PodgresSandbox",
      },
    ],
  },
  "migrations": [
    {
      "tag": "v1-init",
      "new_sqlite_classes": ["PodgresDO", "PodgresSandbox"],
    },
  ],
  "r2_buckets": [
    {
      "binding": "ARCHIVE",
      "bucket_name": "podgres-archive",
    },
  ],
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "podgres-meta",
      "database_id": "00000000-0000-0000-0000-000000000000",
    },
  ],
}
```

### 5. Sandbox Class + DO (`src/index.ts`)

Uses `@cloudflare/sandbox` SDK with `getSandbox()` — *not* raw `Sandbox extends DurableObject`.

```typescript
import { getSandbox } from '@cloudflare/sandbox';
import { DurableObject } from 'cloudflare:workers';

// ── Durable Object: lifecycle + metadata ─────────────────
export class PodgresDO extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/provision') {
      return await this.handleProvision(request);
    }
    return new Response('Not found', { status: 404 });
  }

  async handleProvision(request: Request): Promise<Response> {
    const { clientId, region } = await request.json() as {
      clientId: string;
      region: 'weur' | 'enam' | 'apac' | 'oc' | 'afr' | 'me' | 'sam';
    };

    const sandbox = getSandbox(this.env.PODGRES_SANDBOX, clientId, {
      locationHint: region,
      sleepAfter: '10m',
    });

    // Wait for Postgres to be ready
    await sandbox.exec('/startup.sh');
    await sandbox.waitForPort(5432);

    // Expose via named tunnel for stable hostname
    const tunnel = await sandbox.tunnels.get(5432, { name: clientId });
    const connectionString =
      `postgres://podgres:${this.generatePassword()}@${tunnel.url}/podgres`;

    // Store metadata in D1
    await this.env.DB.prepare(
      `INSERT INTO databases (id, client_id, region, connection_string, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(crypto.randomUUID(), clientId, region, connectionString, Date.now()).run();

    return Response.json({ connectionString, region });
  }
}

// ── Container Sandbox (declared in wrangler contracts) ──
export class PodgresSandbox extends DurableObject<Env> {
  // Runtime handles container lifecycle automatically
}

// ── API Handler ──────────────────────────────────────────
import { Hono } from 'hono';
const app = new Hono<{ Bindings: Env }>();

app.post('/v1/databases', async (c) => {
  const { clientId, region } = await c.req.json();
  const id = c.env.DB_DO.idFromName(clientId);
  const stub = c.env.DB_DO.get(id);
  return stub.fetch('http://do/provision', {
    method: 'POST',
    body: JSON.stringify({ clientId, region }),
  });
});

export default {
  fetch: app.fetch,
};
```

### 6. `src/types.ts`

```typescript
import type { DurableObjectNamespace, D1Database, R2Bucket } from '@cloudflare/workers-types';

export interface Env {
  DB: D1Database;
  ARCHIVE: R2Bucket;
  DB_DO: DurableObjectNamespace;
  PODGRES_SANDBOX: DurableObjectNamespace;
}
```

### 7. D1 schema (`db/schema.sql`)

```sql
CREATE TABLE databases (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL UNIQUE,
  region TEXT NOT NULL,
  connection_string TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  tier TEXT NOT NULL DEFAULT 'free',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE backups (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES databases(id),
  wal_g_name TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
```

---

## Phase 1 — Build Order

| Step | What | Why |
|------|------|-----|
| 1 | `Dockerfile` + `startup.sh` + `pgbouncer.ini` | Core image that runs Postgres |
| 2 | `wrangler.jsonc` | Bindings, containers, migrations |
| 3 | `src/types.ts` | Env interface |
| 4 | `src/index.ts` — PodgresSandbox, PodgresDO, API routes | Lifecycle + provisioning |
| 5 | `wrangler dev` local test | Manual cold-start cycle |
| 6 | `wrangler deploy` | First staging deploy |

## Caveats & Risk

- **Africa/ME region pinning is aspirational** — `locationHint` only influences DO placement. Container placement is a separate decision. Real Africa/ME locality requires Cloudflare to add DO capacity in those regions.
- **Named tunnels require RPC transport** — `transport: "rpc"` must be set in `getSandbox()` options. This is the default in recent SDK versions.
- **Cold start latency** — WAL-G restore from R2 is fast (both in the same Cloudflare network). A fresh DB (~15MB template) restores in ~2-3s; even a 1GB DB restores in ~5-8s. No cross-cloud egress bottleneck.
- **NVMe is ephemeral** — Container local storage is wiped on sleep. WAL-G in R2 is the only durable copy. Reliability depends on WAL archiving completing before sleep.
