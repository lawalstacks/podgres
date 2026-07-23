import type { PodgresConfig } from '../lib/config.js';
export interface MigrateResult {
    applied: {
        id: string;
        name: string;
        executionMs: number;
    }[];
    skipped: string[];
    failed?: {
        id: string;
        error: string;
    };
}
export declare function migrate(config: PodgresConfig, opts?: {
    dryRun?: boolean;
}): Promise<MigrateResult>;
