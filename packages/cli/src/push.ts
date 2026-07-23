import { execSync } from 'child_process';
import { readFileSync, existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { Pool } from '@podgres/pg';
import { wakeDatabase } from './wake.js';
import type { PodgresConfig } from './config.js';

export interface PushResult {
  sql: string;
  executionMs: number;
  statements: number;
}

export async function push(config: PodgresConfig): Promise<PushResult> {
  const { url, orm, migrationsDir } = config;
  const cwd = process.cwd();

  console.log(`\x1b[36m[podgres]\x1b[0m generating full schema (ORM: ${orm})...`);

  let sql: string;

  switch (orm) {
    case 'prisma':
      sql = generatePrismaSchema(cwd);
      break;
    case 'drizzle':
      sql = readDrizzleSql(migrationsDir);
      break;
    default:
      sql = readRawSchema(cwd);
      break;
  }

  if (!sql.trim()) {
    throw new Error('Generated SQL is empty. Check your schema file.');
  }

  const statements = sql.split(';').filter(s => s.trim()).length;
  console.log(`\x1b[36m[podgres]\x1b[0m generated ${statements} statement(s)`);
  console.log(`\x1b[33m[podgres]\x1b[0m waking database...`);

  // Wake DB via HTTP before WS
  await wakeDatabase(url);

  console.log(`\x1b[33m[podgres]\x1b[0m applying via WebSocket...`);

  const start = Date.now();
  const pool = new Pool({ connectionString: url });
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const stmts = splitStatements(sql);
    for (const stmt of stmts) {
      await client.query(stmt);
    }
    await client.query('COMMIT');
    const executionMs = Date.now() - start;
    console.log(`\x1b[32m[podgres]\x1b[0m schema applied in ${executionMs}ms`);
    return { sql, executionMs, statements: stmts.length };
  } catch (err: any) {
    await client.query('ROLLBACK');
    throw new Error(`Schema push failed: ${err.message}`);
  } finally {
    client.release();
    await pool.end();
  }
}

function generatePrismaSchema(cwd: string): string {
  const schemaPath = join(cwd, 'prisma', 'schema.prisma');
  if (!existsSync(schemaPath)) {
    throw new Error('prisma/schema.prisma not found');
  }

  try {
    return execSync(
      'npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script',
      { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }
    );
  } catch (err: any) {
    throw new Error(`Failed to generate Prisma schema SQL: ${err.stderr || err.message}`);
  }
}

function readDrizzleSql(migrationsDir: string): string {
  // Read all .sql files from drizzle directory and concatenate
  if (!existsSync(migrationsDir)) {
    console.log('\x1b[33m[podgres]\x1b[0m Drizzle schema push requires pre-generated SQL.');
    console.log('');
    console.log('  Steps to push your Drizzle schema:');
    console.log('  1. Start a local or remote Postgres instance');
    console.log('  2. Set DATABASE_URL in .env to that instance');
    console.log('  3. Run: npx drizzle-kit generate');
    console.log('  4. Commit the generated SQL from drizzle/');
    console.log('  5. Run: podgres push');
    console.log('');
    throw new Error(`Drizzle migrations directory not found: ${migrationsDir}`);
  }

  const files = readdirSync(migrationsDir)
    .filter(f => f.endsWith('.sql'))
    .sort();

  if (files.length === 0) {
    console.log('\x1b[33m[podgres]\x1b[0m No SQL files found in drizzle/ directory.');
    console.log('');
    console.log('  Steps to push your Drizzle schema:');
    console.log('  1. Start a local or remote Postgres instance');
    console.log('  2. Set DATABASE_URL in .env to that instance');
    console.log('  3. Run: npx drizzle-kit generate');
    console.log('  4. Commit the generated SQL from drizzle/');
    console.log('  5. Run: podgres push');
    throw new Error('No SQL files found.');
  }

  return files
    .map(f => readFileSync(join(migrationsDir, f), 'utf-8'))
    .join('\n');
}

function readRawSchema(cwd: string): string {
  const candidates = ['schema.sql', 'db/schema.sql', 'sql/schema.sql'];
  for (const file of candidates) {
    const path = join(cwd, file);
    if (existsSync(path)) {
      return readFileSync(path, 'utf-8');
    }
  }

  console.log('\x1b[33m[podgres]\x1b[0m No schema file found.');
  console.log('');
  console.log('  Steps to push your schema:');
  console.log('  1. Create a schema.sql file in your project root');
  console.log('  2. Add your CREATE TABLE / ALTER TABLE statements');
  console.log('  3. Run: podgres push');
  console.log('');
  throw new Error('No schema.sql found.');
}

function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inDollarQuote = false;
  let dollarTag = '';

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];

    if (ch === '$') {
      const rest = sql.slice(i);
      const match = rest.match(/^\$([^$]*)\$/);
      if (match) {
        const tag = match[0];
        if (!inDollarQuote) {
          inDollarQuote = true;
          dollarTag = tag;
          current += tag;
          i += tag.length - 1;
          continue;
        } else if (tag === dollarTag) {
          inDollarQuote = false;
          current += tag;
          i += tag.length - 1;
          dollarTag = '';
          continue;
        }
      }
    }

    if (ch === ';' && !inDollarQuote) {
      const stmt = current.trim();
      if (stmt) statements.push(stmt);
      current = '';
    } else {
      current += ch;
    }
  }

  const last = current.trim();
  if (last) statements.push(last);

  return statements;
}
