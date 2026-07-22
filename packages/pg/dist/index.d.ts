import { Pool } from './pool';
import { Client } from './client';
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
export declare const native: null;
declare const _default: {
    Pool: typeof Pool;
    Client: typeof Client;
    types: {
        builtins: Record<string, number>;
        setTypeParser(oid: number | number[], parser: (value: string) => any): void;
        getTypeParser(oid: number): (value: string) => any;
    };
};
export default _default;
