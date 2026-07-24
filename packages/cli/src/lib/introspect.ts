export interface TableInfo {
  name: string;
  columns: ColumnInfo[];
  indexes: IndexInfo[];
  primaryKey: string[];
  foreignKeys: ForeignKeyInfo[];
}

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
}

export interface IndexInfo {
  name: string;
  columns: string[];
  unique: boolean;
}

export interface ForeignKeyInfo {
  name: string;
  columns: string[];
  refTable: string;
  refColumns: string[];
}

export interface SchemaInfo {
  tables: TableInfo[];
  views: ViewInfo[];
  functions: FunctionInfo[];
  enums: EnumInfo[];
}

export interface ViewInfo {
  name: string;
  definition: string;
}

export interface FunctionInfo {
  name: string;
  definition: string;
}

export interface EnumInfo {
  name: string;
  values: string[];
}

export async function introspectSchema(pool: { query: (sql: string, params?: any[]) => Promise<any> }): Promise<SchemaInfo> {
  const [tables, views, functions, enums] = await Promise.all([
    getTables(pool),
    getViews(pool),
    getFunctions(pool),
    getEnums(pool),
  ]);

  return { tables, views, functions, enums };
}

async function getTables(pool: { query: (sql: string, params?: any[]) => Promise<any> }): Promise<TableInfo[]> {
  const result = await pool.query(`
    SELECT c.relname AS table_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r'
      AND n.nspname = 'public'
    ORDER BY c.relname
  `);

  const tables: TableInfo[] = [];
  for (const row of result.rows) {
    const [columns, indexes, pk, fks] = await Promise.all([
      getColumns(pool, row.table_name),
      getIndexes(pool, row.table_name),
      getPrimaryKey(pool, row.table_name),
      getForeignKeys(pool, row.table_name),
    ]);
    tables.push({
      name: row.table_name,
      columns,
      indexes,
      primaryKey: pk,
      foreignKeys: fks,
    });
  }
  return tables;
}

async function getColumns(pool: { query: (sql: string, params?: any[]) => Promise<any> }, tableName: string): Promise<ColumnInfo[]> {
  const result = await pool.query(`
    SELECT
      a.attname AS column_name,
      pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
      NOT a.attnotnull AS nullable,
      pg_get_expr(ad.adbin, ad.adrelid) AS default_value
    FROM pg_attribute a
    LEFT JOIN pg_attrdef ad ON a.attrelid = ad.adrelid AND a.attnum = ad.adnum
    WHERE a.attrelid = $1::regclass
      AND a.attnum > 0
      AND NOT a.attisdropped
    ORDER BY a.attnum
  `, [tableName]);

  return result.rows.map((row: any) => ({
    name: row.column_name,
    type: row.data_type,
    nullable: row.nullable,
    default: row.default_value,
  }));
}

async function getIndexes(pool: { query: (sql: string, params?: any[]) => Promise<any> }, tableName: string): Promise<IndexInfo[]> {
  const result = await pool.query(`
    SELECT
      i.relname AS index_name,
      ix.indisunique AS unique,
      array_agg(a.attname ORDER BY array_position(ix.indkey, a.attnum)) AS columns
    FROM pg_class t
    JOIN pg_index ix ON t.oid = ix.indrelid
    JOIN pg_class i ON i.oid = ix.indexrelid
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(ix.indkey)
    WHERE t.relname = $1
      AND t.relkind = 'r'
      AND NOT ix.indisprimary
    GROUP BY i.relname, ix.indisunique
    ORDER BY i.relname
  `, [tableName]);

  return result.rows.map((row: any) => ({
    name: row.index_name,
    columns: parsePgArray(row.columns),
    unique: row.unique,
  }));
}

async function getPrimaryKey(pool: { query: (sql: string, params?: any[]) => Promise<any> }, tableName: string): Promise<string[]> {
  const result = await pool.query(`
    SELECT a.attname
    FROM pg_class t
    JOIN pg_index ix ON t.oid = ix.indrelid AND ix.indisprimary
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(ix.indkey)
    WHERE t.relname = $1
    ORDER BY array_position(ix.indkey, a.attnum)
  `, [tableName]);

  return result.rows.map((row: any) => row.attname);
}

async function getForeignKeys(pool: { query: (sql: string, params?: any[]) => Promise<any> }, tableName: string): Promise<ForeignKeyInfo[]> {
  const result = await pool.query(`
    SELECT
      c.conname AS fk_name,
      ARRAY(SELECT attname FROM pg_attribute WHERE attrelid = c.conrelid AND attnum = ANY(c.conkey) ORDER BY array_position(c.conkey, attnum)) AS columns,
      rt.relname AS ref_table,
      ARRAY(SELECT attname FROM pg_attribute WHERE attrelid = c.confrelid AND attnum = ANY(c.confkey) ORDER BY array_position(c.confkey, attnum)) AS ref_columns
    FROM pg_constraint c
    JOIN pg_class t ON c.conrelid = t.oid
    JOIN pg_class rt ON c.confrelid = rt.oid
    WHERE t.relname = $1
      AND c.contype = 'f'
    ORDER BY c.conname
  `, [tableName]);

  return result.rows.map((row: any) => ({
    name: row.fk_name,
    columns: parsePgArray(row.columns),
    refTable: row.ref_table,
    refColumns: parsePgArray(row.ref_columns),
  }));
}

async function getViews(pool: { query: (sql: string, params?: any[]) => Promise<any> }): Promise<ViewInfo[]> {
  const result = await pool.query(`
    SELECT
      c.relname AS view_name,
      pg_get_viewdef(c.oid, true) AS view_definition
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'v'
      AND n.nspname = 'public'
    ORDER BY c.relname
  `);

  return result.rows.map((row: any) => ({
    name: row.view_name,
    definition: row.view_definition,
  }));
}

async function getFunctions(pool: { query: (sql: string, params?: any[]) => Promise<any> }): Promise<FunctionInfo[]> {
  const result = await pool.query(`
    SELECT
      p.proname AS function_name,
      pg_get_functiondef(p.oid) AS function_definition
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prokind = 'f'
    ORDER BY p.proname
  `);

  return result.rows.map((row: any) => ({
    name: row.function_name,
    definition: row.function_definition,
  }));
}

async function getEnums(pool: { query: (sql: string, params?: any[]) => Promise<any> }): Promise<EnumInfo[]> {
  const result = await pool.query(`
    SELECT
      t.typname AS enum_name,
      ARRAY_AGG(e.enumlabel ORDER BY e.enumsortorder) AS enum_values
    FROM pg_type t
    JOIN pg_enum e ON t.oid = e.enumtypid
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public'
      AND t.typtype = 'e'
    GROUP BY t.typname
    ORDER BY t.typname
  `);

  return result.rows.map((row: any) => ({
    name: row.enum_name,
    values: parsePgArray(row.enum_values),
  }));
}

function parsePgArray(val: any): string[] {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    // Parse PostgreSQL array format: {VAL1,VAL2,...}
    const inner = val.slice(1, -1); // strip { }
    if (!inner) return [];
    return inner.split(',').map((v) => v.trim());
  }
  return [];
}