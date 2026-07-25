import type {
  SchemaDiff,
  TableDiff,
  ColumnDiff,
  IndexDiff,
  ForeignKeyDiff,
  ViewDiff,
  FunctionDiff,
  EnumDiff,
} from './diff.js';

export interface SqlStatement {
  sql: string;
  risk: 'SAFE' | 'WARNING' | 'DESTRUCTIVE';
  description: string;
}

export function generateMigration(diff: SchemaDiff): SqlStatement[] {
  const statements: SqlStatement[] = [];

  // Order: enums, tables (CREATE), FKs (all at once after tables), columns, indexes, views, functions
  // Then: alters
  // Finally: drops (reverse order)

  // 1. CREATE enums
  for (const enumDiff of diff.enums.filter((e) => e.type === 'add')) {
    statements.push(createEnum(enumDiff));
  }

  // 2. CREATE tables
  for (const table of diff.tables.filter((t) => t.type === 'add')) {
    statements.push(...createTable(table));
  }

  // 3. ADD foreign keys (after ALL tables exist)
  for (const table of diff.tables.filter((t) => t.type === 'add')) {
    for (const fk of table.foreignKeys) {
      statements.push(addForeignKey(table.name, fk));
    }
  }

  // 4. ADD columns
  for (const table of diff.tables.filter((t) => t.type === 'alter')) {
    for (const col of table.columns.filter((c) => c.type === 'add')) {
      statements.push(addColumn(table.name, col));
    }
  }

  // 5. ADD indexes
  for (const table of diff.tables.filter((t) => t.type === 'alter')) {
    for (const idx of table.indexes.filter((i) => i.type === 'add')) {
      statements.push(addIndex(table.name, idx));
    }
  }

  // 6. ADD foreign keys (alter tables)
  for (const table of diff.tables.filter((t) => t.type === 'alter')) {
    for (const fk of table.foreignKeys.filter((f) => f.type === 'add')) {
      statements.push(addForeignKey(table.name, fk));
    }
  }

  // 7. ALTER columns
  for (const table of diff.tables.filter((t) => t.type === 'alter')) {
    for (const col of table.columns.filter((c) => c.type === 'alter')) {
      statements.push(alterColumn(table.name, col));
    }
  }

  // 8. ALTER primary keys
  for (const table of diff.tables.filter((t) => t.type === 'alter')) {
    if (table.primaryKey) {
      statements.push(alterPrimaryKey(table.name, table.primaryKey));
    }
  }

  // 9. DROP foreign keys
  for (const table of diff.tables.filter((t) => t.type === 'alter')) {
    for (const fk of table.foreignKeys.filter((f) => f.type === 'drop')) {
      statements.push(dropForeignKey(table.name, fk));
    }
  }

  // 10. DROP indexes
  for (const table of diff.tables.filter((t) => t.type === 'alter')) {
    for (const idx of table.indexes.filter((i) => i.type === 'drop')) {
      statements.push(dropIndex(idx));
    }
  }

  // 11. DROP columns
  for (const table of diff.tables.filter((t) => t.type === 'alter')) {
    for (const col of table.columns.filter((c) => c.type === 'drop')) {
      statements.push(dropColumn(table.name, col));
    }
  }

  // 12. CREATE/ALTER views
  for (const view of diff.views.filter((v) => v.type === 'add' || v.type === 'alter')) {
    statements.push(createOrAlterView(view));
  }

  // 13. CREATE/ALTER functions
  for (const fn of diff.functions.filter((f) => f.type === 'add' || f.type === 'alter')) {
    statements.push(createOrAlterFunction(fn));
  }

  // 14. ALTER enums (add values)
  for (const enumDiff of diff.enums.filter((e) => e.type === 'alter')) {
    statements.push(...alterEnum(enumDiff));
  }

  // 15. DROP views
  for (const view of diff.views.filter((v) => v.type === 'drop')) {
    statements.push(dropView(view));
  }

  // 15. DROP functions
  for (const fn of diff.functions.filter((f) => f.type === 'drop')) {
    statements.push(dropFunction(fn));
  }

  // 16. DROP tables (reverse dependency order)
  for (const table of diff.tables.filter((t) => t.type === 'drop').reverse()) {
    statements.push(dropTable(table));
  }

  // 17. DROP enums
  for (const enumDiff of diff.enums.filter((e) => e.type === 'drop')) {
    statements.push(dropEnum(enumDiff));
  }

  return statements;
}

