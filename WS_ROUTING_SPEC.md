# Podgres WebSocket Query Router — Engineering Spec

**Status**: Phase 0 + Phase 1 shipped and validated (2026-07-31); WS DDL replication fixed (2026-08-01); Phase 2 next
**Date**: 2026-07-31 (updated 2026-08-01)
**Author**: Miiglu LTD
**Related**: [`REPLICA_SPEC.md`](./REPLICA_SPEC.md) §7 (DDL replication), §13 (Query Routing on Worker), [`PER_REPLICA_QUEUE_SPEC.md`](./PER_REPLICA_QUEUE_SPEC.md), [`BRIDGE_SPEC.md`](./BRIDGE_SPEC.md), [`ORM_CLIENT_SPEC.md`](./ORM_CLIENT_SPEC.md)

---

## 1. Background & Problem Statement

Podgres serves PostgreSQL wire protocol over WebSocket. Today the `/databases/:clientId/ws`
route is an **opaque byte tunnel**: the Worker validates auth via the DO `/prepare-ws`
endpoint, then hands the raw upgrade to `getSandbox().wsConnect(raw, 5434)`, which pumps
PG wire bytes unmodified between the client and the container's `sql-bridge --ws`
(`sql-bridge/main.go:144` `bridgeWS`). Nobody inspects a single byte.

Consequences:

- A client connected to the primary URL sends **every** query (reads and writes) to the
  primary. Read replicas are only usable by manually pointing at
  `/replicas/:replicaId/query` (HTTP only — there is **no** `/ws` route for replicas).
- The `ro` / `wo` / `rw` modes defined in `REPLICA_SPEC.md` §13 cannot work, because the
  tunnel cannot observe the connection's startup `options`, nor classify individual
  queries.

This spec defines a **PG-protocol-aware query router** that terminates the client
WebSocket, reads the connection's startup options, classifies each query, and routes it to
the primary or the best replica — implementing `REPLICA_SPEC.md` §13 faithfully.

---

## 2. Research: Industry Patterns

Before designing, we researched how production systems solve the same problem. Sources in
§15.

### 2.1 Neon — connection-level routing, framework-side load balancing

- Neon's proxy routes at the **connection level** (Neon RFC 016): it authenticates the
  connection and routes it to an endpoint chosen from the connection URL/SNI (`branch`,
  `timestamp`, `lsn`, `read-replica` options). One connection = one compute; the proxy
  does **not** split individual queries.
- Read/write splitting is pushed to the **application framework**: Prisma
  `@prisma/extension-read-replicas`, Drizzle `withReplicas()`, Laravel read/write config,
  Django `DATABASE_ROUTERS`. Each framework opens separate connections to a replica
  connection string and a primary connection string.
- Cross-region replicas require a separate project + logical replication.

### 2.2 Supabase Supavisor — pooler only

- Supavisor is a cloud-native connection pooler (transaction mode). As of the research
  date, **load balancing across read replicas is explicitly "future work"** in its README.
  It pools connections; it does not classify or split queries.

### 2.3 pgpool-II — the only full transparent query router

pgpool-II is the reference for transparent per-query read/write splitting over the PG
wire protocol. Its production rules (pgpool-II 4.7 docs, §5.8) are the industry baseline
we adopt:

- **Load balancing node** is chosen at session start by default;
  `statement_level_load_balance = on` opts into per-query selection.
- **A query is eligible for a standby only if ALL hold**: not inside an explicit
  transaction (unless no write has occurred yet and not `SERIALIZABLE`); not `SELECT INTO`;
  not `SELECT ... FOR UPDATE/SHARE`; begins with `SELECT`/`COPY TO STDOUT`/`EXPLAIN`;
  touches no temp tables, no unlogged tables, no system catalogs; and replication delay is
  under `delay_threshold`.
- **Primary-only**: `INSERT`/`UPDATE`/`DELETE`/`COPY FROM`/`TRUNCATE`/`CREATE`/`DROP`/
  `ALTER`/`COMMENT`, `SELECT FOR UPDATE/SHARE`, `SERIALIZABLE` transactions, `LOCK`,
  `DECLARE`/`FETCH`/`CLOSE`, `SHOW`, `BEGIN READ WRITE`, `SET transaction_read_only=off`,
  two-phase commit, `LISTEN`/`UNLISTEN`/`NOTIFY`, `VACUUM`, sequence functions
  (`nextval`/`setval`/`lastval`/`currval`), large objects, and **multi-statement queries**.
- **Mirrored to both primary and load-balance node**: `SET`, `DISCARD`,
  `DEALLOCATE ALL`, `SAVEPOINT`/`RELEASE SAVEPOINT`, `BEGIN`. Session-mutating commands
  must reach both backends so session state does not diverge.
- **Write-then-read safety** via `disable_load_balance_on_write`: default `transaction`
  (after a write inside an explicit transaction, subsequent reads stay on primary until the
  transaction ends); other modes: `trans_transaction`, `always`,
  `dml_adaptive` (track which tables were written; only block reads of those tables).
- **Prepared statements (extended protocol)**: `Parse`/`Bind`/`Describe`/`Execute` for a
  query all go to the same node. If a `SELECT` was parsed on a standby and a subsequent
  `DML` appears, pgpool **re-parses the `SELECT` on the primary** before executing it there.
- Classification can be refined with `read_only_function_list` /
  `write_function_list` (or function volatility) and `primary_routing_query_pattern_list`.

