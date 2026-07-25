import { execSync } from 'child_process';
import { writeFileSync, mkdirSync, readdirSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';
import type { PodgresConfig } from '../lib/config.js';
import { extractDelta, parseSqlStatements } from '../lib/sql.js';

export interface GenerateResult {
  name: string;
  path: string;
  sql: string;
}

export async function generate(config: PodgresConfig, cwd: string): Promise<GenerateResult> {
  const { orm, migrationsDir } = config;

  console.log(`\x1b[36m[podgres]\x1b[0m generating migration (ORM: ${orm})...`);

  switch (orm) {
    case 'prisma':
      return generatePrisma(cwd, migrationsDir);
    case 'drizzle':
      return generateDrizzle(cwd);
    default:
      throw new Error(
        'Raw SQL mode — write your own migration.\n' +
        '  1. Create a schema.sql file\n' +
        '  2. Run: podgres push'
      );
  }
}

function generatePrisma(cwd: string, migrationsDir: string): GenerateResult {
  const fullSql = execSync(
    'npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script',
    { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }
  );

  const existingSql = collectExistingMigrationSql(migrationsDir);
  const sql = existingSql.trim() ? extractDelta(fullSql, existingSql) : fullSql;

  if (!sql.trim()) {
    console.log('\x1b[32m[podgres]\x1b[0m schema is up to date — no migration needed');
    return { name: '', path: '', sql: '' };
  }

  const name = writeMigration(migrationsDir, sql);
  return { name, path: join(migrationsDir, name, 'migration.sql'), sql };
}

function generateDrizzle(cwd: string): GenerateResult {
  try {
    const output = execSync('npx drizzle-kit generate', {
      cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    console.log(output);
    console.log('\x1b[32m[podgres]\x1b[0m migration generated');
    console.log('\x1b[36m[podgres]\x1b[0m next: podgres migrate');
    return { name: 'drizzle', path: '', sql: '' };
  } catch (err: any) {
    throw new Error(`Failed to generate Drizzle migration: ${err.stderr || err.message}`);
  }
}

function collectExistingMigrationSql(migrationsDir: string): string {
  if (!existsSync(migrationsDir)) return '';

  const entries = readdirSync(migrationsDir, { withFileTypes: true });
  const dirs = entries
    .filter(e => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_'))
    .sort((a, b) => a.name.localeCompare(b.name));

  let sql = '';
  for (const dir of dirs) {
    const sqlPath = join(migrationsDir, dir.name, 'migration.sql');
    if (existsSync(sqlPath)) {
      sql += readFileSync(sqlPath, 'utf-8') + '\n';
    }
  }
  return sql;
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
