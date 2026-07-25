import type { PodgresConfig } from '../lib/config.js';
export interface DevOpts {
    branch?: string;
    mask?: string;
    list?: boolean;
    delete?: string;
    reuse?: boolean;
}
export interface DevResult {
    action: 'started' | 'listed' | 'deleted' | 'error';
    branch?: string;
    connectionString?: string;
    branches?: string[];
    message?: string;
}
export declare function dev(config: PodgresConfig, opts: DevOpts): Promise<DevResult>;