### 2.4 Cloudflare-native constraint and opportunity

- Container DOs cannot accept inbound TCP from other containers (`REPLICA_SPEC.md` §2), so
  any cross-container data path must pass through the Worker. The Worker *can* fetch any
  DO and *can* tunnel to any container via the Sandbox SDK's `wsConnect`.
- Durable Objects natively terminate WebSockets: a DO can return `101` with a client
  socket, hold it, and open **outbound** WebSocket legs to other DOs. The Hibernation API
  plus `serializeAttachment`/`deserializeAttachment` persist per-connection state across
  eviction; outgoing WebSockets keep the DO alive (up to 15 min per connection).
- Cloudflare guidance: batch multiple logical messages per WebSocket frame to reduce
  context-switch overhead.

### 2.5 Synthesized best pattern for Podgres

| Concern | Neon | Supavisor | pgpool-II | **Podgres (this spec)** |
|---|---|---|---|---|
| Same-URL per-query routing | No | No | Yes | **Yes (rw mode)** |
| Connection-level target selection | Yes | Yes (endpoints) | Yes | **Yes (ro/wo modes)** |
| Read/write split location | App framework | n/a | Proxy | **Router DO** |
| Multi-replica load balancing | App framework | Future | Yes | **Yes (round-robin + region + lag)** |
| Transaction/session pinning | n/a (1 conn = 1 target) | n/a | Yes | **Yes** |
| Write-then-read safety | App framework | n/a | Yes | **Yes (window + tx pinning)** |
| LSN-consistent reads | Per-connection (lsn option) | n/a | `delay_threshold` | **Yes (min_lsn opt-in)** |
| Prepared statements | n/a | n/a | Re-parse on switch | **Ownership + re-parse** |

**Decision**: build a **Router DO** that terminates the client WebSocket, opens one or two
outbound WebSocket legs to the primary/replica containers via the existing Sandbox
`wsConnect` mechanism, and performs **connection-level routing for `ro`/`wo`** and
**per-query routing for `rw`** using pgpool-II's rule set. This is the only pattern that
satisfies `REPLICA_SPEC.md` §13 ("same URL for reads and writes") and gives us transparent
multi-replica load balancing — something Neon pushes to the app framework and Supabase has
not shipped.

---

## 3. Architecture

```
Client (@podgres/pg / any pg-wire client over WS)
  │  Authorization: Bearer <apiKey>
  ▼
Worker GET /databases/:clientId/ws  ──►  Router DO  (idFromName(clientId))
  │  validates client auth via primary DO /auth (existing endpoint)
  │  parses PG startup message → mode (rw|ro|wo), min_lsn
  │
  ├─► Leg A: outbound WS → primary container :5434 (sql-bridge --ws → PG rw)
  │        via getSandbox(primaryNs, clientId).wsConnect(...)
  │
  └─► Leg B (rw/ro only): outbound WS → replica container :5434 (sql-bridge --ws → PG ro)
           via getSandbox(replicaNs, replicaId).wsConnect(...)
```

- One **Router DO instance per client** (`idFromName(clientId)`), matching the existing
  per-client container DO model. All of a client's connections funnel through the same
  instance, enabling cross-connection round-robin and shared replica-state cache.
- The Router DO is **stateless across connections**: per-connection state lives on the
  connection (or a `serializeAttachment` for hibernation); replica topology is fetched
  from the primary DO's in-memory `/replica-cache` (extended in §7.6) and refreshed on a
  timer.
- **Backward-compatible escape hatch**: if the Router DO is unavailable or errors during
  establishment, fall back to today's direct `wsConnect` tunnel to the primary (identical
  behavior to today). Rollout is therefore non-disruptive.

### 3.1 Why a DO and not the plain Worker

- Workers cannot reliably hold per-connection state or long-lived sockets; DOs can.
- DOs natively accept WebSockets (`Response { status: 101, webSocket }`) and can open
  outbound WebSocket legs to other DOs — both ends of the proxy in one stateful place.
- `idFromName(clientId)` gives a single coordinator per database for cross-connection
  selection (round-robin, shared lag cache, future cross-connection read-your-writes).
- DOs *do not* make the protocol work trivial (framing, prepared-statement ownership,
  handshake synthesis remain the same work) — they solve where state lives, which is the
  necessary precondition.

---

## 4. Connection Establishment

### 4.1 Upgrade flow

1. Client opens `GET /databases/:clientId/ws` with `Authorization: Bearer <apiKey>` and
   `Upgrade: websocket` (unchanged from today).
2. The Worker route validates the upgrade header, then forwards the request to
   `PODGRES_ROUTER.get(idFromName(clientId)).fetch(request)`.
3. The Router DO:
   a. Authenticates the client against the **primary** DO `/prepare-ws` endpoint (also
      ensures the WS bridge is up). `/auth` is equivalent but adds an extra exec round-trip;
      `/prepare-ws` is the same auth validated in `PodgresSandbox` plus a readiness probe, so
      it doubles as the leg precondition.
   b. Accepts the client socket (`WebSocketPair`, return `101`).
   c. Reads the first client message = the PG **startup message**, parses it (§4.2).
   d. Establishes backend leg(s) (§4.4).
   e. Runs the routing loop (§8).

