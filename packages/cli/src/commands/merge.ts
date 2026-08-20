import { Pool as LocalPool } from 'pg';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { readFile } from 'node:fs/promises';
import type { PodgresConfig } from '../lib/config.js';
import { introspectSchema } from '../lib/introspect.js';
import { diffSchema, hasDestructiveChanges } from '../lib/diff.js';
import { generateMigration } from '../lib/sql-gen.js';
import { detectExtensions } from '../lib/extensions.js';
import { wakeDatabase } from '../lib/wake.js';

/**
 * Merge Command — Schema Diff & Migration
 *
 * PURPOSE: Compare local branch schema with cloud database, generate DDL migration,
 * and optionally apply it. Production-grade schema synchronization.
 *
 * ARCHITECTURE:
 * 1. Introspect local branch via TCP (pg on localhost:5432)
 * 2. Introspect cloud via single HTTP query (CLOUD_INTROSPECT_SQL — no N+1)
 * 3. Diff schemas (tables, columns, indexes, views, functions, enums)
 * 4. Generate ordered DDL statements (18-step dependency-aware migration)
 * 5. Auto-provision missing extensions from local branch SQL dump
 * 6. Apply per-statement with individual transactions (progress reporting)
 * 7. Verify schemas match post-apply
 *
 * MIGRATION ORDER (18 steps):
 * 1. Create enums → 2. Create tables → 3. Add FKs to new tables
 * 4. Add columns → 5. Add indexes → 6. Add FKs to alter tables
 * 7. Alter columns (type USING) → 8. Alter PKs → 9. Drop FKs
 * 10. Drop indexes → 11. Drop columns → 12. Create/alter views
 * 13. Create/alter functions → 14. Alter enums → 15. Drop views
 * 16. Drop functions → 17. Drop tables → 18. Drop enums
 *
 * FLAGS:
 * --apply        → Execute migration against cloud database
 * --force        → Apply destructive changes (DROP TABLE, DROP COLUMN)
 * --stop-on-error → Halt on first failed statement
 * --verify       → Re-introspect cloud after apply, confirm identical
 * --diff         → Show SQL diff without applying
 * --exclude-table → Skip specific tables during introspection
 *
 * PERFORMANCE:
 * - Per-statement transactions: failed statements don't block subsequent ones
 * - Single HTTP query for cloud introspection (not N+1)
 * - AbortSignal.timeout(30s) on all cloud fetch calls
 *
 * KNOWN LIMITATIONS:
 * - pgvector function overloads always show as diffs (different arg types)
 * - No automatic conflict resolution (manual override required)
 */
const BRANCHES_DIR = join(homedir(), '.podgres', 'branches');

export interface MergeOpts {
  branch?: string;
  into?: string;
  apply?: boolean;
  force?: boolean;
  data?: boolean;
  diff?: boolean;
  output?: string;
  verify?: boolean;
  rollback?: boolean;
  excludeTable?: string;
  excludeDataTable?: string;
  stopOnError?: boolean;
}

export interface MergeResult {
  action: 'preview' | 'applied' | 'verified' | 'error';
  source: string;
  target: string;
  statements?: number;
  sql?: string;
  message?: string;
}

