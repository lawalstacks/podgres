import type { PodgresConfig } from '../lib/config.js';
export interface StatusResult {
    migrationsOnDisk: number;
    applied: string[];
    pending: string[];
    checksumMismatch: string[];
    upToDate: boolean;
}
export declare function status(config: PodgresConfig): Promise<StatusResult>;
