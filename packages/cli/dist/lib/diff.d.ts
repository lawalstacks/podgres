import type { SchemaInfo } from './introspect.js';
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
    primaryKey: {
        type: ChangeType;
        columns: string[];
    } | null;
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
export declare function diffSchema(source: SchemaInfo, target: SchemaInfo): SchemaDiff;
export declare function hasDestructiveChanges(diff: SchemaDiff): boolean;
