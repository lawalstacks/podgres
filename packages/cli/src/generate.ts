import { execSync } from 'child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'fs';
import { join } from 'path';
import { createHash } from 'crypto';
import { scanMigrations, getAppliedMigrations, ensureMigrationsTable } from './migrations.js';
import type { PodgresConfig } from './config.js';

export interface GenerateResult {
  name: string;
  path: string;
  sql: string;
}

export async function generate(config: PodgresConfig): Promise<GenerateResult> {
  const { orm, migrationsDir } = config;
  const cwd = process.cwd();

  console.log(`\x1b[36m[podgres]\x1b[0m generating migration (ORM: ${orm})...`);

  switch (orm) {
    case 'prisma': {
      const sql = generatePrisma(cwd, migrationsDir);
      if (!sql.trim()) {
        console.log('\x1b[32m[podgres]\x1b[0m schema is up to date — no migration needed');
        return { name: '', path: '', sql: '' };
      }
      const name = writeMigration(migrationsDir, sql);
      return { name, path: join(migrationsDir, name, 'migration.sql'), sql };
    }

    case 'drizzle':
      printDrizzleSteps();
      process.exit(1);
      return { name: '', path: '', sql: '' };

    default:
      printRawSteps();
      process.exit(1);
      return { name: '', path: '', sql: '' };
  }
}

function generatePrisma(cwd: string, migrationsDir: string): string {
  const existingMigrations = existsSync(migrationsDir)
    ? readdirSync(migrationsDir).filter(f => f !== '.' && f !== '..')
    : [];

  const fromFlag = existingMigrations.length > 0
    ? `--from-migrations ${migrationsDir}`
    : '--from-empty';

  const cmd = `npx prisma migrate diff ${fromFlag} --to-schema-datamodel prisma/schema.prisma --script`;

  try {
    return execSync(cmd, { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (err: any) {
    throw new Error(`Prisma generate failed: ${err.stderr || err.message}`);
  }
}

function writeMigration(migrationsDir: string, sql: string): string {
  const name = generateMigrationName();
  const migrationDir = join(migrationsDir, name);
  mkdirSync(migrationDir, { recursive: true });
  const migrationPath = join(migrationDir, 'migration.sql');
  writeFileSync(migrationPath, sql);

  const statements = sql.split(';').filter(s => s.trim()).length;
  console.log(`\x1b[32m[podgres]\x1b[0m created ${name} (${statements} statement(s))`);
  console.log(`  → ${migrationPath}`);

  return name;
}

function printDrizzleSteps() {
  console.log('');
  console.log('\x1b[31m[podgres]\x1b[0m Drizzle schema generation not supported.');
  console.log('');
  console.log('  Generate locally with drizzle-kit, then apply:');
  console.log('');
  console.log('  1. Start a local Postgres instance');
  console.log('  2. Set DATABASE_URL in .env to that instance');
  console.log('  3. Run: npx drizzle-kit generate');
  console.log('  4. Commit the generated SQL from drizzle/');
  console.log('  5. Run: podgres migrate');
}

function printRawSteps() {
  console.log('');
  console.log('\x1b[31m[podgres]\x1b[0m Raw SQL mode — write your own migration.');
  console.log('');
  console.log('  1. Create a schema.sql file in your project root');
  console.log('  2. Add your CREATE TABLE / ALTER TABLE statements');
  console.log('  3. Run: podgres push');
}

function generateMigrationName(): string {
  const now = new Date();
  const pad = (n: number) => n.toString().padStart(2, '0');
  const ts = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
  const rand = Math.random().toString(36).slice(2, 6);
  return `${ts}_${rand}`;
}
