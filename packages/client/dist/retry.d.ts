export interface RetryOptions {
    retries: number;
    delayMs: number;
}
export declare function withRetry<T>(fn: () => Promise<T>, options: RetryOptions, shouldRetry: (err: any) => boolean): Promise<T>;
