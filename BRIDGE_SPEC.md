# TCP-to-WebSocket Bridge Spec

**Date**: 2026-07-22
**Status**: Design
**Purpose**: Enable Prisma CLI (and psql) to work with Podgres by bridging TCP PostgreSQL wire protocol to WebSocket.

---

## Problem

Prisma's schema engine (`prisma db push`, `prisma migrate dev`, etc.) is a native Rust binary that connects to PostgreSQL via raw TCP. Our Podgres Worker only accepts WebSocket connections (or HTTP for queries). The schema engine cannot use our `@podgres/pg` driver.

This means all Prisma schema management commands fail:
```
Error: P1001: Can't reach database server at `podgres.lawalqozim.workers.dev:5432`
```

## Solution

A local TCP-to-WebSocket bridge server that:
1. Listens on `localhost:5432` (or configurable port)
2. Accepts TCP connections from Prisma CLI / psql
3. Forwards PostgreSQL wire protocol messages over WebSocket to Podgres
4. Returns responses back over TCP

This is the architectural inverse of `@podgres/pg`:
- `@podgres/pg`: Replaces `net.Socket` with WebSocket on the **client** side
- Bridge: Accepts TCP on the **server** side and forwards over WebSocket

## Architecture

```
┌──────────────────────────────────────────────────────┐
│  User's machine                                       │
│                                                       │
│  prisma db push ──TCP:5432──→ Bridge (Node.js)        │
│  psql          ──TCP:5432──→ Bridge (Node.js)        │
│                               │                       │
│                          WebSocket                    │
│                               │                       │
└───────────────────────────────┼───────────────────────┘
                                │
                           Podgres Worker
                                │
                           sql-bridge (Go)
                                │
                           PostgreSQL
```

## What becomes possible

| Command | Without Bridge | With Bridge |
|---------|---------------|-------------|
| `prisma db push` | ❌ TCP timeout | ✅ |
| `prisma migrate dev` | ❌ TCP timeout | ✅ |
| `prisma migrate deploy` | ❌ TCP timeout | ✅ |
| `prisma migrate status` | ❌ TCP timeout | ✅ |
| `prisma migrate diff` | ✅ (local only, no DB) | ✅ (with DB comparison) |
| `prisma db seed` | ❌ (needs running DB) | ✅ |
| `prisma studio` | ❌ TCP timeout | ✅ |
| `psql` | ❌ TCP timeout | ✅ |
| `pg_dump` | ❌ TCP timeout | ✅ |

## Design

### Package Structure

```
packages/bridge/
├── package.json
├── tsconfig.json
├── src/
│   ├── index.ts        # Entry point — parse args, start server
│   ├── server.ts       # TCP server + WS bridge
│   ├── config.ts       # Connection string parsing, URL rewriting
│   └── logging.ts      # Colored request/response logging
└── README.md
```

### Core Logic (server.ts)

```typescript
import * as net from 'net';
import WebSocket from 'ws';
import { parsePodgresUrl } from './config';

interface BridgeOptions {
  podgresUrl: string;   // wss://podgres.lawalqozim.workers.dev/v1/databases/:id/ws
  apiKey: string;       // pod_v1_...
  verbose?: boolean;
}

export function createBridge(port: number, options: BridgeOptions): net.Server {
  return net.createServer((tcpSocket) => {
    const ws = new WebSocket(options.podgresUrl, {
      headers: { Authorization: `Bearer ${options.apiKey}` },
    });

    let bytesIn = 0;
    let bytesOut = 0;

    ws.on('open', () => {
      tcpSocket.on('data', (data) => {
        bytesIn += data.length;
        if (ws.readyState === WebSocket.OPEN) ws.send(data);
      });

      ws.on('message', (data) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        bytesOut += buf.length;
        tcpSocket.write(buf);
      });
    });

    const cleanup = () => {
      ws.close();
      tcpSocket.destroy();
    };

    ws.on('close', cleanup);
    ws.on('error', (err) => {
      if (options.verbose) console.error('[ws error]', err.message);
      tcpSocket.destroy();
    });

    tcpSocket.on('close', () => ws.close());
    tcpSocket.on('error', (err) => {
      if (options.verbose) console.error('[tcp error]', err.message);
      ws.close();
    });
  });
}
```

### Connection String Rewriting (config.ts)

The bridge accepts the original Podgres connection string and rewrites the hostname to localhost:

```
Input:  postgres://podgres:pod_v1_...@podgres.lawalqozim.workers.dev/test-prisma
Output: { host: "podgres.lawalqozim.workers.dev", database: "test-prisma", apiKey: "pod_v1_...", wsUrl: "wss://podgres.lawalqozim.workers.dev/v1/databases/test-prisma/ws" }
```

