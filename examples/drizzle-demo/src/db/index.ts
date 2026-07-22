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
  max: 5,               // Max connections in pool
  idleTimeoutMillis: 30000,  // Close idle connections after 30s
  connectionTimeoutMillis: 10000,  // Timeout on new connection after 10s
});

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
