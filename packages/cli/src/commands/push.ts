import { splitStatements } from '../lib/sql.js';
import { generateSchema } from '../lib/schema.js';
import { withDb } from '../lib/db.js';
import { wakeDatabase } from '../lib/wake.js';
import type { PodgresConfig } from '../lib/config.js';

export interface PushResult {
  sql: string;
  executionMs: number;
  statements: number;
}

export async function push(config: PodgresConfig, cwd: string, opts: { acceptDataLoss?: boolean } = {}): Promise<PushResult> {
  const { url, orm, migrationsDir } = config;

  console.log(`\x1b[36m[podgres]\x1b[0m generating full schema (ORM: ${orm})...`);

  const sql = generateSchema(orm, cwd, migrationsDir);
  if (!sql.trim()) {
    throw new Error('Generated SQL is empty. Check your schema file.');
  }

  const totalStatements = sql.split(';').filter(s => s.trim()).length;
  console.log(`\x1b[36m[podgres]\x1b[0m generated ${totalStatements} statement(s)`);
  console.log(`\x1b[33m[podgres]\x1b[0m waking database...`);

  await wakeDatabase(url);

  return withDb(url, async (client) => {
    // Check for existing tables with data
    const tablesWithData = await checkForData(client);

    if (tablesWithData.length > 0) {
      console.log(`\n\x1b[33m⚠  There are ${tablesWithData.length} table(s) with data:\x1b[0m`);
      for (const t of tablesWithData) {
        console.log(`   • ${t.table} (${t.rowCount} row${t.rowCount === 1 ? '' : 's'})`);
      }
      console.log('');

      if (!opts.acceptDataLoss) {
        if (process.stdin.isTTY) {
          const readline = await import('readline');
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          const answer = await new Promise<string>((resolve) => {
            rl.question('\x1b[31m[podgres]\x1b[0m All data will be lost. Continue? (yes/no): ', resolve);
          });
          rl.close();

          if (answer.toLowerCase() !== 'yes') {
            console.log('\n\x1b[33m[podgres]\x1b[0m Push cancelled.');
            return { sql, executionMs: 0, statements: 0 };
          }
        } else {
          throw new Error(
            'Data loss detected. Use --accept-data-loss to confirm.\n' +
            'This will drop all tables and re-apply the schema.'
          );
        }
      }
    }

    console.log(`\x1b[33m[podgres]\x1b[0m applying via WebSocket...`);

    const start = Date.now();
    await dropExistingObjects(client);

    const stmts = splitStatements(sql);
    let applied = 0;
    let skipped = 0;

    for (const stmt of stmts) {
      try {
        await client.query(stmt);
        applied++;
      } catch (err: any) {
        if (
          err.message?.includes('already exists') ||
          err.message?.includes('duplicate key') ||
          err.message?.includes('already defined')
        ) {
          skipped++;
          continue;
        }
        throw err;
      }
    }

    const executionMs = Date.now() - start;
    console.log(`\x1b[32m[podgres]\x1b[0m schema applied in ${executionMs}ms`);
    if (skipped > 0) {
      console.log(`\x1b[36m[podgres]\x1b[0m ${skipped} statement(s) skipped (already exist)`);
    }

    return { sql, executionMs, statements: applied };
  });
}

async function checkForData(client: any): Promise<{ table: string; rowCount: number }[]> {
  try {
    // Get all tables in public schema
    const tablesResult = await client.query(`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public'
    `);

    const results: { table: string; rowCount: number }[] = [];
    for (const row of tablesResult.rows) {
      const countResult = await client.query(`SELECT COUNT(*) AS cnt FROM ${row.tablename}`);
      const cnt = parseInt(countResult.rows[0].cnt, 10);
      if (cnt > 0) {
        results.push({ table: row.tablename, rowCount: cnt });
      }
    }
    return results;
  } catch {
    return [];
  }
}

async function dropExistingObjects(client: any): Promise<void> {
  const dropQueries = [
    `DO $$ DECLARE r RECORD; BEGIN FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public') LOOP EXECUTE 'DROP TABLE IF EXISTS ' || quote_ident(r.tablename) || ' CASCADE'; END LOOP; END $$;`,
    `DO $$ DECLARE r RECORD; BEGIN FOR r IN (SELECT typname FROM pg_type WHERE typtype = 'e' AND typnamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')) LOOP EXECUTE 'DROP TYPE IF EXISTS ' || quote_ident(r.typname) || ' CASCADE'; END LOOP; END $$;`,
  ];

  for (const q of dropQueries) {
    try {
      await client.query(q);
    } catch {
      // Ignore errors (tables/types might not exist)
    }
  }
}
