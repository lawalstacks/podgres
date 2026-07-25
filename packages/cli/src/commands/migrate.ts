import { scanMigrations, getAppliedMigrations, ensureMigrationsTable } from '../lib/migrations.js';
import { splitStatements } from '../lib/sql.js';
import { withDb } from '../lib/db.js';
import { wakeDatabase } from '../lib/wake.js';
import type { PodgresConfig } from '../lib/config.js';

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

  await wakeDatabase(url);

  return withDb(url, async (client) => {
    await ensureMigrationsTable(client);
    const applied = await getAppliedMigrations(client);

    // Auto-seed: if _podgres_migrations is empty but migrations exist,
    // mark existing ones as applied (first CLI use on existing DB)
    if (applied.length === 0 && migrations.length > 0) {
      const seeded = await autoSeedMigrations(client, migrations);
      if (seeded > 0) {
        console.log(`\x1b[36m[podgres]\x1b[0m seeded ${seeded} existing migration(s) as applied`);
        const seededApplied = await getAppliedMigrations(client);
        return await runPending(client, migrations, seededApplied, opts);
      }
    }

    return await runPending(client, migrations, applied, opts);
  });
}

async function runPending(
  client: any,
  migrations: ReturnType<typeof scanMigrations>,
  applied: Awaited<ReturnType<typeof getAppliedMigrations>>,
  opts: { dryRun?: boolean }
): Promise<MigrateResult> {
  const appliedIds = new Set(applied.map(m => m.id));
  const appliedChecksums = new Set(applied.map(m => m.checksum));

  const pending = migrations.filter(m => !appliedIds.has(m.id) && !appliedChecksums.has(m.checksum));
  const duplicates = migrations.filter(m => appliedIds.has(m.id) || appliedChecksums.has(m.checksum));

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

  return result;
}

async function autoSeedMigrations(client: any, migrations: ReturnType<typeof scanMigrations>): Promise<number> {
  let seeded = 0;
  for (const migration of migrations) {
    try {
      await client.query(
        'INSERT INTO _podgres_migrations (id, name, checksum, execution_ms) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING',
        [migration.id, migration.name, migration.checksum, 0]
      );
      seeded++;
    } catch {
      // Skip if insert fails
    }
  }
  return seeded;
}
