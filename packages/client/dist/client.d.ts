import type { PodgresConfig, QueryResult } from './types';
export declare class Podgres {
    private config;
    constructor(config: PodgresConfig | string);
    static parseConnectionString(url: string): PodgresConfig;
    private get baseUrl();
    private buildUrl;
    private buildHeaders;
    query<T = any>(sql: string, params?: any[], options?: {
        method?: string;
        headers?: Record<string, string>;
    }): Promise<QueryResult<T>>;
    raw(sql: string, params?: any[]): Promise<any>;
}
