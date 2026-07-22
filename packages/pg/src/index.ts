// @podgres/pg — drop-in pg replacement for Podgres
//
// Build process bundles pg source code and aliases Node's `net` module
// to our WebSocket-based socket.ts. This makes pg use WebSocket transport
// instead of TCP, connecting to Podgres's WebSocket bridge.
//
// Two modes:
//   Client / Pool  — Full pg wire protocol via WebSocket (for ORMs, migrations)
//   sql / neon()   — HTTP one-shot queries (for simple API routes)

import { Pool } from './pool';
import { Client } from './client';
import { types } from './types-shim';

export { Client } from './client';
export { Pool } from './pool';
export type { PoolConfig, PoolClient } from './pool';
export { sql, neon } from './http';
export { DatabaseError, createErrorFromResponse } from './errors';
export { parseConnectionString } from './connection';
export { escapeLiteral, escapeIdentifier } from './utils';
export { types } from './types-shim';
export { defaults, builtins, TypeOverridesImpl } from './types';
export type { FieldDef, QueryResult, QueryConfig, QueryResultCallback, Notification, TypeOverrides, ConnectionConfig } from './types';

export const native: null = null;

export default { Pool, Client, types };
