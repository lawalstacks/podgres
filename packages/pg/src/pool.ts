// Pool wraps pg's Pool, using our Client class for WebSocket connections.

import { Pool as PgPool } from 'pg';
import { Client } from './client';
import { buildConfig } from './connection';
import type { ConnectionConfig } from './types';

export class Pool extends PgPool {
	constructor(config?: string | PoolConfig) {
		const parsed = buildConfig(config || {});
		super({
			...parsed,
			Client,
		});
	}

}

export type PoolClient = Client;

export interface PoolConfig extends ConnectionConfig {
	max?: number;
	min?: number;
	idleTimeoutMillis?: number;
	reapIntervalMillis?: number;
	createTimeoutMillis?: number;
	destroyTimeoutMillis?: number;
	propagateCreateError?: boolean;
	log?: (...args: any[]) => void;
}
