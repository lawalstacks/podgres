# PG Wire Protocol — A Learning Guide for the Podgres Codebase

**Purpose**: teach the PostgreSQL wire protocol through the code actually in this repo.
Read this alongside the real files — every section cites exact file:line locations.

**Related**: [`WS_ROUTING_SPEC.md`](./WS_ROUTING_SPEC.md) (how the router uses this),
[`REPLICA_SPEC.md`](./REPLICA_SPEC.md), [`PER_REPLICA_QUEUE_SPEC.md`](./PER_REPLICA_QUEUE_SPEC.md)

---

## 0. The mental model (read this first)

PostgreSQL does NOT have an "API". It has a **byte protocol** — like SSH or HTTP/2
frames, but even simpler. Everything a client and server say to each other is a
sequence of **messages**. Each message is:

```
┌────────┬──────────────────────────┬─────────────────────────┐
│ 1 byte │      4 bytes             │   (length - 4) bytes     │
│  type  │  Int32 length            │       payload            │
└────────┴──────────────────────────┴─────────────────────────┘
```

**The single most important rule** (we got this wrong once — see §8):

> The `length` field **includes its own 4 bytes**. It does NOT include the type byte.
> A typed message occupies `1 + length` bytes on the wire.
> The startup message is the only exception (no type byte): it occupies `length` bytes.

This repo contains **three distinct protocols**, all called "PG":

| # | Protocol | Where it lives | What it does |
|---|----------|----------------|--------------|
| 1 | **Client↔Server wire protocol** | `src/do/pgProtocol.ts`, router, sql-bridge | Client (node-postgres) ↔ container PG |
| 2 | **Logical replication (pgoutput)** | `wal-agent/internal/decoder/decoder.go` | Primary PG → wal-agent (row changes) |
| 3 | **HTTP JSON wrapper** | sql-bridge `-file` mode, `/query` route | REST: `{sql, params}` in, JSON rows out |

The doc covers #1 deeply (it's the "high-end" protocol code), touches #2, and
explains #3's relationship to #1.

---

## 1. Message framing, byte by byte

PG wire messages come in two shapes:

### 1.1 Typed messages (everything after startup)

```
offset:  0          1              5                     5 + (length - 4)
        ┌───────────┼──────────────┼──────────────────────┐
        │ type (1B) │ len (4B)     │ payload (len - 4 B)  │
        └───────────┴──────────────┴──────────────────────┘
```

- **type**: 1 ASCII byte identifying the message (`Q` = query, `E` = error, `Z` = ReadyForQuery...).
- **length**: Int32 **big-endian** (network byte order), counts itself + payload.
  So a `Q` with a 9-byte payload has `length = 4 + 9 = 13`, total on wire `1 + 13 = 14`.
- **payload**: message-specific.

In the codebase this exact framing is parsed in `QueryInspector.feed`:

```ts
// src/do/pgProtocol.ts:260-277
const type   = this.buf[0];
const length = (this.buf[1] << 24) | (this.buf[2] << 16) | (this.buf[3] << 8) | this.buf[4];
const total  = 1 + length;          // ⚠️ 1 + length, NOT 5 + length (see §8)
const payload = this.buf.slice(5, total);
```

and encoded in the test helper:

```ts
// src/do/pgProtocol.ts:318-326
new DataView(out.buffer).setInt32(1, 4 + payload.length);  // length includes itself
```

### 1.2 The startup message (no type byte!)

```
offset:  0              4              8                     8 + body
        ┌───────────────┼──────────────┼──────────────────────┐
        │ len (4B)      │ protocol (4B)│ key\0value\0...  \0  │
        └───────────────┴──────────────┴──────────────────────┘
```

- **length**: total message size **including itself** — `8 + body`.
- **protocol**: `196608` (0x00030000) = protocol 3.0. `80877103` = SSLRequest.
  `80877102` = CancelRequest.
- **body**: NUL-terminated `key=value` pairs, ended by a final NUL.

Parsed in `parseStartupMessage` (`src/do/pgProtocol.ts:37-69`) — note the constants:

```ts
export const PG_PROTOCOL_3    = 196608;   // 0x00030000
export const PG_SSL_REQUEST   = 80877103; // 0x04D2162F
export const PG_CANCEL_REQUEST= 80877102;
```

**Worked example** — decode the startup `user=u, database=d`:

```
00 00 00 10           length = 16 (8 header + 8 body)
00 03 00 00           protocol 3.0
75 73 65 72           "user"
00                     NUL
75                     "u"
00                     NUL
64 61 74 61 62 61 73 65 "database"
00                     NUL
64                     "d"
00                     NUL
00                     final NUL
```

### 1.3 The one-byte messages (no length, no payload)

Two messages are a **single byte**:

| Byte | Name | Meaning |
|------|------|---------|
| `X` (0x58) | Terminate | Client says goodbye — no reply expected |
| `F` (0x46) | FunctionCall | (rare, part of a multi-message group) |

`Terminate` is why the inspector has the trailing-byte cleanup
(`src/do/pgProtocol.ts:278-282`) — a lone `X` in the buffer must not be misread as
the start of a 4-byte length.

---

## 2. The connection lifecycle

```
Client                    Server
  │  startup message ──────────▶  (no type byte, §1.2)
  │  ◀────────────────────── AuthenticationOk ('R')
  │  ◀────────────────────── ParameterStatus ('S') x N
  │  ◀────────────────────── BackendKeyData ('K')
  │  ◀────────────────────── ReadyForQuery ('Z')   ← ready for first query
  │  Q 'SELECT 1' ─────────▶
  │  ◀────────────────────── RowDescription ('T') + DataRow ('D') + CommandComplete ('C')
  │  ◀────────────────────── ReadyForQuery ('Z')
  │  X ─────────────────────▶  (Terminate)
```

The router's job during this handshake (`PodgresRouterDO.ts`):

1. Parse the startup message → detect mode (`ro`/`wo`/`rw`) from `options`
   (`detectMode`, `src/do/pgProtocol.ts:135-187`).
2. Open the backend leg, replay the **original startup bytes** to the leg.
3. Thereafter **raw-relay bytes** — the router does not re-encode anything.

The `?mode=` URL override is applied on top (`applyModeOverride`,
`src/do/pgProtocol.ts:194-197`).

---

## 3. Simple protocol — `Q` (Query)

The whole query is one message. The client sends the full SQL text as a
NUL-terminated string; the server responds with a rowset + `ReadyForQuery`.

```
Client:  Q "SELECT * FROM users\0"
Server:  T (RowDescription)   → column names/types
         D (DataRow) x N      → one per row
         C (CommandComplete)  → "SELECT 5"
         Z (ReadyForQuery)    → idle, ready for the next query
```

`node-postgres` uses this when you call `pool.query(sql)` **without parameters**.

**Where the codebase extracts the SQL** — `QueryInspector.decodeQuery`, type `Q`:

```ts
// src/do/pgProtocol.ts:293-298
if (type === 0x51) {                        // 'Q'
    let end = payload.length;
    while (end > 0 && payload[end - 1] === 0) end--;   // strip trailing NUL(s)
    const sql = new TextDecoder().decode(Uint8Array.from(payload.slice(0, end)));
    return sql ? { sql, kind: 'simple' } : null;
}
```

Why strip trailing NULs with a loop, not just one? A client could in theory pad
with multiple NULs; defensive parsing.

---

## 4. Extended protocol — Parse / Bind / Execute / Sync

Used for **parameterized queries** (`pool.query(sql, [params])`). The flow is
four messages forming **one logical request**, terminated by `Sync`:

```
P Parse    (stmtName\0 sql\0 int16 paramTypeCount [oid...])
B Bind     (portal\0 stmtName\0 ... parameter values ...)
E Execute  (portal\0 int32 maxRows)
S Sync     (no payload — ends the request; server replies Z)
```

The `Parse` message layout (`src/do/pgProtocol.ts:300-308`):

```
payload = stmtName \0 sql \0 int16 count [int32 oid]...
```

