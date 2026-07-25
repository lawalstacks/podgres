import type { SchemaDiff } from './diff.js';
export interface SqlStatement {
    sql: string;
    risk: 'SAFE' | 'WARNING' | 'DESTRUCTIVE';
    description: string;
}
export declare function generateMigration(diff: SchemaDiff): SqlStatement[];
export declare function wrapInTransaction(statements: SqlStatement[]): string;
