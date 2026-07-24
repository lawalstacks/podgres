import type { PodgresConfig } from '../lib/config.js';
export interface SeedOpts {
    branch?: string;
    into?: string;
    truncate?: boolean;
    verify?: boolean;
}
export interface SeedResult {
    tables: number;
    rows: number;
    ms: number;
    verified?: boolean;
    mismatches?: string[];
}
export declare function seed(config: PodgresConfig, opts: SeedOpts): Promise<SeedResult>;
