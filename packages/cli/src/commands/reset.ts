import { scanMigrations, getAppliedMigrations, ensureMigrationsTable } from '../lib/migrations.js';
import { splitStatements } from '../lib/sql.js';
import { withDb } from '../lib/db.js';
import { wakeDatabase } from '../lib/wake.js';
import type { PodgresConfig } from '../lib/config.js';

export interface ResetResult {
  applied: { id: string; name: string; executionMs: number }[];
  failed?: { id: string; error: string };
}

export async function reset(config: PodgresConfig, opts: { force?: boolean } = {}): Promise<ResetResult> {
  const { url, migrationsDir } = config;

  console.log(`\x1b[36m[podgres]\x1b[0m scanning ${migrationsDir}...`);
  const migrations = scanMigrations(migrationsDir);
  console.log(`\x1b[36m[podgres]\x1b[0m found ${migrations.length} migration(s)`);

  if (migrations.length === 0) {
    console.log('\x1b[33m[podgres]\x1b[0m no migrations to apply');
    return { applied: [] };
  }

  if (!opts.force) {
    console.log('\n\x1b[31m[podgres]\x1b[0m WARNING: This will drop all tables and re-apply all migrations.');
    console.log('\x1b[31m[podgres]\x1b[0m All data will be lost.\n');

    // In non-interactive mode, require --force
    if (!process.stdin.isTTY) {
      throw new Error('Non-interactive mode. Use --force to confirm reset.');
    }

    const readline = await import('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise<string>((resolve) => {
      rl.question('\x1b[33m[podgres]\x1b[0m Are you sure? (yes/no): ', resolve);
    });
    rl.close();

    if (answer.toLowerCase() !== 'yes') {
      console.log('\n\x1b[33m[podgres]\x1b[0m Reset cancelled.');
      return { applied: [] };
    }
  }

  await wakeDatabase(url);

  return withDb(url, async (client) => {
    // 1. Drop all tables and enums
    console.log('\n\x1b[33m[podgres]\x1b[0m dropping all tables and enums...');
    await dropAll(client);

    // 2. Clear migration tracking
    await client.query('DELETE FROM _podgres_migrations');

    // 3. Re-apply all migrations
    console.log('\x1b[36m[podgres]\x1b[0m re-applying all migrations...\n');
    const result: ResetResult = { applied: [] };

    for (const migration of migrations) {
      const start = Date.now();
      try {
        await client.query('BEGIN');

        const statements = splitStatements(migration.sql);
        for (const stmt of statements) {
          await client.query(stmt);
        }

        const executionMs = Date.now() - start;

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

    console.log('\n\x1b[32m[podgres]\x1b[0m Database reset successful');
    return result;
  });
}

async function dropAll(client: any): Promise<void> {
  const dropQueries = [
    `DO $$ DECLARE r RECORD; BEGIN FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public') LOOP EXECUTE 'DROP TABLE IF EXISTS ' || quote_ident(r.tablename) || ' CASCADE'; END LOOP; END $$;`,
    `DO $$ DECLARE r RECORD; BEGIN FOR r IN (SELECT typname FROM pg_type WHERE typtype = 'e' AND typnamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')) LOOP EXECUTE 'DROP TYPE IF EXISTS ' || quote_ident(r.typname) || ' CASCADE'; END LOOP; END $$;`,
  ];

  for (const q of dropQueries) {
    try {
      await client.query(q);
    } catch {
      // Ignore errors
    }
  }
}