> Validate in the Worker, not the DO, to avoid billing invalid upgrades (Cloudflare
> guidance). The Worker already checks the route + upgrade header; keep it that way.
>
> **Fallback contract (as built)**: the Worker falls back to the direct tunnel on **any**
> non-`101` response from the Router DO, not just explicit 5xx. The Router DO returns the
> primary DO's status verbatim when `/prepare-ws` fails (e.g. cold container → 500), so the
> fallback must not special-case status codes. Verified in production: a cold-start 500 from
> the router correctly fell back to the direct tunnel.

### 4.2 Startup message parsing

PG protocol: `int32 length, int32 protocol (196608 for 3.0), then NUL-terminated
key=value pairs`. Parse defensively (length-bounded; tolerate unknown keys; unknown
protocol → treat as rw).

```
user, database, application_name, options, ...
```

The **`options`** parameter carries `-c name=value` flags separated by spaces.

### 4.3 Mode detection

| Mode | Detection | Fallback target when leg unavailable |
|---|---|---|
| `ro` | `options` contains `-c default_transaction_read_only=on` (standard PG GUC, per `REPLICA_SPEC.md` §13.2 `?options=-c%20read-only`) | close with error `57000` — explicit read-only intent must not silently hit primary |
| `wo` | `options` contains `-c podgres.write_only=on` (custom GUC) | primary (always available) |
| `rw` | default (no read-only flag) | primary, then retry replica on next read |
| `min_lsn` | `options` contains `-c podgres.min_lsn=0/XXXX` | see §7.4 |

Also accept a `?mode=` query parameter on the `/ws` URL as an override for clients that
cannot set startup options (our `@podgres/pg` can pass `options` natively via node-postgres,
so this is a convenience, not the primary path).

### 4.4 Backend legs (handshake synthesis)

- **Primary leg**: open first. Replay the original startup message bytes. **Relay the
  primary's handshake** (`AuthenticationOk`, `ParameterStatus*`, `BackendKeyData`,
  `ReadyForQuery`) to the client immediately so connect latency is unchanged.