function createEnum(e: EnumDiff): SqlStatement {
  const values = e.newValues!.map((v) => `'${v}'`).join(', ');
  return {
    sql: `CREATE TYPE "public"."${e.name}" AS ENUM (${values});`,
    risk: 'SAFE',
    description: `Create enum type "${e.name}"`,
  };
}

function createTable(table: TableDiff): SqlStatement[] {
  const stmts: SqlStatement[] = [];
  const cols = table.columns
    .map((c) => {
      // Detect serial pattern: integer + nextval('..._id_seq'::regclass)
      const serialMatch = c.newType === 'integer' && c.default && /^nextval\('[^']+_id_seq'::regclass\)$/.test(c.default);
      if (serialMatch) return '  ' + `"${c.name}" SERIAL`;
      const parts = [`"${c.name}" ${c.newType}`];
      if (c.nullable === false) parts.push('NOT NULL');
      if (c.default !== null && c.default !== undefined) parts.push(`DEFAULT ${c.default}`);
      return '  ' + parts.join(' ');
    })
    .join(',\n');

  let sql = `CREATE TABLE "public"."${table.name}" (\n${cols}\n);`;

  if (table.primaryKey && table.primaryKey.type === 'add') {
    sql += `\nALTER TABLE "public"."${table.name}" ADD PRIMARY KEY ("${table.primaryKey.columns.join('", "')}");`;
  }

  stmts.push({
    sql,
    risk: 'SAFE',
    description: `Create table "${table.name}"`,
  });

  for (const idx of table.indexes) {
    stmts.push(addIndex(table.name, idx));
  }

  // FKs emitted separately after all tables are created

  return stmts;
}

function addColumn(tableName: string, col: ColumnDiff): SqlStatement {
  const parts = [`"${col.name}" ${col.newType}`];
  if (col.nullable === false) parts.push('NOT NULL');
  if (col.default !== null && col.default !== undefined) parts.push(`DEFAULT ${col.default}`);
  return {
    sql: `ALTER TABLE "public"."${tableName}" ADD COLUMN ${parts.join(' ')};`,
    risk: 'SAFE',
    description: `Add column "${col.name}" to "${tableName}"`,
  };
}

function addIndex(tableName: string, idx: IndexDiff): SqlStatement {
  const unique = idx.unique ? 'UNIQUE ' : '';
  return {
    sql: `CREATE ${unique}INDEX "${idx.name}" ON "public"."${tableName}" ("${idx.columns.join('", "')}");`,
    risk: 'WARNING',
    description: `Add index "${idx.name}" on "${tableName}"`,
  };
}

function addForeignKey(tableName: string, fk: ForeignKeyDiff): SqlStatement {
  return {
    sql: `ALTER TABLE "public"."${tableName}" ADD CONSTRAINT "${fk.name}" FOREIGN KEY ("${fk.columns.join('", "')}") REFERENCES "public"."${fk.refTable}" ("${fk.refColumns.join('", "')}");`,
    risk: 'WARNING',
    description: `Add foreign key "${fk.name}" on "${tableName}"`,
  };
}

function alterColumn(tableName: string, col: ColumnDiff): SqlStatement {
  return {
    sql: `ALTER TABLE "public"."${tableName}" ALTER COLUMN "${col.name}" TYPE ${col.newType!} USING "${col.name}"::${col.newType!};`,
    risk: 'WARNING',
    description: `Alter column "${col.name}" type on "${tableName}"`,
  };
}

