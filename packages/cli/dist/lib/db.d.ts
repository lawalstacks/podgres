export interface DbClient {
    query: (sql: string, params?: any[]) => Promise<any>;
    release: () => void;
}
export declare function connectDb(url: string): Promise<{
    pool: any;
    client: DbClient;
}>;
export declare function withDb<T>(url: string, fn: (client: DbClient) => Promise<T>): Promise<T>;