- **As built**: the leg is opened (and `prepare-ws` auth'd) **before** the client socket is
  accepted, so establishment errors surface as a 5xx (and the Worker falls back) instead of
  a broken 101. The startup bytes are replayed to the leg as they arrive from the client —
  no byte rewriting — so the leg's handshake is a faithful copy.
- **Replica leg** (`rw`/`ro`): open lazily / in parallel (do not block the client). Replay
  the same startup bytes. **Swallow** the replica's handshake — the client has already seen
  the primary's. Replicas were provisioned with the primary's API keys
  (`databases.ts:489`), so the same `Bearer` token works on the replica container.
- Reuse existing helpers: `getSandboxStub`, `getSandboxNamespace`, `getSandbox().wsConnect`.
  The Router DO calls the target DO's `/prepare-ws` (ensures the WS bridge is up) then
  `wsConnect` — exactly what `databases.ts:203` does today.
- Legs are **lazily connected and idle-held**: an idle leg keeps its container bridge warm
  (matching paid-tier replica behavior, `REPLICA_SPEC.md` §11.1).

---

## 5. Modes

`REPLICA_SPEC.md` §13.2, mapped onto the router:

| Mode | Connection string | Router behavior |
|---|---|---|
| `rw` | `postgresql://apiKey@podgres.../test` (default) | Per-query split: reads → best replica, writes/DDL/transactions → primary (§6) |
| `ro` | `...?options=-c%20default_transaction_read_only=on` | Whole connection pinned to best replica; writes rejected by replica PG (`default_transaction_read_only = on` in replica `postgresql.conf`, `PodgresSandbox.ts:148`) |
| `wo` | `...?options=-c%20podgres.write_only=on` | Whole connection pinned to primary; no routing |

- `ro` and `wo` are **connection-level** routing: choose one leg, then **raw byte relay**
  (no message parsing beyond the startup message). ~50 lines; ships first.
- `rw` requires the full multiplexer (§6–§8).

---

## 6. Routing Decision Engine

### 6.1 Request-unit framing

PG messages are `1-byte type + int32 length + payload`. The client sends message
*groups* that form one logical request. The router buffers client messages and flushes a
**request unit** to exactly one backend:

- **Simple protocol**: a `Query ('Q')` message is a complete unit.
- **Extended protocol**: `Parse/Describe/Bind/Execute` ... terminated by `Sync ('S')`
  form one unit. Flush the whole unit to one backend.
- **Standalone messages** (`Close 'C'`, `Flush 'H'`, `Terminate 'X'`, `Describe 'D'`
  without a pending Parse): send to the current pinned target (primary unless pinned to a
  replica leg).

The unit's SQL is extracted from the `Q` message, or the `Parse` (`P`) message's statement
text (position 5: `int32 len(stmt name) + stmt name + len(SQL) + SQL + ...`).

### 6.2 Classification rules (pgpool-derived baseline)

`classifyQuery` (`src/metrics.ts:42`) is the seed; the router **extends** it because
statement text alone is insufficient for correctness. Rules apply to the unit's SQL:

**→ PRIMARY (write / unsafe-on-standby):**
- `INSERT`, `UPDATE`, `DELETE`, `COPY FROM`, `TRUNCATE`, `MERGE`
- `CREATE`, `ALTER`, `DROP`, `COMMENT`, `GRANT`, `REVOKE` (DDL — also replicated to the
  replicas by the router itself, §6.9, mirroring the REST `handleQuery` path from
  `PER_REPLICA_QUEUE_SPEC.md` §1.2)
- `SELECT ... FOR UPDATE | FOR SHARE`
- `SELECT INTO`
- Multi-statement units (multiple `;`-separated statements)
- Sequence access: `nextval`, `setval`, `lastval`, `currval`
- Volatile-function reads (`now()`-adjacent semantics require function volatility or
  `write_function_list`; default: treat `nextval`-family + known DDL-triggering functions
  as writes)
- `LOCK`, `DECLARE`/`FETCH`/`CLOSE`, `VACUUM`, `ANALYZE` (rare via client — primary)
- `LISTEN`, `UNLISTEN`, `NOTIFY`
- Two-phase commit: `PREPARE TRANSACTION`, `COMMIT PREPARED`, `ROLLBACK PREPARED`
- Any query touching **temp tables**, **unlogged tables**, or **system catalogs**
  (`pg_catalog`, `information_schema`) when the replica is a WAL-applied logical replica
  (temp tables are not replicated by definition; catalog staleness is possible)
- Explicit transaction content: the first write inside a transaction pins the rest (§6.6)

**→ REPLICA-ELIGIBLE (safe to offload):**
- Plain `SELECT` (not matching any primary rule above)
- `EXPLAIN`, `EXPLAIN ANALYZE SELECT` (read-only)
- `COPY TO STDOUT`

**→ MIRRORED TO BOTH LEGS (session-mutating):**
- `SET`, `RESET`, `DISCARD`, `DEALLOCATE ALL`, `SAVEPOINT`, `RELEASE SAVEPOINT`
- `BEGIN`/`START TRANSACTION` (see §6.6)
- pgpool mirrors these because session GUCs must not diverge between the backend that
  serves reads and the backend that serves writes. Example: `SET search_path='app'`
  routed to the replica, then an `INSERT` to the primary without `search_path` → wrong
  target schema.

**→ PRIMARY: `SHOW`** (session/system state — pgpool lists it primary-first; a
`SHOW` of a session GUC must reflect the backend that writes will use).

### 6.3 Mode-specific routing matrix

```
route(unit, mode, session):
  if mode == 'ro':            return REPLICA
  if mode == 'wo':            return PRIMARY
  # rw
  if session.pinnedToPrimary: return PRIMARY        # in-tx or post-write window
  if unit.opensTransaction:   return PRIMARY        # BEGIN/START → pin session
  if unit.closesTransaction:  return PRIMARY        # COMMIT/ROLLBACK execute where tx lives
  if unit.isDDL:              return PRIMARY
  if unit.isWrite:            return PRIMARY; session.lastWriteAt = now
  if unit.isSessionMutating:  return PRIMARY (and mirror to replica leg if replica pinned)
  if unit.isRead:             return selectReplica() ?? PRIMARY   # §7
```

This mirrors `REPLICA_SPEC.md` §13.1's `routeQuery` exactly, extended with the
session-state cases the spec assumes but does not spell out.

### 6.4 Session state model

Per connection (in-memory on the Router DO; optionally `serializeAttachment` for
hibernation):

```
SessionState {
  mode: 'rw' | 'ro' | 'wo'
  minLsn: Lsn | null
  inTransaction: bool            // BEGIN seen, COMMIT/ROLLBACK not yet
  txnSawWrite: bool              // a write occurred inside current transaction
  lastWriteAt: number            // epoch ms of most recent write (any transaction)
  prepared: Map<stmtName, 'primary' | 'replica'>   // which leg owns each statement
  lastUnnamedTarget: 'primary' | 'replica'         // ownership of the "" statement
  pinnedTarget: 'primary' | 'replica'              // where the next unit must go
  roundRobinIdx: number          // shared across connections, DO-level
}
```

Rules:
- `BEGIN`/`START TRANSACTION` → `inTransaction = true`, `pinnedTarget = primary`.
- Any write unit → `txnSawWrite = true`, `lastWriteAt = now`.
- `COMMIT`/`ROLLBACK`/`END`/`ABORT` → `inTransaction = false`, `txnSawWrite = false`,
  `pinnedTarget = null`.
- The **read-after-write window** (§6.5) applies *outside* explicit transactions as well.

### 6.5 Read-after-write window (`REPLICA_SPEC.md` §13.3)

- Configurable `RW_SAFETY_WINDOW_MS` (default **1000**).
- If `now - lastWriteAt < window`, reads route to **primary**.
- Inside an explicit transaction after a write (`txnSawWrite`), reads stay on primary until
  the transaction closes (pgpool's `disable_load_balance_on_write = transaction`, the
  default and recommended setting).
- This gives write-then-read consistency on the same connection with a bounded window,
  matching the spec's "prevents users from seeing stale data immediately after their own
  writes."

### 6.6 Transactions go to primary

Per `REPLICA_SPEC.md` §13.1 (`if (inTransaction(sql)) return Target.Primary`), the whole
explicit transaction is pinned to primary. Rationale: correctness first; the replica
offload win is the vast majority of traffic, which is autocommit reads. (pgpool offers
read-transactions-on-standby as an optimization; we do **not** adopt it in Phase 1 — see
§14 Open Questions.)

### 6.7 Prepared statement ownership (extended protocol)

The classic gotcha (pgpool documents it; supavisor/pgpool both manage it):

- Track `prepared: Map<stmtName, leg>` from each `Parse`.
- `Bind`/`Describe`/`Execute` reference a statement **by name** — route them to the leg
  that parsed it (they carry no SQL).
- The **unnamed statement** (`""`) is reused/overwritten by the client: remember
  `lastUnnamedTarget`. A new `Parse("")` overwrites ownership.
- **Re-parse on target switch** (pgpool behavior): if a read unit is pinned to primary
  (post-write window / in-tx) but the prepared statement was parsed on the replica leg, the
  Router DO issues a fresh `Parse` (same name + stored SQL) on the primary leg, then
  `Bind`/`Execute` there. The Router DO must retain the SQL of every prepared statement it
  has seen (small; bounded LRU).
- This is the primary correctness risk in the whole design and must be covered by dedicated
  tests (§13).

### 6.8 Session-mutating commands must reach both legs

`SET`/`DISCARD`/`RESET`/`DEALLOCATE ALL`/`SAVEPOINT` are routed to **primary** and, when a
replica leg is in use for this connection, **mirrored** to the replica leg. Both legs'
responses for the mirrored command are swallowed except the primary's, which is relayed to
the client. Without this, session GUCs diverge between the read backend and the write
backend — the #2 correctness risk after prepared statements.

### 6.9 DDL replication over WS (shipped 2026-08-01)

**Discovery (from live testing against `router-dbg-1785505572` + its replica):** schema DDL
issued over the WebSocket transport **never reached replicas** — `CREATE TABLE` via WS
followed by a replica read returned `42P01`, while the identical `CREATE TABLE` via REST
`/v1/databases/:id/query` replicated fine. Root cause: DDL interception lived **only** in
`PodgresSandbox.handleQuery` (REST); the WAL stream cannot carry DDL because the wal-agent
decoder emits DML change types only (`INSERT`/`UPDATE`/`DELETE`/`TRUNCATE`,
`wal-agent/internal/decoder/decoder.go:13`), and the WS tunnel observed no bytes at all.

**Fix (fire-and-forget, never alters the byte relay):**
- The Router DO runs a `QueryInspector` (`src/do/pgProtocol.ts`) over client→primary traffic
  (`ro` legs skipped — their DDL always fails at the read-only replica, so replicating it
  would be wrong). It buffers and decodes simple-protocol `Query ('Q')` and extended-protocol
  `Parse ('P')` messages — same framing as §6.1 — and self-disables permanently on any
  malformed byte sequence so the relay can never be corrupted.
- On a statement matching `DDL_PATTERN` (`/^\s*(CREATE|ALTER|DROP|TRUNCATE|COMMENT|GRANT|REVOKE)\b/i`),
  the router fires `replicateDdl()` via `this.ctx.waitUntil` (fire-and-forget; the request
  never waits on it, and a failure is logged, not thrown).
- `replicateDdl()` / `sendDdlToReplicas()` / `loadActiveReplicas()` live in
  **`src/replication.ts`**, extracted verbatim from `handleQuery` so REST and WS share one
  DDL path: per-replica queue via `sendQueueMessage` when the replica has one, else legacy
  `WAL_EVENTS_QUEUE` fallback. `PodgresSandbox.handleQuery` was refactored to call the same
  helper (behavior unchanged).
- Log prefix `[ddl-replicate]`, identical to the REST path, so `wrangler tail`/logs can't
  tell the transports apart.

**Latent bug found and fixed in the same change:** `StartupParser` previously **dropped**
leftover bytes when an `SSLRequest` and the startup message were coalesced into one frame
(consumed the SSL message, reset its buffer, lost the startup) → the router would never
detect the mode and the connection would hang undetected. It now preserves trailing bytes
and tracks `consumed` so the inspector is only ever fed post-startup traffic.

---

## 7. Multi-Replica Selection

Multiple replicas per database (`replicas` table, `region` column) are the point of read
scaling. Per read unit (and per connection for `ro`), select one replica:

### 7.1 Candidate eligibility

A replica is eligible iff all hold:
- `status == 'active'` (not `lagging`/`broken`/`catchup`/`provisioning`/`deleted`) —
  `REPLICA_SPEC.md` §10 states: `active → lagging` at lag > 10s or 100MB.
- `appliedLsn` within `LAG_THRESHOLD_MS`/`LAG_THRESHOLD_BYTES` of primary (defaults 2s /
  64MB; stricter than the `lagging` state so we never serve far-behind data).
- If `min_lsn` set: `appliedLsn >= min_lsn`.

### 7.2 Region affinity

- The Worker route attaches the client's region (from `cf-ray` colo / `cf-ipcountry`
  header) to the Router DO request.
