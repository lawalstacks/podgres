import type { PodgresConfig } from '../lib/config.js';
export interface ResetResult {
    applied: {
        id: string;
        name: string;
        executionMs: number;
    }[];
    failed?: {
        id: string;
        error: string;
    };
}
export declare function reset(config: PodgresConfig, opts?: {
    force?: boolean;
}): Promise<ResetResult>;
