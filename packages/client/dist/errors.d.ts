import type { PodgresError } from './types';
export declare class PodgresClientError extends Error {
    code: string;
    status: number;
    sqlState?: string;
    constructor(err: PodgresError);
    static fromResponse(resp: Response, body: any): PodgresClientError;
    static network(error: Error): PodgresClientError;
    static timeout(ms: number): PodgresClientError;
    get isAuthError(): boolean;
    get isRetryable(): boolean;
}