- Prefer eligible replicas in that region (lowest network latency — the product promise of
  `REPLICA_SPEC.md` §1). Fall back to any region if none eligible there.

### 7.3 Load spreading

- Round-robin across the eligible set (DO-level `roundRobinIdx` shared across connections
  of the same client). Optionally least-lag-first when lag is skewed.
- pgpool's `statement_level_load_balance = on` is our model: select per query, not per
  session.

### 7.4 `min_lsn` opt-in (`REPLICA_SPEC.md` §13.4)

- If the unit has `min_lsn` (from connection options) and the selected replica's
  `appliedLsn < min_lsn`: **wait briefly** (bounded, e.g. 250 ms, polled) for catch-up,
  else route to primary. Never block indefinitely — degrade to primary.

### 7.5 No healthy replica / no replicas

- Fall back to **primary**. Never serve stale or broken-replica data. This is the
  durability-first principle (`REPLICA_SPEC.md` §3) applied to reads.
- `ro` mode with no eligible replica: **fail the connection** (`57000`) — read-only intent
  must not silently become primary traffic.

### 7.6 Replica state in the primary DO cache (extension)

`replicaCache` (`PodgresSandbox.ts:188`) currently holds
`{replicaId, queueId, queueName, tier}`. Extend to:
`{replicaId, region, tier, status, appliedLsn, receivedLsn, lagMs, updatedAt}`.