The inspector extracts just the `sql` between the two NULs:

```ts
// src/do/pgProtocol.ts:300-308
if (type === 0x50) {                        // 'P'
    const stmtEnd = payload.indexOf(0, 0);  // end of statement name
    const off = stmtEnd + 1;
    const queryEnd = payload.indexOf(0, off); // end of SQL
    const sql = ...payload.slice(off, queryEnd);
    return sql ? { sql, kind: 'parse' } : null;
}
```

> **Why the router cares about `P` at all**: a `Parse` for `CREATE TABLE` must be
> caught too — DDL replication can't rely on clients using the simple protocol.

**Why this matters for routing (future Phase 2)**: a prepared statement is owned
by whichever leg parsed it; `Bind`/`Execute` carry no SQL, so they must go to the
same leg (`WS_ROUTING_SPEC.md` §6.7).

---

## 5. Server message types you'll see

| Byte | Name | Purpose |
|------|------|---------|
| `R` (0x52) | Authentication | `AuthenticationOk` (code 0) or method code |
| `S` (0x53) | ParameterStatus | GUC report, e.g. `default_transaction_read_only` |
| `K` (0x4B) | BackendKeyData | secret key for cancel requests |
| `Z` (0x5A) | ReadyForQuery | idle (in tx `T`, failed tx `E`) |
| `T` (0x54) | RowDescription | column names + type OIDs |
| `D` (0x44) | DataRow | one row of column values |
| `C` (0x43) | CommandComplete | "INSERT 0 1", "SELECT 5" |
| `E` (0x45) | ErrorResponse | severity + SQLSTATE + message |
| `N` (0x4E) | NoticeResponse | non-fatal notice |
| `1` (0x31) | ParseComplete | extended-protocol ack |
| `2` (0x32) | BindComplete | extended-protocol ack |
| `3` (0x33) | CloseComplete | extended-protocol ack |
| `t` (0x74) | ParameterDescription | param type OIDs (reply to Describe) |
| `G` (0x47) | CopyInResponse | COPY FROM start |

### ErrorResponse (`E`) — the shape the router fakes

The router rejects an `ro` connection when no replica exists by **synthesizing an
ErrorResponse** — see `encodePgError` (`src/do/pgProtocol.ts:205-223`):

```
payload = S "ERROR" \0 V "ERROR" \0 C "57000" \0 M "read-only...no replica..." \0 \0
           │ severity       │ verbosity      │ SQLSTATE          │ message            │ terminator
```

Fields are `letter + value + NUL`; the payload ends with a bare NUL. SQLSTATE
`57000` = "operator intervention" — node-postgres surfaces it as a connection
error, which is exactly the desired behavior (never silently route read-only
intent to primary).

---

## 6. How the bytes flow in this system

```
node-postgres (drizzle-demo)                 SQL text inside Q/P messages
        │
        ▼
Worker /v1/databases/:id/ws   (databases.ts)
        │  Authorization: Bearer <apiKey>
        ▼
PodgresRouterDO  ── parses startup, detects mode ──►  gets sandbox stub
        │                                               via getSandboxStub
        ├──── outbound WS leg ──► sandbox.wsConnect(..., 5434)
        │                             │
        │                             ▼
        │                      sql-bridge --ws  (Go, main.go:144 bridgeWS)
        │                             │  pure TCP↔WS relay, ~15 lines
        │                             ▼
        │                      PostgreSQL  (container, port 5433)
```

Key insight — **the bridge is a dumb pipe**: `bridgeWS`
(`sql-bridge/main.go:144-188`) reads WS messages and writes them to TCP, and
reads TCP and writes WS binary frames. It never inspects a byte. All the protocol
intelligence lives in:

1. **`pgProtocol.ts`** (pure TS, unit-tested) — parsing/encoding
2. **`PodgresRouterDO.ts`** — decides *where* bytes go, based on the startup mode
3. **`wal-agent`** (Go) — a *different* protocol (pgoutput), see §7

---

## 7. The OTHER protocol: logical replication (pgoutput)

