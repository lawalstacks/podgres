import type { SchemaInfo, TableInfo, ViewInfo, FunctionInfo, EnumInfo } from './introspect.js';

export type ChangeType = 'add' | 'drop' | 'alter';

export interface SchemaDiff {
  tables: TableDiff[];
  views: ViewDiff[];
  functions: FunctionDiff[];
  enums: EnumDiff[];
}

export interface TableDiff {
  type: ChangeType;
  name: string;
  columns: ColumnDiff[];
  indexes: IndexDiff[];
  primaryKey: { type: ChangeType; columns: string[] } | null;
  foreignKeys: ForeignKeyDiff[];
}

export interface ColumnDiff {
  type: ChangeType;
  name: string;
  oldType?: string;
  newType?: string;
  nullable?: boolean;
  default?: string | null;
}

export interface IndexDiff {
  type: ChangeType;
  name: string;
  columns: string[];
  unique: boolean;
}

export interface ForeignKeyDiff {
  type: ChangeType;
  name: string;
  columns: string[];
  refTable: string;
  refColumns: string[];
}

export interface ViewDiff {
  type: ChangeType;
  name: string;
  oldDefinition?: string;
  newDefinition?: string;
}

export interface FunctionDiff {
  type: ChangeType;
  name: string;
  oldDefinition?: string;
  newDefinition?: string;
}

export interface EnumDiff {
  type: ChangeType;
  name: string;
  oldValues?: string[];
  newValues?: string[];
}

export function diffSchema(source: SchemaInfo, target: SchemaInfo): SchemaDiff {
  const tables = diffTables(source.tables, target.tables);
  const views = diffViews(source.views, target.views);
  const functions = diffFunctions(source.functions, target.functions);
  const enums = diffEnums(source.enums, target.enums);

  return { tables, views, functions, enums };
}

function diffTables(sourceTables: TableInfo[], targetTables: TableInfo[]): TableDiff[] {
  const diffs: TableDiff[] = [];
  const sourceMap = new Map(sourceTables.map((t) => [t.name, t]));
  const targetMap = new Map(targetTables.map((t) => [t.name, t]));

  // Tables in source but not target (ADD)
  for (const [name, table] of sourceMap) {
    if (!targetMap.has(name)) {
      diffs.push({
        type: 'add',
        name,
        columns: table.columns.map((c) => ({
          type: 'add' as ChangeType,
          name: c.name,
          newType: c.type,
          nullable: c.nullable,
          default: c.default,
        })),
        indexes: table.indexes.map((i) => ({
          type: 'add' as ChangeType,
          name: i.name,
          columns: i.columns,
          unique: i.unique,
        })),
        primaryKey: table.primaryKey.length > 0
          ? { type: 'add', columns: table.primaryKey }
          : null,
        foreignKeys: table.foreignKeys.map((fk) => ({
          type: 'add' as ChangeType,
          name: fk.name,
          columns: fk.columns,
          refTable: fk.refTable,
          refColumns: fk.refColumns,
        })),
      });
    }
  }

  // Tables in target but not source (DROP)
  for (const [name] of targetMap) {
    if (!sourceMap.has(name)) {
      diffs.push({
        type: 'drop',
        name,
        columns: [],
        indexes: [],
        primaryKey: null,
        foreignKeys: [],
      });
    }
  }

  // Tables in both (ALTER)
  for (const [name, sourceTable] of sourceMap) {
    const targetTable = targetMap.get(name);
    if (!targetTable) continue;

    const columns = diffColumns(sourceTable, targetTable);
    const indexes = diffIndexes(sourceTable, targetTable);
    const primaryKey = diffPrimaryKey(sourceTable, targetTable);
    const foreignKeys = diffForeignKeys(sourceTable, targetTable);

    if (columns.length > 0 || indexes.length > 0 || primaryKey || foreignKeys.length > 0) {
      diffs.push({
        type: 'alter',
        name,
        columns,
        indexes,
        primaryKey,
        foreignKeys,
      });
    }
  }

  return diffs;
}

function diffColumns(source: TableInfo, target: TableInfo): ColumnDiff[] {
  const diffs: ColumnDiff[] = [];
  const sourceMap = new Map(source.columns.map((c) => [c.name, c]));
  const targetMap = new Map(target.columns.map((c) => [c.name, c]));

  for (const [name, col] of sourceMap) {
    if (!targetMap.has(name)) {
      diffs.push({
        type: 'add',
        name,
        newType: col.type,
        nullable: col.nullable,
        default: col.default,
      });
    }
  }

  for (const [name] of targetMap) {
    if (!sourceMap.has(name)) {
      diffs.push({ type: 'drop', name });
    }
  }

  for (const [name, sourceCol] of sourceMap) {
    const targetCol = targetMap.get(name);
    if (!targetCol) continue;

    if (sourceCol.type !== targetCol.type) {
      diffs.push({
        type: 'alter',
        name,
        oldType: sourceCol.type,
        newType: sourceCol.type,
      });
    } else if (sourceCol.nullable !== targetCol.nullable || sourceCol.default !== targetCol.default) {
      // Skip default/nullable-only diffs — not safe to ALTER in a generic migration
    }
  }

  return diffs;
}

