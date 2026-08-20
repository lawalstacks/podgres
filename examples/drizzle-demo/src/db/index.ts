import 'dotenv/config';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import * as schema from './schema';

// =============================================================================
// Podgres supports two transport methods for Drizzle ORM:
//
// 1. HTTP Proxy via @podgres/client (one-shot queries, stateless)
//    - Uses pg-proxy driver, each query is a separate HTTP request
//    - Best for: serverless/edge environments, cold start resilience
//    - Trade-off: no connection pooling, no transactions
//
// 2. WebSocket via @podgres/pg Pool (persistent connection, stateful)
//    - Uses node-postgres driver with WebSocket transport under the hood
//    - Best for: traditional servers, full ORM features, transactions
//    - Trade-off: requires DO to be awake, connection overhead on cold start
//
// The "pg" package is overridden to @podgres/pg via npm overrides in package.json.
// @podgres/pg replaces Node's net module with WebSocket transport, so Pool
// connects to Podgres via WSS instead of TCP.
// =============================================================================

// ---------------------------------------------------------------------------
// APPROACH 1: HTTP Proxy (commented out)
// Uses @podgres/client for stateless HTTP queries through the ORM proxy endpoint.
// Each Drizzle query becomes a POST to /v1/databases/:id/orm-proxy.
// ---------------------------------------------------------------------------
//
// import { Podgres } from '@podgres/client';
// import { drizzle } from 'drizzle-orm/pg-proxy';
//
// const client = new Podgres({
//   connectionString: process.env.PODGRES_URL!,
//   endpoint: 'orm-proxy',
// });
//
// async function podgresQuery(sqlQuery: string, params: any[], method: string) {
//   const result = await client.query(sqlQuery, params, { method });
//   return { rows: result.rows };
// }
//
// export const db = drizzle(podgresQuery, { schema });
//
// export async function closePool() {
//   // No persistent connection to close — HTTP is stateless
// }

// ---------------------------------------------------------------------------
// APPROACH 2: WebSocket Pool (active)
// Uses @podgres/pg Pool (which overrides Node's pg package).
// Pool establishes a WebSocket connection to Podgres's /v1/databases/:id/ws
// endpoint. Supports full PostgreSQL wire protocol, transactions, and pooling.
// ---------------------------------------------------------------------------

const pool = new Pool({
  connectionString: process.env.PODGRES_URL!,
  options: process.env.PODGRES_MODE === 'ro' ? '-c default_transaction_read_only=on'
    : process.env.PODGRES_MODE === 'wo' ? '-c podgres.write_only=on'
    : undefined,
  max: 5,               // Max connections in pool
  idleTimeoutMillis: 30000,  // Close idle connections after 30s
  connectionTimeoutMillis: 10000,  // Timeout on new connection after 10s
});

// Router mode pools (WS_ROUTING_SPEC §4.3). Same config as the main pool plus
// the startup `options` that pins the connection: `ro` → replica
// (default_transaction_read_only=on), `wo` → primary (podgres.write_only=on),
// `rw` → default (no options).
const MODE_OPTIONS: Record<string, string | undefined> = {
  rw: undefined,
  ro: '-c default_transaction_read_only=on',
  wo: '-c podgres.write_only=on',
};

const modePools: Record<string, Pool> = {};

export function getModePool(mode: string): Pool {
  if (!modePools[mode]) {
    modePools[mode] = new Pool({
      connectionString: process.env.PODGRES_URL!,
      options: MODE_OPTIONS[mode],
    });
  }
  return modePools[mode];
}

export const db = drizzle({ client: pool, schema });

export async function checkConnection(): Promise<boolean> {
  try {
    await db.execute(sql`SELECT 1`);
    return true;
  } catch (err: any) {
    console.error('Connection error:', err.message);
    return false;
  }
}

export async function closePool() {
  await pool.end();
}