- Refreshed on: replica provision/deprovision (existing `/replica-cache/add|remove`),
  each WAL replay commit that updates `replicaState`, and a periodic alarm (e.g. 5s) on the
  primary DO.
- The Router DO reads this cache via the existing `GET /replica-cache` RPC — in-memory,
  no D1 on the decision path (same zero-I/O principle as the WAL routing fix).

---

## 8. Message Multiplexing

### 8.1 Framing

- Buffer incoming client WebSocket frames into a byte stream; split on
  `int32 length` boundaries. PG message = `type(1) + length(4) + payload(length-4)`.
- Accumulate until a complete request unit is available (§6.1); classify; route.

> **Blob trap (as built — Phase 0 root cause)**: on a Durable Object's `WebSocketPair`
> `server` socket, binary client messages arrive as a **`Blob`**, not `ArrayBuffer`
> (observed empirically; `typeof event.data === 'object'`, `instanceof Blob === true`). The
> container proxy in the Sandbox SDK handles this explicitly
> (`event.data instanceof Blob ? await event.data.arrayBuffer() : event.data`), and so must
> every relay hop. `new Uint8Array(blob)` silently yields an **empty** buffer, which
> produced the Phase 0 symptom "leg open but nothing relayed" (the empty startup reached
> the bridge, PG never replied, no `mode=` log). Fix: a `toBytes()` normalizer handling
> `Blob` (via `await data.arrayBuffer()`), `string`, `ArrayBuffer`, and typed arrays, applied
> on **both** message directions. The handler must be `async` to await the Blob decode.

### 8.2 Correlation — one outstanding request

- The client is sequential: at most one request unit in flight. Route a unit to one leg;
  mark that leg **active**; relay that leg's messages to the client until its
  `ReadyForQuery ('Z')` for the unit arrives; then clear active.
- Messages arriving from the **inactive** leg outside a request are **forwarded** to the
  client only for legitimate async cases (server notices, `NOTIFY`, and mirrored-command
  responses are swallowed per §6.8). Everything else from an inactive leg indicates a
  protocol divergence → close the connection as broken (§9).
- This "one outstanding request, active-leg relay" model is exactly how a stateful PG
  frontend behaves and avoids response-interleaving bugs entirely.

### 8.3 Handshake filtering

