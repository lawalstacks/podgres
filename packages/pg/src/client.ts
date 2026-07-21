// Client wraps pg's Client, injecting WebSocket config before connection.

import { Client as PgClient } from 'pg';
import { setWSConfig } from './socket';
import type { ConnectionConfig } from './connection';
import { buildConfig } from './connection';

export class Client extends PgClient {
	constructor(config?: string | ConnectionConfig) {
		const parsed = buildConfig(config || {});
		const { connectionString: _, ...clientConfig } = parsed;
		super({ ...clientConfig, database: 'podgres', ssl: false });

		if (parsed._wsUrl && parsed._apiKey) {
			setWSConfig(parsed._wsUrl, parsed._apiKey);
		}
	}
}
