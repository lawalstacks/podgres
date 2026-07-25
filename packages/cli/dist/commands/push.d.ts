import type { PodgresConfig } from '../lib/config.js';
export interface PushResult {
    sql: string;
    executionMs: number;
    statements: number;
}
export declare function push(config: PodgresConfig, cwd: string, opts?: {
    acceptDataLoss?: boolean;
}): Promise<PushResult>;
