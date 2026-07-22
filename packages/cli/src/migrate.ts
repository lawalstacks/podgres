import { Pool } from '@podgres/pg';
import { scanMigrations, getAppliedMigrations, ensureMigrationsTable } from './migrations.js';
import { wakeDatabase } from './wake.js';
import type { PodgresConfig } from './config.js';

export interface MigrateResult {
  applied: { id: string; name: string; executionMs: number }[];
  skipped: string[];
  failed?: { id: string; error: string };
}

export async function migrate(config: PodgresConfig, opts: { dryRun?: boolean } = {}): Promise<MigrateResult> {
  const { url, migrationsDir } = config;

  console.log(`\x1b[36m[podgres]\x1b[0m scanning ${migrationsDir}...`);
  const migrations = scanMigrations(migrationsDir);
  console.log(`\x1b[36m[podgres]\x1b[0m found ${migrations.length} migration(s)`);

  if (migrations.length === 0) {
    console.log('\x1b[33m[podgres]\x1b[0m no migrations to apply');
    return { applied: [], skipped: [] };
  }

  // Wake DB via HTTP before WS (avoids cold-start timeout)
  await wakeDatabase(url);

  const pool = new Pool({ connectionString: url });
  const client = await pool.connect();

  try {
    await ensureMigrationsTable(client);
    const applied = await getAppliedMigrations(client);
    const appliedIds = new Set(applied.map(m => m.id));

    const pending = migrations.filter(m => !appliedIds.has(m.checksum));
    const duplicates = migrations.filter(m => appliedIds.has(m.checksum));

    if (duplicates.length > 0) {
      console.log(`\x1b[33m[podgres]\x1b[0m ${duplicates.length} already applied (checksum match)`);
    }

    if (pending.length === 0) {
      console.log('\x1b[32m[podgres]\x1b[0m all migrations up to date');
      return { applied: [], skipped: duplicates.map(m => m.id) };
    }

    console.log(`\x1b[36m[podgres]\x1b[0m ${pending.length} pending migration(s):\n`);
    for (const m of pending) {
      console.log(`  → ${m.id} (${m.name})`);
    }

    if (opts.dryRun) {
      console.log('\n\x1b[33m[podgres]\x1b[0m dry run — not applying');
      return { applied: [], skipped: duplicates.map(m => m.id) };
    }

    console.log('');
    const result: MigrateResult = { applied: [], skipped: duplicates.map(m => m.id) };

    for (const migration of pending) {
      const start = Date.now();
      try {
        await client.query('BEGIN');

        // Execute migration SQL
        // Split by semicolons for multi-statement, but be careful with semicolons inside strings
        const statements = splitStatements(migration.sql);
        for (const stmt of statements) {
          await client.query(stmt);
        }

        const executionMs = Date.now() - start;

        // Record migration
        await client.query(
          'INSERT INTO _podgres_migrations (id, name, checksum, execution_ms) VALUES ($1, $2, $3, $4)',
          [migration.id, migration.name, migration.checksum, executionMs]
        );

        await client.query('COMMIT');
        console.log(`\x1b[32m[podgres]\x1b[0m ✓ ${migration.id} (${executionMs}ms)`);
        result.applied.push({ id: migration.id, name: migration.name, executionMs });
      } catch (err: any) {
        await client.query('ROLLBACK');
        console.error(`\x1b[31m[podgres]\x1b[0m ✗ ${migration.id}: ${err.message}`);
        result.failed = { id: migration.id, error: err.message };
        break;
      }
    }

    return result;
  } finally {
    client.release();
    await pool.end();
  }
}

function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inDollarQuote = false;
  let dollarTag = '';

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];

    // Dollar quoting (PostgreSQL function bodies)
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