The bridge also provides a rewritten connection string for tools that need it:
```
postgres://podgres:pod_v1_...@localhost:5432/test-prisma
```

### Startup

```bash
# Via CLI flags
podgres-bridge \
  --port 5432 \
  --url "postgres://podgres:pod_v1_...@podgres.lawalqozim.workers.dev/test-prisma"

# Via environment variables
PODGRES_URL="postgres://podgres:pod_v1_...@podgres.lawalqozim.workers.dev/test-prisma" \
podgres-bridge
```

### How Prisma CLI uses it

```bash
# Terminal 1: Start bridge
podgres-bridge --url "postgres://podgres:pod_v1_...@podgres.lawalqozim.workers.dev/test-prisma"

# Terminal 2: Prisma connects to localhost:5432 (bridge)
DATABASE_URL="postgres://podgres:pod_v1_...@localhost:5432/test-prisma" \
npx prisma db push

# Or for migrations
DATABASE_URL="postgres://podgres:pod_v1_...@localhost:5432/test-prisma" \
npx prisma migrate dev --name init
```

## Wire Protocol Considerations

### PostgreSQL Wire Protocol

The PostgreSQL wire protocol is a binary protocol with specific message types:
- `Q` — Simple query
- `P` — Parse (prepared statement)
- `B` — Bind
- `E` — Execute
- `C` — Close
- `S` — Sync
- `X` — Terminate

The bridge is protocol-agnostic — it forwards raw bytes bidirectionally. It doesn't parse or modify the protocol. This means:

1. **SSL negotiation**: PostgreSQL starts with an SSLRequest packet. If the server doesn't support SSL, it responds with `N`. Our WS endpoint handles this differently — it expects raw pg protocol after WS handshake. The bridge may need to handle this.

2. **Authentication**: PostgreSQL authentication happens during the startup message exchange. The bridge forwards these bytes transparently.

3. **Message framing**: PostgreSQL messages are length-prefixed. The bridge forwards bytes as-is; both sides handle framing.

### Potential Issues

1. **SSL negotiation**: Prisma's schema engine may try SSL first. If Podgres WS doesn't expect SSL negotiation, the bridge may need to intercept the SSLRequest and respond with `N` before forwarding.

2. **Connection timeout**: The bridge must handle WS connection failures gracefully (e.g., DB sleeping). Show clear error messages.

3. **Large result sets**: Some Prisma operations (like `db push` with many tables) generate large result sets. Ensure the bridge buffers correctly.

4. **Binary protocol**: PostgreSQL protocol is binary. The bridge must use `Buffer` handling, not string encoding.

## Testing Plan

### Manual Testing

1. **Basic connectivity**: Start bridge, connect with psql
   ```bash
   psql "postgres://podgres:pod_v1_...@localhost:5432/test-prisma"
   ```

2. **Prisma db push**: Create schema, push to database
   ```bash
   DATABASE_URL="postgres://...@localhost:5432/test-prisma" npx prisma db push
   ```

3. **Prisma migrate**: Create and apply migration
   ```bash
   DATABASE_URL="postgres://...@localhost:5432/test-prisma" npx prisma migrate dev --name init
   ```

4. **Prisma studio**: Open visual database browser
   ```bash
   DATABASE_URL="postgres://...@localhost:5432/test-prisma" npx prisma studio
   ```

### Automated Testing

1. **Bridge echo test**: Send known pg protocol bytes, verify they arrive at WS endpoint
2. **Cold start test**: Bridge with sleeping DB, verify retry/wake behavior
3. **Concurrent connections**: Multiple psql sessions through single bridge
4. **Large payload test**: Query returning 10K+ rows through bridge

## Security Considerations

- The bridge listens on localhost only (no external exposure)
- API key is passed via environment variable or CLI flag (not stored on disk)
- No TLS between bridge and Podgres (already over WSS)
- The bridge is a development tool, not for production use

## Future Enhancements

1. **Multi-database support**: Bridge multiple databases simultaneously via connection string routing
2. **pg_dump/pg_restore support**: Test backup tool compatibility
3. **IDE integration**: VS Code PostgreSQL extension support
4. **Connection pooling**: The bridge could maintain a pool of WS connections for multiple simultaneous TCP clients
5. **Auto-start**: `podgres bridge start` that manages the bridge process

## Comparison with Alternatives

| Approach | Pros | Cons |
|----------|------|------|
| **TCP→WS bridge** | Transparent, all tools work | Extra process, localhost only |
| **Wrapper scripts** | Simple, no extra process | Limited to specific commands |
| **Prisma custom engine** | Native integration | Massive effort, Prisma internals |
| **pgbouncer → WS** | Battle-tested proxy | Complex setup, no WS support in pgbouncer |

The TCP→WS bridge is the most practical approach — it enables the widest range of tools with minimal implementation effort.
