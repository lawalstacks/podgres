export interface PodgresConfig {
    url: string;
    migrationsDir: string;
    orm: 'prisma' | 'drizzle' | 'raw';
    databaseId?: string;
    apiKey?: string;
}
export declare function loadConfig(cwd: string, cliUrl?: string, cliDir?: string, skipMigrations?: boolean): PodgresConfig;
export declare function detectOrm(cwd: string): 'prisma' | 'drizzle' | 'raw';
