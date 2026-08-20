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
export declare function connectDb(url: string): Promise<{
    pool: any;
    client: DbClient;
}>;
export declare function withDb<T>(url: string, fn: (client: DbClient) => Promise<T>): Promise<T>;
