import type { Extension } from '@electric-sql/pglite';

// Registry of PGlite extensions available in this CLI
// Maps PostgreSQL extension name → dynamic import function
const EXTENSION_REGISTRY: Record<string, () => Promise<Record<string, Extension>>> = {
  vector: () => import('@electric-sql/pglite-pgvector'),
  postgis: () => import('@electric-sql/pglite-postgis'),
  pg_textsearch: () => import('@electric-sql/pglite-pg_textsearch'),
  pg_hashids: () => import('@electric-sql/pglite-pg_hashids'),
  pg_ivm: () => import('@electric-sql/pglite-pg_ivm'),
  pg_uuidv7: () => import('@electric-sql/pglite-pg_uuidv7'),
  pgtap: () => import('@electric-sql/pglite-pgtap'),
  age: () => import('@electric-sql/pglite-age'),
};

// Built-in PGlite extensions (always available, no extra package needed)
const BUILT_IN = new Set([
  'plpgsql', 'pg_trgm', 'btree_gist', 'btree_gin', 'hstore',
  'uuid-ossp', 'pgcrypto', 'fuzzystrmatch', 'citext', 'intarray',
  'ltree', 'cube', 'earthdistance', 'dict_int', 'dict_xsyn',
  'pg_surgery', 'pageinspect', 'pgrowlocks', 'pgstattuple',
  'pg_buffercache', 'pg_prewarm', 'pg_visibility', 'pg_walinspect',
  'pg_stat_statements', 'auto_explain', 'adminpack', 'unaccent',
  'tablefunc', 'tsm_system_rows', 'tsm_system_time',
]);

export interface ExtensionDetection {
  /** Extensions found in the SQL dump */
  found: string[];
  /** Extensions that will be loaded */
  loaded: string[];
  /** Extensions that are built-in (always available) */
  builtIn: string[];
  /** Extensions that couldn't be loaded (no PGlite package) */
  unavailable: string[];
}

/**
 * Parse SQL dump for CREATE EXTENSION statements
 */
export function detectExtensions(sql: string): string[] {
  const matches = sql.matchAll(/CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)/gi);
  return [...new Set([...matches].map((m) => m[1].toLowerCase()))];
}

/**
 * Load available PGlite extensions based on what's detected in the dump.
 * Returns loaded extensions object for PGlite.create(), plus detection info.
 */
export async function loadExtensions(sql: string): Promise<{
  extensions: Record<string, Extension>;
  detection: ExtensionDetection;
}> {
  const found = detectExtensions(sql);
  const extensions: Record<string, Extension> = {};
  const loaded: string[] = [];
  const builtIn: string[] = [];
  const unavailable: string[] = [];

  for (const ext of found) {
    if (BUILT_IN.has(ext)) {
      builtIn.push(ext);
      continue;
    }

    const importer = EXTENSION_REGISTRY[ext];
    if (!importer) {
      unavailable.push(ext);
      continue;
    }

    try {
      const mod = await importer();
      // Extensions export as named exports: { vector: { name, setup } }
      extensions[ext] = (mod as any).default ?? (mod as any)[ext] ?? mod;
      loaded.push(ext);
    } catch (err) {
      unavailable.push(ext);
    }
  }

  return {
    extensions,
    detection: { found, loaded, builtIn, unavailable },
  };
}
