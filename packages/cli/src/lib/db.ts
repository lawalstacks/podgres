/**
 * Database Connection Module
 *
 * PURPOSE: Provide WebSocket-based database connections to Podgres cloud.
 * Uses @podgres/pg (WebSocket transport) instead of node:net (TCP).
 *
 * CRITICAL: @podgres/pg patches `net.Socket` globally when imported.
 * This breaks TCP-based connections (e.g., local pg Pool).
 * Solution: dynamic import() here so the patch only happens when
 * cloud connections are actually needed, not during merge/seed.
 *
 * CONNECTION FLOW:
 * 1. Import @podgres/pg (patches net.Socket with WebSocket implementation)
 * 2. Create Pool with connection string (wss:// protocol)
 * 3. Client connects via WebSocket → sql-bridge → PG
 *
 * USAGE:
 * - Used by push, migrate, status, reset commands
 * - NOT used by merge (uses HTTP query API + local pg TCP)
 * - NOT used by seed (uses @podgres/pg directly for bulk inserts)
 */
export interface DbClient {
  query: (sql: string, params?: any[]) => Promise<any>;
  release: () => void;
}

export async function connectDb(url: string): Promise<{ pool: any; client: DbClient }> {
  const { Pool } = await import('@podgres/pg');
  const pool = new Pool({ connectionString: url });
  const pgPool = pool as any;
  const client = await pgPool.connect();
  let ended = false;

  return {
    pool,
    client: {
      query: (sql: string, params?: any[]) => client.query(sql, params),
      release: () => {
        client.release();
        if (!ended) {
          ended = true;
          pgPool.end();
        }
      },
    },
  };
}

export async function withDb<T>(url: string, fn: (client: DbClient) => Promise<T>): Promise<T> {
  const { client } = await connectDb(url);
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}
