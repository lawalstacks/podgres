import { existsSync } from 'fs';
import { join } from 'path';
import { config } from 'dotenv';

export interface PodgresConfig {
  url: string;
  migrationsDir: string;
  orm: 'prisma' | 'drizzle' | 'raw';
}

export function loadConfig(cwd: string, cliUrl?: string, cliDir?: string): PodgresConfig {
  if (cliUrl) {
    return { url: cliUrl, migrationsDir: resolveMigrationsDir(cwd, cliDir, 'raw'), orm: 'raw' };
  }

  const podgresConfigPath = join(cwd, 'podgres.config.js');
  if (existsSync(podgresConfigPath)) {
    const cfg = require(podgresConfigPath);
    const orm = detectOrm(cwd);
    return { url: cfg.url || cfg.database, migrationsDir: resolveMigrationsDir(cwd, cliDir, orm), orm };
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
  const migrationsDir = resolveMigrationsDir(cwd, cliDir, orm);

  return { url, migrationsDir, orm };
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
