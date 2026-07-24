import { existsSync } from 'fs';
import { join } from 'path';
import { config } from 'dotenv';

export interface PodgresConfig {
  url: string;
  migrationsDir: string;
  orm: 'prisma' | 'drizzle' | 'raw';
  databaseId?: string;
  apiKey?: string;
}

export function loadConfig(cwd: string, cliUrl?: string, cliDir?: string, skipMigrations?: boolean): PodgresConfig {
  if (cliUrl) {
    const parsed = parseConnectionString(cliUrl);
    return { url: cliUrl, migrationsDir: skipMigrations ? 'migrations' : resolveMigrationsDir(cwd, cliDir, 'raw'), orm: 'raw', ...parsed };
  }

  const podgresConfigPath = join(cwd, 'podgres.config.js');
  if (existsSync(podgresConfigPath)) {
    const cfg = require(podgresConfigPath);
    const orm = detectOrm(cwd);
    const url = cfg.url || cfg.database;
    const parsed = parseConnectionString(url);
    return { url, migrationsDir: skipMigrations ? 'migrations' : resolveMigrationsDir(cwd, cliDir, orm), orm, ...parsed };
  }

  const envPath = join(cwd, '.env');
  if (existsSync(envPath)) {
    config({ path: envPath });
  }

  const prismaEnvPath = join(cwd, 'prisma', '.env');
  if (existsSync(prismaEnvPath)) {
    config({ path: prismaEnvPath });
  }

  const url = process.env.DATABASE_URL || process.env.PODGRES_URL;
  if (!url) {
    throw new Error(
      'No database URL found.\n' +
      'Set DATABASE_URL in .env or pass --url flag.\n' +
      'Example: podgres migrate --url "postgres://podgres:pod_v1_...@podgres.example.workers.dev/db"'
    );
  }

  const orm = detectOrm(cwd);
  const migrationsDir = skipMigrations ? 'migrations' : resolveMigrationsDir(cwd, cliDir, orm);
  const parsed = parseConnectionString(url);

  return { url, migrationsDir, orm, ...parsed };
}

function parseConnectionString(url: string): { databaseId?: string; apiKey?: string } {
  try {
    const u = new URL(url);
    const databaseId = u.pathname.replace(/^\//, '') || undefined;
    const apiKey = u.password || undefined;
    return { databaseId, apiKey };
  } catch {
    return {};
  }
}

export function detectOrm(cwd: string): 'prisma' | 'drizzle' | 'raw' {
  if (existsSync(join(cwd, 'prisma', 'schema.prisma'))) return 'prisma';
  if (existsSync(join(cwd, 'drizzle.config.ts')) || existsSync(join(cwd, 'drizzle.config.js'))) return 'drizzle';
  return 'raw';
}

function resolveMigrationsDir(cwd: string, cliDir?: string, orm?: string): string {
  if (cliDir) {
    const resolved = join(cwd, cliDir);
    if (existsSync(resolved)) return resolved;
    throw new Error(`Migration directory not found: ${resolved}`);
  }

  const candidates: Record<string, string[]> = {
    prisma: ['prisma/migrations'],
    drizzle: ['drizzle'],
    raw: ['migrations', 'sql', 'db/migrations'],
  };

  for (const dir of candidates[orm || 'raw'] || candidates.raw) {
    const resolved = join(cwd, dir);
    if (existsSync(resolved)) return resolved;
  }

  throw new Error(
    'No migration directory found.\n' +
    'Searched: prisma/migrations, drizzle, migrations, sql, db/migrations\n' +
    'Use --dir to specify the path.'
  );
}
