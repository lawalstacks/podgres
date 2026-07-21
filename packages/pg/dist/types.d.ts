export interface FieldDef {
    name: string;
    tableID: number;
    columnID: number;
    dataTypeID: number;
    dataTypeSize: number;
    dataTypeModifier: number;
    format: string;
}
export interface QueryResult {
    rows: any[];
    fields: FieldDef[];
    rowCount: number;
    command: string;
    oid: number;
}
export interface QueryConfig {
    text: string;
    values?: any[];
    name?: string;
    rowMode?: 'array';
    types?: any;
}
export type QueryResultCallback = (err: Error | null, result?: QueryResult) => void;
export interface Notification {
    channel: string;
    payload: string;
    processId: number;
}
export type TypeParser = (value: string) => any;
export interface TypeOverrides {
    getTypeParser(oid: number): TypeParser;
    setTypeParser(oid: number, parser: TypeParser): void;
}
export interface ConnectionConfig {
    user?: string;
    password?: string;
    host?: string;
    port?: number;
    database?: string;
    connectionString?: string;
    connectionTimeoutMillis?: number;
    ssl?: boolean | any;
    statement_timeout?: number;
    query_timeout?: number;
    keepalives?: number;
    keepalives_idle?: number;
    application_name?: string;
    idle_in_transaction_session_timeout?: number;
    [key: string]: any;
}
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
export declare const builtins: Record<string, number>;
export declare const defaults: {
    host: string;
    port: number;
    database: string;
    user: string;
    password: string;
    ssl: boolean;
    connectionTimeoutMillis: number;
    statement_timeout: number;
    query_timeout: number;
    keepalives: number;
    keepalives_idle: number;
    application_name: string;
    idle_in_transaction_session_timeout: number;
};
export declare class TypeOverridesImpl implements TypeOverrides {
    private parsers;
    getTypeParser(oid: number): TypeParser;
    setTypeParser(oid: number, parser: TypeParser): void;
}