- Replica leg handshake messages (`AuthenticationOk`, `ParameterStatus`, `BackendKeyData`,
  `ReadyForQuery`) are **suppressed** (client already saw the primary's).
- After a `SET` mirror (§6.8), the replica's `ParameterStatus` echo is suppressed; the
  primary's is relayed.

### 8.4 Backpressure

- If a leg's outbound buffer grows (slow container), stop reading from the client and/or
  that leg rather than unboundedly buffering (bounded queue per leg, e.g. 4 MB, then close
  with `1011`). Cloudflare guidance: batch frames; prefer fewer, larger sends.

---

## 9. Failure Scenarios

| Scenario | Router behavior |
|---|---|
| Client auth fails (primary `/auth` rejects) | close `4001` (as today) |
| No `Upgrade` header / not a WS request | `426` (as today) |
| Startup message malformed / unparseable | close `4000`, log; do not fall back silently |
| Primary leg fails to establish | close `1011`; client retries (our `socket.ts:81` has backoff) |
| Replica leg fails to establish (`rw`) | continue primary-only for this connection; mark replica unhealthy for N s |
| Replica leg drops mid-connection (`rw`) | pin to primary for the remainder; log; replica marked unhealthy |
| `ro` with no eligible replica | reject connection `57000` |
| Protocol divergence (inactive leg sends a response that isn't a notice) | close `1011` as broken; alert |
| Prepared statement SQL evicted from LRU, then re-parse needed | degrade: send the unit to primary only if the SQL is retained; else close (should not happen — LRU sized to session) |
| Router DO eviction/hibernation with live legs | outbound legs keep the DO alive ≤15 min; on eviction the client WS drops and reconnects (acceptable; matches container cold-start behavior) |
| Deploy / DO restart | all WS drop; clients reconnect (Cloudflare documented behavior) |
| Primary promoted to replica / failover | Router fetches topology from primary DO cache; existing failover flow (`REPLICA_SPEC.md` §12) updates it |

---

## 10. Observability

- Metrics per unit (Analytics Engine, reusing the `METRICS` dataset or a new `podgres_router`
  dataset): mode, classification result, target leg, durationMs, replica chosen, fallback
  reasons (`no_replica`, `lagging`, `min_lsn_wait`, `write_window`).
- DO-level counters: active connections, legs open, units routed to primary/replica,
  prepared re-parses, protocol-divergence closes.
- Log lines with `[router]` prefix (consistent with `[wal-ingest]`/`[ddl-replicate]`).
- Status endpoint `GET /v1/databases/:clientId/router/status` on the Router DO: mode
  distribution, replica eligibility snapshot, per-leg health.

---

## 11. Backward Compatibility & Rollout

1. **Slice 0 (no-op shim)**: `/ws` route forwards to the Router DO; Router DO performs
   auth + startup parse, then raw-relays to **primary only** for all modes. Byte-identical
   behavior to today, but the plumbing (DO binding, migration, tunnel-to-container from a
   DO) is proven. **Shipped and validated 2026-07-31.**
2. **Slice 1 (`ro`/`wo`)**: connection-level routing; raw relay to replica/primary.
   Verifiable in e2e: `ro` connection reads replica data; `wo` reads primary data.
3. **Slice 2 (`rw`)**: the multiplexer (§6–§8). Flag-gated (env `ROUTER_RW_ENABLED`) so it
   can be disabled instantly.
4. Legacy replicas without per-replica queues remain unaffected — routing is orthogonal to
   WAL delivery.

Rollback = return `/ws` to today's `wsConnect` direct tunnel (one-line route change), or
set `ROUTER_ENABLED` ≠ `"true"` (the current gate).

---

## 12. Implementation Phases

### Phase 0: Plumbing
- [x] Add `PODGRES_ROUTER` DO binding + migration (`wrangler.jsonc` → `v3-router`)
- [x] `PodgresRouterDO` skeleton: accept upgrade, auth via primary `/prepare-ws` (validates
      the API key like `/auth`, and also ensures the WS bridge is up), return 101
- [x] Change `/databases/:clientId/ws` to forward through the Router DO (fallback to
      direct tunnel on any non-101 — not only 502; cold-start 500s must also fall back)
- [x] Startup-message parser (`options`, `user`, `database`, `min_lsn`) — `src/do/pgProtocol.ts`
      (pure module; `test/pgProtocol.test.ts` — 23 unit checks, run via `npx tsx`)
- [x] Raw-relay loop to a single leg (primary) — behavior identical to today

> **Phase 0 shipped 2026-07-31 and validated end-to-end.**
>
> - Router gated by env `ROUTER_ENABLED` (default off); set `"true"` in `wrangler.jsonc`
>   `[vars]` while iterating.
> - **Root cause fixed**: DO `WebSocketPair` `server` delivers binary as `Blob` (see §8.1);
>   the `toBytes()` normalizer fixed the "leg open but nothing relayed" failure. After the
>   fix, a raw PG startup through the router returned `AuthenticationOk` + `ParameterStatus`
>   and the connection stayed open — both relay directions verified.
> - **Cold start**: the container flaps (stop → pgBackRest restore → start, ~5s) on DO
>   eviction, so the first connection often hits a 500 → the fallback to the direct tunnel
>   covers it, then a retry succeeds. This is a pre-existing container-lifecycle issue,
>   independent of the router.
> - The direct tunnel and the router now both work; drizzle + prisma demos connect and run
>   through the router path (`mode=` log appears on startup parse).

### Phase 1: Connection-level modes
- [x] Mode detection (`ro`/`wo` from `options` + `?mode=` override)
- [x] `wo`: primary leg, raw relay
- [x] `ro`: replica leg via `/replica-cache` selection + replica `wsConnect`; reject with
      `57000` when no eligible replica
- [x] e2e: `ro` connection returns replica data; `wo` returns primary; mode detection unit
      tests

> **Phase 1 shipped 2026-07-31 and validated end-to-end.**
>
> - Unit: `applyModeOverride` + `encodePgError` added to `pgProtocol.ts`; `test/pgProtocol.test.ts`
>   now 35 checks, all passing (`npx tsx test/pgProtocol.test.ts`).
> - Router DO restructured for lazy leg selection: the client socket is accepted first, the
>   startup message is parsed (mode detection + `?mode=` override), then exactly one leg opens —
>   `wo`/`rw` → primary (raw relay, unchanged), `ro` → replica via the primary's
>   `/replica-cache` (D1 `status='active'` fallback). Pending startup bytes flush to the leg
>   once it opens; a single in-flight promise guards concurrent message events.
> - Verified live against `router-dbg-1785505572` (starter) + replica `rep_router-dbg-17855_ms9iktf5`:
>   - `rw`/`wo` connections → `SHOW default_transaction_read_only` = `off` (primary)
>   - `ro` connection → `on` (replica); `INSERT` on `ro` rejected `25006` (replica PG
>     `default_transaction_read_only = on`, `PodgresSandbox.ts:148`)
>   - `INSERT` via `rw`/`wo` wrote to the primary; after WAL catch-up the `ro` connection
>     returned the replicated rows (DDL also replicated: `users`/`posts` present on replica)
>   - `ro` with the replica container cold-starting → `57000` (spec-correct — never silently
>     route read-only intent to primary); retry after warm-up succeeds
> - Known hardening (Phase 3): on `ro`, a *provisioned but cold* replica is rejected instead
>   of retried — add a bounded retry in `openLeg` for `prepare-ws`/`wsConnect` failures that
>   are distinct from "no eligible replica".

### Phase 1.5: DDL replication over WS (shipped 2026-08-01)
- [x] `QueryInspector` in `pgProtocol.ts`: buffered, self-disabling decoder for post-startup
      `Q`/`P` messages (reuses §6.1 framing); unit-covered in `test/pgProtocol.test.ts`
- [x] Shared DDL helpers in `src/replication.ts` (`DDL_PATTERN`, `loadActiveReplicas`,
      `sendDdlToReplicas`, `replicateDdl`) extracted from `handleQuery`
- [x] Router DO observes client→primary traffic and fire-and-forget replicates DDL
      (`ro` legs skipped; relay never altered)
- [x] `StartupParser` preserves leftover bytes after a skipped `SSLRequest` (coalesced-frame
      fix) and tracks `consumed`

> **Why**: live testing found WS-issued `CREATE TABLE` never reached replicas (`42P01` on
> replica read) while REST did — DDL interception existed only in `handleQuery`. See §6.9.

### Phase 2: `rw` multiplexer
- [ ] Request-unit framing (§6.1) + SQL extraction (`Q`/`P`)
- [ ] Extended classifier (§6.2) — safe-standby rules, write functions, FOR UPDATE/SHARE,
      temp/unlogged/catalogs
- [ ] Session state + transaction pinning + read-after-write window (§6.4–§6.6)
- [ ] Prepared-statement ownership + re-parse (§6.7)
- [ ] `SET`/session-command mirroring (§6.8)
- [ ] Handshake synthesis + replica handshake suppression (§8.3)
- [ ] Active-leg response relay + divergence detection (§8.2, §9)
- [ ] Multi-replica selection (§7) incl. region affinity + round-robin + `min_lsn`
- [ ] Replica cache extension (§7.6) on primary DO

### Phase 3: Hardening
- [ ] Backpressure + bounded buffers (§8.4)
- [ ] Metrics + status endpoint (§10)
- [ ] Failure-injection tests (§13)
- [ ] Flag-gate `ROUTER_RW_ENABLED`; load test (reuse 500-row batch pattern)

---

## 13. Testing Plan

- **Unit (worker/DO tests)**: startup parse, mode detection, classifier table, session
  state transitions (BEGIN/write/COMMIT), read-after-write window, prepared-statement
  ownership/re-parse, replica selection (eligibility, region, round-robin, min_lsn).
- **e2e (`test/e2e-replica-production.sh` extensions)**:
  - `ro` WS connection: `SELECT` returns replica rowset; `INSERT` rejected.
  - `wo` WS connection: `INSERT`/`SELECT` hit primary; replica NOT involved.
  - `rw` WS connection: `SELECT` after wait returns replica-applied data; write then
    immediate `SELECT` returns primary (window); write then `SELECT` after window returns
    replica.
  - `BEGIN; INSERT; SELECT; COMMIT` on `rw`: all pinned to primary; consistent result.
  - Prepared-statement flow: `parse SELECT` (replica) → write → `bind/execute` the
    prepared `SELECT` → re-parsed on primary, correct result.
  - `SET search_path` on `rw` → subsequent write uses the GUC (mirroring works).
  - Multi-replica: two replicas, round-robin observed (server-side counters), one marked
    `lagging` → traffic shifts to the other / primary.
  - `min_lsn` connection: read blocks/wait until replica caught up, then routes to replica.
- **Failure injection**: kill replica container mid-connection (pin to primary), kill
  primary (client reconnects), malformed startup, protocol divergence (inject stray message
  on inactive leg → clean close).

---

## 14. Open Questions

1. **Read-only transactions on replicas** (pgpool sends `BEGIN` to both primary and
   standby and serves transaction reads from standby). We pin whole transactions to
   primary for correctness-first. Revisit as an optimization after Phase 2 proves stable.
2. **`SHOW` / catalog reads**: we route to primary (pgpool's primary-first stance). Could
   be relaxed later with a catalog staleness analysis.
3. **`dml_adaptive` read-after-write** (block only reads of tables touched by a write,
   pgpool's most-permissive mode): adopt if the 1s window proves too aggressive for
   read-heavy write patterns.
4. **Router DO per connection vs per client**: one instance per client funnels all
   connections through one DO. If a client's connection count becomes very high, revisit
   `idFromName(clientId + connectionTag)` with per-instance replica selection falling back
   to the primary's cache.
5. **Cross-connection read-your-writes** (client opens a pool; writes on one socket, reads
   on another): the window is per-connection today. A pool-wide guarantee would require a
   shared `lastWriteAt` in the Router DO keyed by the client's application identity.

---

## 15. References

- Neon — RFC 016 connection routing:
  `neondatabase/neon` `docs/rfcs/016-connection-routing.md`
- Neon — read replicas / framework routing: `neon.com/docs/guides/read-replica-integrations`
- Neon — proxy architecture: `deepwiki.com/neondatabase/neon/7-proxy`
- Supabase — Supavisor: `github.com/supabase/supavisor` (README; load balancing listed as
  future work)
- pgpool-II 4.7 docs, §5.8 Load Balancing, §5.8.3 Streaming Replication, §5.8.4 Settings:
  `pgpool.net/docs/latest/en/html/runtime-config-load-balancing.html`
- Cloudflare — WebSockets in Durable Objects (Hibernation API, attachments, batching,
  outbound-WS lifetime):
  `developers.cloudflare.com/durable-objects/best-practices/websockets/`
- Podgres internal — `REPLICA_SPEC.md`, `PER_REPLICA_QUEUE_SPEC.md`, `BRIDGE_SPEC.md`,
  `ORM_CLIENT_SPEC.md`

---

## 16. Version History

| Date | Change |
|---|---|
| 2026-07-31 | Phase 0 shipped: router skeleton, auth via `/prepare-ws`, startup parser, raw relay; `Blob` trap in §8.1 fixed |
| 2026-07-31 | Phase 1 shipped: `ro`/`wo` connection-level modes, `57000` on no-replica, replica leg via `/replica-cache` |
| 2026-08-01 | Phase 1.5: DDL replication over WS — `QueryInspector` (Q/P decode), shared `src/replication.ts` helpers, fire-and-forget `replicateDdl` in router; `StartupParser` coalesced-SSL fix (§6.9) |
