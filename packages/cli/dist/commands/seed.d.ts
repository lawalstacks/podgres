import type { PodgresConfig } from '../lib/config.js';
export interface SeedOpts {
    branch?: string;
    into?: string;
    truncate?: boolean;
    verify?: boolean;
    deepVerify?: boolean;
    verifyOnly?: boolean;
}
export interface SeedResult {
    tables: number;
    rows: number;
    ms: number;
    verified?: boolean;
    deepVerified?: boolean;
    mismatches?: string[];
    deepMismatches?: string[];
}
export declare function seed(config: PodgresConfig, opts: SeedOpts): Promise<SeedResult>;
