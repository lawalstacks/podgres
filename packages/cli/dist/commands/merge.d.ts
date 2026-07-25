import type { PodgresConfig } from '../lib/config.js';
export interface MergeOpts {
    branch?: string;
    into?: string;
    apply?: boolean;
    force?: boolean;
    data?: boolean;
    diff?: boolean;
    output?: string;
    verify?: boolean;
    rollback?: boolean;
    excludeTable?: string;
    excludeDataTable?: string;
    stopOnError?: boolean;
}
export interface MergeResult {
    action: 'preview' | 'applied' | 'verified' | 'error';
    source: string;
    target: string;
    statements?: number;
    sql?: string;
    message?: string;
}
export declare function merge(config: PodgresConfig, opts: MergeOpts): Promise<MergeResult>;
