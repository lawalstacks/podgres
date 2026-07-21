import type { QueryResult } from './types';
type SqlTemplateValue = string | number | boolean | null | undefined;
export type SqlTag = (strings: readonly string[], ...values: SqlTemplateValue[]) => Promise<QueryResult>;
export declare function neon(connectionString?: string): SqlTag;
export declare const sql: SqlTag;
export {};
