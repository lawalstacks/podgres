import { Pool as LocalPool } from 'pg';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { readFile, unlink } from 'node:fs/promises';
import { execSync } from 'node:child_process';
import type { PodgresConfig } from '../lib/config.js';

const BRANCHES_DIR = join(homedir(), '.podgres', 'branches');

export interface SeedOpts {
  branch?: string;
  into?: string;
  truncate?: boolean;
  verify?: boolean;
}

export interface SeedResult {
  tables: number;
  rows: number;
  ms: number;
  verified?: boolean;
  mismatches?: string[];
}

function resolveTargetUrl(target: string, config: PodgresConfig) {
  if (config.databaseId && config.apiKey && config.url) {
    try {
      const u = new URL(config.url);
      return { workerUrl: `https://${u.hostname}`, databaseId: config.databaseId, apiKey: config.apiKey };
    } catch {}
  }
  throw new Error(`Cannot resolve target "${target}". Pass a full connection string via --url or DATABASE_URL.`);
}

async function connectLocal(branch: string): Promise<LocalPool> {
  const localPath = join(BRANCHES_DIR, branch, 'PGDATA');
  try {
    await import('node:fs/promises').then((fs) => fs.stat(localPath));
    return new LocalPool({ host: 'localhost', port: 5432, database: branch, user: 'postgres' });
  } catch {
    throw new Error(`Local branch "${branch}" not found. Run "podgres dev --branch ${branch}" first.`);
  }
}

async function getTableNames(pool: LocalPool): Promise<string[]> {
  const res = await pool.query(`
    SELECT c.relname AS table_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r' AND n.nspname = 'public'
    ORDER BY c.relname
  `);
  return res.rows.map((r: any) => r.table_name);
}

async function countRows(pool: LocalPool, tables: string[]): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const res = await pool.query(`SELECT count(*) AS cnt FROM "${table}"`);
    counts[table] = parseInt(res.rows[0].cnt, 10);
  }
  return counts;
}

async function cloudQueryRaw(u: { workerUrl: string; databaseId: string; apiKey: string }, sql: string): Promise<any> {
  const res = await fetch(`${u.workerUrl}/v1/databases/${u.databaseId}/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${u.apiKey}` },
    body: JSON.stringify({ sql }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(`Query failed: ${(err as any).error || res.status}`);
  }
  return res.json();
}

async function countRowsCloud(u: { workerUrl: string; databaseId: string; apiKey: string }, tables: string[]): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const result = await cloudQueryRaw(u, `SELECT count(*) AS cnt FROM "${table}"`);
    counts[table] = parseInt(result.rows[0].cnt, 10);
  }
  return counts;
}

function splitStatements(sql: string): string[] {
  const stmts: string[] = [];
  let current = '';
  let inDollarQuote = false;
  let dollarTag = '';

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];

    if (ch === '$' && !inDollarQuote) {
      const tagMatch = sql.slice(i).match(/^\$[a-zA-Z_]*\$/);
      if (tagMatch) {
        dollarTag = tagMatch[0];
        inDollarQuote = true;
        current += tagMatch[0];
        i += tagMatch[0].length - 1;
        continue;
      }
    } else if (inDollarQuote && sql.slice(i).startsWith(dollarTag)) {
      current += dollarTag;
      i += dollarTag.length - 1;
      inDollarQuote = false;
      dollarTag = '';
      continue;
    }

    if (inDollarQuote) { current += ch; continue; }

    if (ch === "'") {
      current += ch;
      if (sql[i + 1] === "'") { current += "'"; i++; }
      continue;
    }

    if (ch === ';') {
      current += ';';
      const trimmed = current.trim();
      if (trimmed && trimmed !== ';') stmts.push(trimmed);
      current = '';
      continue;
    }

    current += ch;
  }

  const last = current.trim();
  if (last && last !== ';') stmts.push(last);
  return stmts;
}