function diffIndexes(source: TableInfo, target: TableInfo): IndexDiff[] {
  const diffs: IndexDiff[] = [];
  const sourceMap = new Map(source.indexes.map((i) => [i.name, i]));
  const targetMap = new Map(target.indexes.map((i) => [i.name, i]));

  for (const [name, idx] of sourceMap) {
    if (!targetMap.has(name)) {
      diffs.push({ type: 'add', name, columns: idx.columns, unique: idx.unique });
    }
  }

  for (const [name] of targetMap) {
    if (!sourceMap.has(name)) {
      diffs.push({ type: 'drop', name, columns: [], unique: false });
    }
  }

  return diffs;
}

function diffPrimaryKey(source: TableInfo, target: TableInfo): { type: ChangeType; columns: string[] } | null {
  const sourcePk = source.primaryKey.sort().join(',');
  const targetPk = target.primaryKey.sort().join(',');

  if (sourcePk === targetPk) return null;

  if (sourcePk && !targetPk) {
    return { type: 'add', columns: source.primaryKey };
  }

  if (!sourcePk && targetPk) {
    return { type: 'drop', columns: target.primaryKey };
  }

  return { type: 'alter', columns: source.primaryKey };
}

function diffForeignKeys(source: TableInfo, target: TableInfo): ForeignKeyDiff[] {
  const diffs: ForeignKeyDiff[] = [];
  const sourceMap = new Map(source.foreignKeys.map((fk) => [fk.name, fk]));
  const targetMap = new Map(target.foreignKeys.map((fk) => [fk.name, fk]));

  for (const [name, fk] of sourceMap) {
    if (!targetMap.has(name)) {
      diffs.push({
        type: 'add',
        name,
        columns: fk.columns,
        refTable: fk.refTable,
        refColumns: fk.refColumns,
      });
    }
  }

  for (const [name] of targetMap) {
    if (!sourceMap.has(name)) {
      diffs.push({ type: 'drop', name, columns: [], refTable: '', refColumns: [] });
    }
  }

  return diffs;
}

function diffViews(sourceViews: ViewInfo[], targetViews: ViewInfo[]): ViewDiff[] {
  const diffs: ViewDiff[] = [];
  const sourceMap = new Map(sourceViews.map((v) => [v.name, v]));
  const targetMap = new Map(targetViews.map((v) => [v.name, v]));

  for (const [name, view] of sourceMap) {
    if (!targetMap.has(name)) {
      diffs.push({ type: 'add', name, newDefinition: view.definition });
    } else if (view.definition !== targetMap.get(name)!.definition) {
      diffs.push({
        type: 'alter',
        name,
        oldDefinition: targetMap.get(name)!.definition,
        newDefinition: view.definition,
      });
    }
  }

  for (const [name] of targetMap) {
    if (!sourceMap.has(name)) {
      diffs.push({ type: 'drop', name });
    }
  }

  return diffs;
}

function diffFunctions(sourceFunctions: FunctionInfo[], targetFunctions: FunctionInfo[]): FunctionDiff[] {
  const diffs: FunctionDiff[] = [];
  const sourceMap = new Map(sourceFunctions.map((f) => [f.name, f]));
  const targetMap = new Map(targetFunctions.map((f) => [f.name, f]));

  for (const [name, fn] of sourceMap) {
    if (!targetMap.has(name)) {
      diffs.push({ type: 'add', name, newDefinition: fn.definition });
    } else if (fn.definition !== targetMap.get(name)!.definition) {
      diffs.push({
        type: 'alter',
        name,
        oldDefinition: targetMap.get(name)!.definition,
        newDefinition: fn.definition,
      });
    }
  }

  for (const [name] of targetMap) {
    if (!sourceMap.has(name)) {
      diffs.push({ type: 'drop', name });
    }
  }

  return diffs;
}

function diffEnums(sourceEnums: EnumInfo[], targetEnums: EnumInfo[]): EnumDiff[] {
  const diffs: EnumDiff[] = [];
  const sourceMap = new Map(sourceEnums.map((e) => [e.name, e]));
  const targetMap = new Map(targetEnums.map((e) => [e.name, e]));

  for (const [name, enumInfo] of sourceMap) {
    if (!targetMap.has(name)) {
      diffs.push({ type: 'add', name, newValues: enumInfo.values });
    } else {
      const sourceVals = enumInfo.values.join(',');
      const targetVals = targetMap.get(name)!.values.join(',');
      if (sourceVals !== targetVals) {
        diffs.push({
          type: 'alter',
          name,
          oldValues: targetMap.get(name)!.values,
          newValues: enumInfo.values,
        });
      }
    }
  }

  for (const [name] of targetMap) {
    if (!sourceMap.has(name)) {
      diffs.push({ type: 'drop', name });
    }
  }

  return diffs;
}

export function hasDestructiveChanges(diff: SchemaDiff): boolean {
  for (const table of diff.tables) {
    if (table.type === 'drop') return true;
    for (const col of table.columns) {
      if (col.type === 'drop') return true;
    }
    for (const idx of table.indexes) {
      if (idx.type === 'drop') return true;
    }
  }
  for (const view of diff.views) {
    if (view.type === 'drop') return true;
  }
  for (const fn of diff.functions) {
    if (fn.type === 'drop') return true;
  }
  for (const enumInfo of diff.enums) {
    if (enumInfo.type === 'drop') return true;
  }
  return false;
}