This is what keeps replicas in sync. The primary's WAL changes are decoded into
row-level events by `wal-agent/internal/decoder/decoder.go` and replayed on
replicas — it is NOT the wire protocol from §1.

`pglogrepl.Parse` (a Go library) returns typed messages the decoder switches on
(`decoder.go:113-170`):

| Message | Meaning |
|---------|---------|
| `Begin` | transaction start (carries XID) |
| `Relation` | table metadata: name, columns + OIDs — cached per RelationID |
| `Insert` | new row (tuples decoded against the cached Relation info) |
| `Update` | old key + new row |
| `Delete` | old key |
| `Truncate` | TRUNCATE |
| `Commit` | transaction end — carries the LSN |

The `Relation` message is crucial: rows are sent as **values only**, so the
decoder must know each column's name/type from a previously-seen `Relation`
message for that OID (see `state.Relations` map, `decoder.go:139-141`).

**Why DDL can't ride this protocol**: pgoutput emits `Insert/Update/Delete/
Truncate` **only**. `CREATE TABLE` produces no replication event — that's why
DDL interception happens at the query layer (REST `handleQuery` + WS router),
not in the WAL stream. See `REPLICA_SPEC.md` §7.

---

## 8. Case study: the framing bug we fixed (2026-08-01)

Symptom: `CREATE TABLE` via WS reached the replica as
`CREATE TABLE ddl_ws_1785605326 (id int)\0X` → `SQLSTATE 08P01`.

Root cause chain:

1. The inspector computed `total = 5 + length`.
2. Real PG framing is `total = 1 + length` (length includes its own 4 bytes).
3. So the inspector "consumed" 4 extra bytes — the head of the **next** message
   (the `X` Terminate byte + more).
4. `decodeQuery` strips NULs only from the **tail**; the garbage ended mid-payload,
   so the decoded "SQL" was `CREATE TABLE ... \0X...`.

Why tests didn't catch it: `encodePgMessage` (the test helper) had the **same**
wrong assumption (`length = payload.length` instead of `4 + payload.length`),
so encoder and decoder agreed — the tests were self-consistent but wrong.

The lesson (now locked in tests, `test/pgProtocol.test.ts`):

- `Q` followed by `X` in one frame must decode clean
- a `Q` after a trailing `X` must still decode
- framing helpers must be verified against **real client bytes**, not each other

**Rule of thumb for future protocol work**: encode a byte-exact hex fixture
captured from a real client (e.g. from the router's `[router] client msg` hex
logs) and assert against it.

---

## 9. Handy hex cheatsheet

| Value | Meaning |
|-------|---------|
| `0x00030000` = 196608 | protocol 3.0 |
| `0x04D2162F` = 80877103 | SSLRequest |
| `0x04D2162E` = 80877102 | CancelRequest |
| `0x51` `Q` | Query (simple) |
| `0x50` `P` | Parse (extended) |
| `0x58` `X` | Terminate (1 byte, no length) |
| `0x45` `E` | ErrorResponse |
| `0x5A` `Z` | ReadyForQuery |
| `0x54` `T` / `0x44` `D` | RowDescription / DataRow |
| `0x43` `C` | CommandComplete |
| `0x52` `R` | Authentication |
| `0x53` `S` | ParameterStatus |
| `0x4B` `K` | BackendKeyData |

---

## 10. Where to go deeper

- **Official**: PostgreSQL docs, "Frontend/Backend Protocol" chapter — the
  authoritative byte layouts.
- **In this repo**: `WS_ROUTING_SPEC.md` §4 (connection establishment), §6
  (routing decision engine), §8 (multiplexing) — the router's full design.
- **The parser tests**: `test/pgProtocol.test.ts` — read them as executable
  documentation; every framing edge case is there.
- **A real stream**: run the router with `ROUTER_ENABLED=true` and watch the
  `[router] client msg ... bytes=<hex>` log line — that's live protocol bytes.
- **Go side**: `wal-agent/internal/decoder/decoder.go` for pgoutput;
  `sql-bridge/main.go` for the relay + `-file` JSON mode.
