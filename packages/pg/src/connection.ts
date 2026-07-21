import type { ConnectionConfig } from './types';
export type { ConnectionConfig };

export interface ParsedConnectionString {
	user: string;
	password: string;
	host: string;
	port: number;
	database: string;
	apiKey: string;
	databaseId: string;
	wsUrl: string;
}

export function parseConnectionString(str: string): ParsedConnectionString {
	const url = new URL(str);

	const user = decodeURIComponent(url.username || '');
	const password = decodeURIComponent(url.password || '');
	const host = url.hostname;
	const port = parseInt(url.port || '443', 10);
	const database = decodeURIComponent(url.pathname.replace(/^\//, '') || '');
	const apiKey = password;
	const databaseId = database;

	const wsUrl = `wss://${host}:${port}/v1/databases/${databaseId}/ws`;

	return { user, password, host, port, database, apiKey, databaseId, wsUrl };
}

export function buildConfig(config: string | ConnectionConfig): ConnectionConfig & { _wsUrl?: string; _apiKey?: string; _databaseId?: string } {
	if (typeof config === 'string') {
		const parsed = parseConnectionString(config);
		return {
			user: parsed.user,
			password: parsed.password,
			host: parsed.host,
			port: parsed.port,
			database: parsed.database,
			connectionString: config,
			_apiKey: parsed.apiKey,
			_databaseId: parsed.databaseId,
			_wsUrl: parsed.wsUrl,
		};
	}

	const cfg: ConnectionConfig & { _wsUrl?: string; _apiKey?: string; _databaseId?: string } = { ...config };

	if (cfg.connectionString) {
		const parsed = parseConnectionString(cfg.connectionString);
		if (!cfg.user) cfg.user = parsed.user;
		if (!cfg.password) cfg.password = parsed.password;
		if (!cfg.host) cfg.host = parsed.host;
		if (!cfg.port) cfg.port = parsed.port;
		if (!cfg.database) cfg.database = parsed.database;
		cfg._apiKey = parsed.apiKey;
		cfg._databaseId = parsed.databaseId;
		cfg._wsUrl = cfg._wsUrl || parsed.wsUrl;
	}

	if (!cfg._wsUrl && cfg.host && cfg.database) {
		cfg._wsUrl = `wss://${cfg.host}:${cfg.port || 443}/v1/databases/${cfg.database}/ws`;
	}

	if (cfg.password) cfg._apiKey = cfg.password;

	return cfg;
}
