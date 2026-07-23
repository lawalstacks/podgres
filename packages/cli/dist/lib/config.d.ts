export interface PodgresConfig {
    url: string;
    migrationsDir: string;
    orm: 'prisma' | 'drizzle' | 'raw';
}
export declare function loadConfig(cwd: string, cliUrl?: string, cliDir?: string): PodgresConfig;
export declare function detectOrm(cwd: string): 'prisma' | 'drizzle' | 'raw';
