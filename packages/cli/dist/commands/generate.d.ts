import type { PodgresConfig } from '../lib/config.js';
export interface GenerateResult {
    name: string;
    path: string;
    sql: string;
}
export declare function generate(config: PodgresConfig, cwd: string): Promise<GenerateResult>;