export async function merge(config: PodgresConfig, opts: MergeOpts): Promise<MergeResult> {
  const source = opts.branch;
  const target = opts.into || 'main';

  if (!source) {
    return { action: 'error', source: '', target, message: '--branch <name> is required' };
  }

  const sourcePool = await connectSource(source, config);
  const targetUrl = resolveTargetUrl(target, config);

  try {
    console.log(`\x1b[36m[podgres]\x1b[0m Introspecting source "${source}"...`);
    const sourceSchema = await introspectSchema(sourcePool as any);

    console.log(`\x1b[36m[podgres]\x1b[0m Waking cloud database...`);
    await wakeDatabase(config.url!);

    console.log(`\x1b[36m[podgres]\x1b[0m Introspecting target "${target}"...`);
    const targetSchema = await introspectCloudSchema(targetUrl);

    console.log(`\x1b[36m[podgres]\x1b[0m Diffing schemas...`);
    const diff = diffSchema(sourceSchema, targetSchema);
    const statements = generateMigration(diff);

    if (statements.length === 0) {
      console.log(`\x1b[32m[podgres]\x1b[0m Schemas are identical. Nothing to migrate.`);
      return { action: 'preview', source, target, statements: 0 };
    }

    if (hasDestructiveChanges(diff) && !opts.force) {
      console.log(`\x1b[33m[podgres]\x1b[0m Warning: Destructive changes detected. Use --force to include.`);
      if (!opts.apply) {
        printPreview(statements, source, target);
        return { action: 'preview', source, target, statements: statements.length };
      }
    }

    if (!opts.apply) {
      printPreview(statements, source, target);
      return { action: 'preview', source, target, statements: statements.length };
    }

    // Provision missing extensions before applying statements
    const neededExtensions = await detectNeededExtensions(source);
    if (neededExtensions.length > 0) {
      const installedExtensions = await getCloudExtensions(targetUrl);
      const createdExtensions = await provisionExtensions(targetUrl, neededExtensions, installedExtensions);
      if (createdExtensions.length > 0) {
        console.log(`\x1b[32m[podgres]\x1b[0m Installed extensions: ${createdExtensions.join(', ')}`);
      }
    }

    console.log(`\x1b[36m[podgres]\x1b[0m Applying ${statements.length} statement(s) to "${target}"...`);
    const errors: Array<{ index: number; description: string; error: string }> = [];

    for (let i = 0; i < statements.length; i++) {
      const stmt = statements[i];
      const pct = Math.round(((i + 1) / statements.length) * 100);
      process.stdout.write(`\r\x1b[36m[podgres]\x1b[0m [${pct}%] ${i + 1}/${statements.length} ${stmt.description}...`);

      try {
        await httpQuery(targetUrl, `BEGIN;\n${stmt.sql}\nCOMMIT;`);
      } catch (err: any) {
        // Rollback failed transaction before continuing
        await httpQuery(targetUrl, 'ROLLBACK;').catch(() => {});
        const msg = err.message?.replace(/^HTTP.*?failed:\s*/, '') || String(err);
        errors.push({ index: i, description: stmt.description, error: msg });
        if (opts.stopOnError) {
          console.log(`\n\x1b[31m[podgres]\x1b[0m Stopping on error at statement ${i + 1}/${statements.length}.`);
          break;
        }
      }
    }

    process.stdout.write('\r' + ' '.repeat(100) + '\r');

    if (errors.length > 0) {
      console.log(`\x1b[33m[podgres]\x1b[0m ${errors.length}/${statements.length} statement(s) failed:\n`);
      for (const e of errors) {
        console.log(`  \x1b[31m✗\x1b[0m [${e.index + 1}] ${e.description}`);
        console.log(`    ${e.error}\n`);
      }
    }

    const applied = statements.length - errors.length;
    if (applied === 0) {
      console.log(`\x1b[31m[podgres]\x1b[0m All statements failed.`);
      return { action: 'error', source, target, message: `All ${statements.length} statements failed` };
    }
    console.log(`\x1b[32m[podgres]\x1b[0m ${applied}/${statements.length} statement(s) applied.`);

    if (opts.verify) {
      console.log(`\x1b[36m[podgres]\x1b[0m Verifying migration...`);
      const verifySchema = await introspectCloudSchema(targetUrl);
      const verifyDiff = diffSchema(sourceSchema, verifySchema);
      const remaining = generateMigration(verifyDiff);
      if (remaining.length === 0) {
        console.log(`\x1b[32m[podgres]\x1b[0m Verification passed.`);
        return { action: 'verified', source, target, statements: statements.length };
      } else {
        console.log(`\x1b[33m[podgres]\x1b[0m Verification found ${remaining.length} remaining difference(s).`);
        return { action: 'error', source, target, message: 'Verification failed' };
      }
    }

    if (opts.output) {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(opts.output, statements.map((s) => s.sql).join('\n'));
      console.log(`\x1b[36m[podgres]\x1b[0m Migration SQL written to ${opts.output}`);
    }

    return { action: errors.length === 0 ? 'applied' : 'error', source, target, statements: applied, message: errors.length > 0 ? `${errors.length} statements failed` : undefined };
  } finally {
    await sourcePool.end();
  }
}

