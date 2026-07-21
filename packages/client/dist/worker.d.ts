import type { QueryResult } from './types';
interface WorkerBindingConfig {
    binding: {
        fetch(input: Request): Promise<Response>;
    };
    databaseId: string;
    apiKey: string;
}
export declare class PodgresWorker {
    private binding;
    private databaseId;
    private apiKey;
    constructor(config: WorkerBindingConfig);
    query<T = any>(sql: string, params?: any[]): Promise<QueryResult<T>>;
}
export {};
