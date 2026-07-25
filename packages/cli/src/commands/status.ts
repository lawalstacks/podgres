import { scanMigrations, getAppliedMigrations, ensureMigrationsTable } from '../lib/migrations.js';
import { withDb } from '../lib/db.js';
import { wakeDatabase } from '../lib/wake.js';
import type { PodgresConfig } from '../lib/config.js';

export interface StatusResult {
  migrationsOnDisk: number;
  applied: string[];
  pending: string[];
  checksumMismatch: string[];
  upToDate: boolean;
}

export async function status(config: PodgresConfig): Promise<StatusResult> {
  const { url, migrationsDir } = config;

  console.log(`\x1b[36m[podgres]\x1b[0m scanning ${migrationsDir}...`);
  const migrations = scanMigrations(migrationsDir);
  console.log(`\x1b[36m[podgres]\x1b[0m found ${migrations.length} migration(s) on disk`);

  if (migrations.length === 0) {
    console.log('\x1b[33m[podgres]\x1b[0m no migration files found');
    return { migrationsOnDisk: 0, applied: [], pending: [], checksumMismatch: [], upToDate: true };
  }

  await wakeDatabase(url);

  return withDb(url, async (client) => {
    await ensureMigrationsTable(client);
    const appliedRows = await getAppliedMigrations(client);

    const appliedMap = new Map(appliedRows.map(r => [r.id, r.checksum]));
    const applied: string[] = [];
    const pending: string[] = [];
    const checksumMismatch: string[] = [];

    for (const migration of migrations) {
      const dbChecksum = appliedMap.get(migration.id);
      if (dbChecksum === undefined) {
        pending.push(migration.id);
      } else if (dbChecksum !== migration.checksum) {
        checksumMismatch.push(migration.id);
      } else {
        applied.push(migration.id);
      }
    }

    const upToDate = pending.length === 0 && checksumMismatch.length === 0;

    if (upToDate) {
      console.log('\n\x1b[32m[podgres]\x1b[0m Database schema is up to date!');
    } else {
      if (pending.length > 0) {
        console.log(`\n\x1b[33m[podgres]\x1b[0m ${pending.length} pending migration(s):`);
        for (const id of pending) {
          console.log(`  → ${id}`);
        }
      }
      if (checksumMismatch.length > 0) {
        console.log(`\n\x1b[31m[podgres]\x1b[0m ${checksumMismatch.length} migration(s) have checksum mismatch:`);
        for (const id of checksumMismatch) {
          console.log(`  ✗ ${id}`);
        }
      }
      console.log(`\n\x1b[36m[podgres]\x1b[0m Run "podgres migrate" to apply pending migrations.`);
    }

    return { migrationsOnDisk: migrations.length, applied, pending, checksumMismatch, upToDate };
  });
}