function alterPrimaryKey(tableName: string, pk: { type: string; columns: string[] }): SqlStatement {
  if (pk.type === 'drop') {
    return {
      sql: `ALTER TABLE "public"."${tableName}" DROP CONSTRAINT "${tableName}_pkey";`,
      risk: 'DESTRUCTIVE',
      description: `Drop primary key on "${tableName}"`,
    };
  }
  return {
    sql: `ALTER TABLE "public"."${tableName}" ADD PRIMARY KEY ("${pk.columns.join('", "')}");`,
    risk: 'WARNING',
    description: `Add primary key on "${tableName}"`,
  };
}

function dropForeignKey(tableName: string, fk: ForeignKeyDiff): SqlStatement {
  return {
    sql: `ALTER TABLE "public"."${tableName}" DROP CONSTRAINT "${fk.name}";`,
    risk: 'DESTRUCTIVE',
    description: `Drop foreign key "${fk.name}" on "${tableName}"`,
  };
}

function dropIndex(idx: IndexDiff): SqlStatement {
  return {
    sql: `DROP INDEX "${idx.name}";`,
    risk: 'WARNING',
    description: `Drop index "${idx.name}"`,
  };
}

function dropColumn(tableName: string, col: ColumnDiff): SqlStatement {
  return {
    sql: `ALTER TABLE "public"."${tableName}" DROP COLUMN "${col.name}";`,
    risk: 'DESTRUCTIVE',
    description: `Drop column "${col.name}" from "${tableName}"`,
  };
}

function createOrAlterView(view: ViewDiff): SqlStatement {
  const def = view.newDefinition!.replace(/;\s*$/, '');
  return {
    sql: `CREATE OR REPLACE VIEW "public"."${view.name}" AS ${def};`,
    risk: 'SAFE',
    description: `${view.type === 'add' ? 'Create' : 'Update'} view "${view.name}"`,
  };
}

function createOrAlterFunction(fn: FunctionDiff): SqlStatement {
  return {
    sql: fn.newDefinition! + ';',
    risk: 'SAFE',
    description: `${fn.type === 'add' ? 'Create' : 'Update'} function "${fn.name}"`,
  };
}

function alterEnum(e: EnumDiff): SqlStatement[] {
  const stmts: SqlStatement[] = [];
  const newValues = e.newValues || [];
  const oldValues = e.oldValues || [];
  const added = newValues.filter((v) => !oldValues.includes(v));

  for (const val of added) {
    stmts.push({
      sql: `ALTER TYPE "public"."${e.name}" ADD VALUE '${val}';`,
      risk: 'SAFE',
      description: `Add value '${val}' to enum "${e.name}"`,
    });
  }

  return stmts;
}

function dropView(view: ViewDiff): SqlStatement {
  return {
    sql: `DROP VIEW "public"."${view.name}";`,
    risk: 'DESTRUCTIVE',
    description: `Drop view "${view.name}"`,
  };
}

function dropFunction(fn: FunctionDiff): SqlStatement {
  return {
    sql: `DROP FUNCTION "public"."${fn.name}"();`,
    risk: 'DESTRUCTIVE',
    description: `Drop function "${fn.name}"`,
  };
}

function dropTable(table: TableDiff): SqlStatement {
  return {
    sql: `DROP TABLE "public"."${table.name}";`,
    risk: 'DESTRUCTIVE',
    description: `Drop table "${table.name}"`,
  };
}

function dropEnum(e: EnumDiff): SqlStatement {
  return {
    sql: `DROP TYPE "public"."${e.name}";`,
    risk: 'DESTRUCTIVE',
    description: `Drop enum type "${e.name}"`,
  };
}

export function wrapInTransaction(statements: SqlStatement[]): string {
  if (statements.length === 0) return '';
  return `BEGIN;\n${statements.map((s) => s.sql).join('\n')}\nCOMMIT;`;
}