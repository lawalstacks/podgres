import { readdirSync, readFileSync, existsSync } from 'fs';
import { join, basename } from 'path';
import { createHash } from 'crypto';

export interface Migration {
  id: string;
  name: string;
  sql: string;
  checksum: string;
}

export interface AppliedMigration {
  id: string;
  name: string;
  checksum: string;
  applied_at: Date;
  execution_ms: number;
}

export function scanMigrations(dir: string): Migration[] {
  const entries = readdirSync(dir, { withFileTypes: true });

  // Prisma format: migrations/20260722_init/migration.sql
  const migrationDirs = entries.filter(e => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_'));

  if (migrationDirs.length > 0) {
    const migrations: Migration[] = [];
    for (const entry of migrationDirs.sort((a, b) => a.name.localeCompare(b.name))) {
      const sqlPath = join(dir, entry.name, 'migration.sql');
      if (existsSync(sqlPath)) {
        const sql = readFileSync(sqlPath, 'utf-8').trim();
        if (sql) {
          migrations.push({
            id: entry.name,
            name: entry.name.replace(/^\d+_/, '').replace(/_/g, ' '),
            sql,
            checksum: createHash('sha256').update(sql).digest('hex'),
          });
        }
      }
    }
    return migrations;
  }

  // Flat SQL files: drizzle/0000_initial.sql, migrations/001_create.sql
  const sqlFiles = entries
    .filter(e => e.isFile() && e.name.endsWith('.sql'))
    .sort((a, b) => a.name.localeCompare(b.name));

  return sqlFiles.map(file => {
    const sql = readFileSync(join(dir, file.name), 'utf-8').trim();
    const id = file.name.replace(/\.sql$/, '');
    const name = id.replace(/^\d+_/, '').replace(/_/g, ' ');
    return { id, name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  });
}

export async function getAppliedMigrations(client: any): Promise<AppliedMigration[]> {
  // Table might not exist yet
  try {
    const result = await client.query(
      'SELECT id, name, checksum, applied_at, execution_ms FROM _podgres_migrations ORDER BY applied_at'
    );
    return result.rows;
  } catch {
    return [];
  }
}

export async function ensureMigrationsTable(client: any): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS _podgres_migrations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMP DEFAULT NOW(),
      execution_ms INTEGER NOT NULL
    )
  `);
}