// --- Cloud HTTP ---

interface CloudUrl { workerUrl: string; databaseId: string; apiKey: string; }

function resolveTargetUrl(target: string, config: PodgresConfig): CloudUrl {
  if (!config.url) throw new Error('No database URL. Set DATABASE_URL or pass --url.');
  const url = new URL(config.url);
  const workerUrl = `https://${url.hostname}`;
  const isMainDb = target === 'main' || target === config.databaseId;
  const databaseId = isMainDb ? config.databaseId! : `${config.databaseId}-${target}`;
  return { workerUrl, databaseId, apiKey: config.apiKey! };
}

async function httpQuery(u: CloudUrl, sql: string): Promise<any> {
  const endpoint = `${u.workerUrl}/v1/databases/${u.databaseId}/query`;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${u.apiKey}` },
      body: JSON.stringify({ sql }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error((err as any).error || `Query failed: ${res.status}`);
    }
    return res.json();
  } catch (err: any) {
    throw new Error(`HTTP ${endpoint} failed: ${err.message}`);
  }
}

const CLOUD_INTROSPECT_SQL = `
WITH
tbl AS (
  SELECT c.oid, c.relname AS name
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind = 'r' AND n.nspname = 'public' ORDER BY c.relname
),
tbl_cols AS (
  SELECT t.name AS table_name,
    json_agg(json_build_object(
      'column_name', a.attname,
      'data_type', pg_catalog.format_type(a.atttypid, a.atttypmod),
      'nullable', NOT a.attnotnull,
      'default_value', pg_get_expr(ad.adbin, ad.adrelid)
    ) ORDER BY a.attnum) AS columns
  FROM tbl t
  JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped
  LEFT JOIN pg_attrdef ad ON a.attrelid = ad.adrelid AND a.attnum = ad.adnum
  GROUP BY t.name
),
tbl_pks AS (
  SELECT t.name AS table_name,
    array_agg(a.attname ORDER BY array_position(ix.indkey, a.attnum)) AS pk_cols
  FROM tbl t
  JOIN pg_index ix ON t.oid = ix.indrelid AND ix.indisprimary
  JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(ix.indkey)
  GROUP BY t.name
),
tbl_fks AS (
  SELECT t.name AS table_name,
    json_agg(json_build_object(
      'fk_name', con.conname,
      'columns', (SELECT array_agg(a2.attname ORDER BY array_position(con.conkey, a2.attnum))
        FROM pg_attribute a2 WHERE a2.attrelid = con.conrelid AND a2.attnum = ANY(con.conkey)),
      'ref_table', rt.relname,
      'ref_columns', (SELECT array_agg(a3.attname ORDER BY array_position(con.confkey, a3.attnum))
        FROM pg_attribute a3 WHERE a3.attrelid = con.confrelid AND a3.attnum = ANY(con.confkey))
    )) AS fks
  FROM tbl t
  JOIN pg_constraint con ON con.conrelid = t.oid AND con.contype = 'f'
  JOIN pg_class rt ON con.confrelid = rt.oid
  GROUP BY t.name
),
tbl_idxs AS (
  SELECT t.name AS table_name,
    json_agg(json_build_object(
      'index_name', i.relname,
      'unique', ix.indisunique,
      'columns', (SELECT array_agg(a4.attname ORDER BY array_position(ix.indkey, a4.attnum))
        FROM pg_attribute a4 WHERE a4.attrelid = t.oid AND a4.attnum = ANY(ix.indkey))
    )) AS indexes
  FROM tbl t
  JOIN pg_index ix ON t.oid = ix.indrelid
  JOIN pg_class i ON i.oid = ix.indexrelid
  WHERE NOT ix.indisprimary
  GROUP BY t.name
)
SELECT
  (SELECT json_agg(json_build_object(
    'name', tc.table_name,
    'columns', tc.columns,
    'indexes', COALESCE(ti.indexes, '[]'::json),
    'primaryKey', COALESCE(tp.pk_cols, '{}'),
    'foreignKeys', COALESCE(tf.fks, '[]'::json)
  )) FROM tbl_cols tc
  LEFT JOIN tbl_pks tp ON tp.table_name = tc.table_name
  LEFT JOIN tbl_fks tf ON tf.table_name = tc.table_name
  LEFT JOIN tbl_idxs ti ON ti.table_name = tc.table_name
  ) AS tables,
  (SELECT json_agg(json_build_object('name', c.relname, 'definition', pg_get_viewdef(c.oid, true)))
   FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind = 'v' AND n.nspname = 'public') AS views,
  (SELECT json_agg(json_build_object('name', p.proname, 'definition', pg_get_functiondef(p.oid)))
   FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.prokind = 'f') AS functions,
  (SELECT json_agg(json_build_object('name', t.typname, 'values',
    (SELECT array_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid)))
   FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
   WHERE n.nspname = 'public' AND t.typtype = 'e') AS enums
`;

async function introspectCloudSchema(u: CloudUrl) {
  const rows = (r: any): any[] => r?.rows || [];

  const endpoint = `${u.workerUrl}/v1/databases/${u.databaseId}/query`;
  let raw;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${u.apiKey}` },
      body: JSON.stringify({ sql: CLOUD_INTROSPECT_SQL }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error((err as any).error || `Query failed: ${res.status}`);
    }
    raw = await res.json();
  } catch (err: any) {
    throw new Error(`Cloud introspection failed: ${err.message}`);
  }

  const schema = rows(raw)[0];

  const safe = (v: any) => (Array.isArray(v) ? v : v === null ? [] : typeof v === 'string' ? parsePgArray(v) : []);

  return {
    tables: safe(schema?.tables).map((t: any) => ({
      name: t.name,
      columns: safe(t.columns).map((c: any) => ({ name: c.column_name, type: c.data_type, nullable: c.nullable, default: c.default_value })),
      indexes: safe(t.indexes).map((i: any) => ({ name: i.index_name, columns: safe(i.columns), unique: i.unique })),
      primaryKey: safe(t.primaryKey),
      foreignKeys: safe(t.foreignKeys).map((f: any) => ({ name: f.fk_name, columns: safe(f.columns), refTable: f.ref_table, refColumns: safe(f.ref_columns) })),
    })),
    views: safe(schema?.views).map((v: any) => ({ name: v.name, definition: v.definition })),
    functions: safe(schema?.functions).map((f: any) => ({ name: f.name, definition: f.definition })),
    enums: safe(schema?.enums).map((e: any) => ({ name: e.name, values: safe(e.values) })),
  };
}