export async function seed(config: PodgresConfig, opts: SeedOpts): Promise<SeedResult> {
  const source = opts.branch;
  const target = opts.into || 'main';

  if (!source) {
    throw new Error('--branch <name> is required');
  }

  const localPool = await connectLocal(source);
  const cloudUrl = resolveTargetUrl(target, config);
  const startTime = Date.now();

  // Recovery: ROLLBACK any stuck transaction on local connection
  console.log(`\x1b[36m[podgres]\x1b[0m Clearing any stuck local transaction...`);
  await localPool.query('ROLLBACK;').catch(() => {});

  console.log(`\x1b[36m[podgres]\x1b[0m Connecting to cloud via WebSocket...`);
  const { Pool: CloudPool } = await import('@podgres/pg');
  const cloudPool = new CloudPool({
    host: cloudUrl.workerUrl.replace('https://', ''),
    port: 443,
    database: cloudUrl.databaseId,
    user: 'podgres',
    password: cloudUrl.apiKey,
    ssl: { rejectUnauthorized: false },
  });

  const dumpFile = join(tmpdir(), `podgres-seed-${Date.now()}.sql`);

  try {
    // 1. Get table list
    const tables = await getTableNames(localPool);
    console.log(`\x1b[36m[podgres]\x1b[0m Found ${tables.length} tables`);

    // 2. Pre-seed: count local rows
    console.log(`\x1b[36m[podgres]\x1b[0m Counting local rows...`);
    const localCounts = await countRows(localPool, tables);
    const localTotal = Object.values(localCounts).reduce((a, b) => a + b, 0);
    console.log(`\x1b[36m[podgres]\x1b[0m Local: ${localTotal} rows across ${tables.length} tables`);

    // 3. Optionally truncate
    if (opts.truncate) {
      console.log(`\x1b[33m[podgres]\x1b[0m Truncating target tables...`);
      const tableList = tables.map((t) => `"${t}"`).join(', ');
      await cloudQueryRaw(cloudUrl, `TRUNCATE TABLE ${tableList} CASCADE;`);
    }

    // 4. pg_dump data-only with inserts
    console.log(`\x1b[36m[podgres]\x1b[0m Dumping data from "${source}"...`);
    execSync(
      `pg_dump --data-only --inserts -h localhost -p 5432 -U postgres -d ${source} -f "${dumpFile}"`,
      { stdio: 'pipe' }
    );

    const raw = await readFile(dumpFile, 'utf-8');
    const cleaned = raw
      .replace(/^\\.*$/gm, '')
      .replace(/^SET .*$/gm, '')
      .replace(/^SELECT pg_catalog\..*$/gm, '')
      .replace(/^--.*$/gm, '')
      .replace(/^\n+/gm, '\n')
      .trim();
    const statements = splitStatements(cleaned).filter((s) => s.startsWith('INSERT'));
    console.log(`\x1b[36m[podgres]\x1b[0m ${statements.length} INSERT statements to apply`);

    // 5. Send via WebSocket in transaction batches
    let applied = 0;
    let failed = 0;
    const BATCH = 500;
    for (let i = 0; i < statements.length; i += BATCH) {
      const batch = statements.slice(i, i + BATCH);
      const tx = 'BEGIN;\n' + batch.join('\n') + '\nCOMMIT;';
      try {
        await cloudPool.query(tx);
        applied += batch.length;
      } catch (e: any) {
        failed += batch.length;
        console.error(`\n\x1b[31m[podgres]\x1b[0m Batch failed: ${e.message}`);
      }
      process.stdout.write(`\r\x1b[36m[podgres]\x1b[0m ${applied}/${statements.length} statements...`);
    }
    process.stdout.write('\n');

    const ms = Date.now() - startTime;

    // 6. Verify if requested
    if (opts.verify) {
      console.log(`\x1b[36m[podgres]\x1b[0m Verifying data...`);
      const cloudCounts = await countRowsCloud(cloudUrl, tables);
      const mismatches: string[] = [];

      for (const table of tables) {
        const local = localCounts[table] || 0;
        const cloud = cloudCounts[table] || 0;
        if (local !== cloud) {
          mismatches.push(`${table}: local=${local} cloud=${cloud}`);
        }
      }

      if (mismatches.length === 0) {
        console.log(`\x1b[32m[podgres]\x1b[0m Verification passed. All ${tables.length} tables match.`);
        return { tables: tables.length, rows: applied, ms, verified: true };
      } else {
        console.log(`\x1b[31m[podgres]\x1b[0m Verification FAILED — ${mismatches.length} mismatch(es):`);
        for (const m of mismatches) console.log(`  \x1b[31m✗\x1b[0m ${m}`);
        return { tables: tables.length, rows: applied, ms, verified: false, mismatches };
      }
    }

    console.log(`\x1b[32m[podgres]\x1b[0m Seeded via pg_dump in ${ms}ms`);
    return { tables: tables.length, rows: applied, ms };
  } finally {
    await unlink(dumpFile).catch(() => {});
    await localPool.end();
    await cloudPool.end();
  }
}
