export interface Migration {
    id: string;
    name: string;
    sql: string;
    checksum: string;
}
export interface AppliedMigration {
    id: string;
    name: string;
    checksum: string;
    applied_at: Date;
    execution_ms: number;
}
export declare function scanMigrations(dir: string): Migration[];
export declare function getAppliedMigrations(client: any): Promise<AppliedMigration[]>;
export declare function ensureMigrationsTable(client: any): Promise<void>;
