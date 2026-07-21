import type { ConnectionConfig } from './types';
export type { ConnectionConfig };
export interface ParsedConnectionString {
    user: string;
    password: string;
    host: string;
    port: number;
    database: string;
    apiKey: string;
    databaseId: string;
    wsUrl: string;
}
export declare function parseConnectionString(str: string): ParsedConnectionString;
export declare function buildConfig(config: string | ConnectionConfig): ConnectionConfig & {
    _wsUrl?: string;
    _apiKey?: string;
    _databaseId?: string;
};
