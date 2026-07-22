export interface FieldInfo {
    name: string;
    dataTypeID: number;
}
export interface QueryResult<T = any> {
    rows: T[];
    fields?: FieldInfo[];
    rowCount: number;
    affectedRows?: number;
    command?: string;
    durationMs?: number;
}
export interface PodgresConfig {
    databaseId?: string;
    apiKey?: string;
    baseUrl?: string;
    connectionString?: string;
    endpoint?: string;
    timeout?: number;
    retries?: number;
    retryDelayMs?: number;
}
export interface PodgresError {
    code: string;
    message: string;
    status: number;
    sqlState?: string;
}
export declare const DEFAULT_CONFIG: {
    baseUrl: string;
    timeout: number;
    retries: number;
    retryDelayMs: number;
};