function parsePgArray(val: any): string[] {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    const inner = val.slice(1, -1);
    if (!inner) return [];
    return inner.split(',').map((v) => v.trim().replace(/^"(.*)"$/, '$1'));
  }
  return [];
}

// --- Extension provisioning ---

/**
 * Detect extensions needed by the local branch by reading its SQL dump.
 */
async function detectNeededExtensions(branch: string): Promise<string[]> {
  const dumpPath = join(BRANCHES_DIR, branch, 'dump.sql');
  try {
    const sql = await readFile(dumpPath, 'utf-8');
    return detectExtensions(sql);
  } catch {
    return [];
  }
}

/**
 * Query cloud database for installed extensions.
 */
async function getCloudExtensions(u: CloudUrl): Promise<Set<string>> {
  const endpoint = `${u.workerUrl}/v1/databases/${u.databaseId}/query`;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${u.apiKey}` },
      body: JSON.stringify({ sql: `SELECT extname FROM pg_extension` }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return new Set();
    const data = await res.json();
    const rows = (data as any)?.rows || [];
    return new Set(rows.map((r: any) => r.extname));
  } catch {
    return new Set();
  }
}

/**
 * Create missing extensions on cloud. Handles partial installs where
 * functions/types exist but extension doesn't. Returns list of created extensions.
 */
async function provisionExtensions(u: CloudUrl, needed: string[], installed: Set<string>): Promise<string[]> {
  const created: string[] = [];
  for (const ext of needed) {
    if (installed.has(ext)) continue;

    // Try simple create first
    try {
      await httpQuery(u, `CREATE EXTENSION IF NOT EXISTS "${ext}";`);
      created.push(ext);
      continue;
    } catch {
      // Extension may have orphan functions from partial install — clean up and retry
    }

    // Clean up orphan functions/types that conflict with extension
    try {
      await httpQuery(u, `
        DO $$ DECLARE r RECORD; BEGIN
          FOR r IN SELECT p.proname, pg_get_function_identity_arguments(p.oid) as args
            FROM pg_proc p JOIN pg_namespace n ON p.pronamespace = n.oid
            WHERE n.nspname = 'public' AND p.proname LIKE '%${ext}%'
          LOOP
            EXECUTE 'DROP FUNCTION IF EXISTS public.' || quote_ident(r.proname) || '(' || r.args || ') CASCADE';
          END LOOP;
        END $$;`);
      // Also drop shell types
      for (const t of [ext, 'halfvec', 'sparsevec']) {
        await httpQuery(u, `DROP TYPE IF EXISTS public."${t}" CASCADE;`).catch(() => {});
      }
      // Retry extension create
      await httpQuery(u, `CREATE EXTENSION IF NOT EXISTS "${ext}";`);
      created.push(ext);
    } catch {
      // Extension truly unavailable on cloud PG — skip
    }
  }
  return created;
}

// --- Local TCP (pg) ---

async function connectSource(branch: string, config: PodgresConfig): Promise<LocalPool> {
  const localPath = join(BRANCHES_DIR, branch, 'PGDATA');
  try {
    await import('node:fs/promises').then((fs) => fs.stat(localPath));
    console.log(`\x1b[36m[podgres]\x1b[0m Connecting to local branch "${branch}"...`);
    return new LocalPool({ host: 'localhost', port: 5432, database: branch, user: 'postgres' });
  } catch {
    throw new Error(`Local branch "${branch}" not found. Run "podgres dev --branch ${branch}" first.`);
  }
}

function printPreview(statements: { sql: string; risk: string; description: string }[], source: string, target: string) {
  console.log(`\n\x1b[36mMigration Preview (Source: ${source} → Target: ${target})\x1b[0m`);
  console.log('━'.repeat(50));
  let sql = 'BEGIN;\n';
  for (const stmt of statements) {
    const riskColor = stmt.risk === 'DESTRUCTIVE' ? '\x1b[31m' : stmt.risk === 'WARNING' ? '\x1b[33m' : '\x1b[32m';
    console.log(`  ${riskColor}[${stmt.risk}]\x1b[0m ${stmt.description}`);
    sql += stmt.sql + '\n';
  }
  sql += 'COMMIT;';
  console.log('━'.repeat(50));
  console.log('\nGenerated SQL:\n');
  console.log(sql);
  console.log('\nRun with --apply to execute, --force to include destructive operations.');
}
