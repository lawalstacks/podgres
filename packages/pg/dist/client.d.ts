import { Client as PgClient } from 'pg';
import type { ConnectionConfig } from './connection';
export declare class Client extends PgClient {
    constructor(config?: string | ConnectionConfig);
}
