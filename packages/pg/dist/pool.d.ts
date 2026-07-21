import { Pool as PgPool } from 'pg';
import { Client } from './client';
import type { ConnectionConfig } from './types';
export declare class Pool extends PgPool {
    constructor(config?: string | PoolConfig);
}
export type PoolClient = Client;
export interface PoolConfig extends ConnectionConfig {
    max?: number;
    min?: number;
    idleTimeoutMillis?: number;
    reapIntervalMillis?: number;
    createTimeoutMillis?: number;
    destroyTimeoutMillis?: number;
    propagateCreateError?: boolean;
    log?: (...args: any[]) => void;
}
