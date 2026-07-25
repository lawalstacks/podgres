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
export declare function introspectSchema(pool: {
    query: (sql: string, params?: any[]) => Promise<any>;
}): Promise<SchemaInfo>;
