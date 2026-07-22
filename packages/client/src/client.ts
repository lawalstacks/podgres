import type { PodgresConfig, QueryResult } from './types';
import { DEFAULT_CONFIG } from './types';
import { PodgresClientError } from './errors';
import { withRetry } from './retry';

export class Podgres {
	private config: PodgresConfig;

	constructor(config: PodgresConfig | string) {
		if (typeof config === 'string') {
			config = Podgres.parseConnectionString(config);
		} else if (config.connectionString) {
			const parsed = Podgres.parseConnectionString(config.connectionString);
			config = { ...parsed, ...config };
		}
		this.config = { ...DEFAULT_CONFIG, ...config };
	}

	static parseConnectionString(url: string): PodgresConfig {
		const parsed = new URL(url);
		const databaseId = parsed.pathname.replace(/^\//, '');
		const apiKey = decodeURIComponent(parsed.password || parsed.username);
		const baseUrl = `https://${parsed.hostname}${parsed.port ? ':' + parsed.port : ''}`;
		return { databaseId, apiKey, baseUrl };
	}

	private get baseUrl(): string {
		return this.config.baseUrl!.replace(/\/$/, '');
	}

	private buildUrl(): string {
		const endpoint = this.config.endpoint || 'query';
		return `${this.baseUrl}/v1/databases/${this.config.databaseId}/${endpoint}`;
	}

	private buildHeaders(): Record<string, string> {
		return {
			'Content-Type': 'application/json',
			'Authorization': `Bearer ${this.config.apiKey}`,
		};
	}

	async query<T = any>(sql: string, params?: any[], options?: { method?: string; headers?: Record<string, string> }): Promise<QueryResult<T>> {
		return withRetry(
			async () => {
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), this.config.timeout);

				try {
				const resp = await fetch(this.buildUrl(), {
					method: 'POST',
					headers: { ...this.buildHeaders(), ...options?.headers },
					body: JSON.stringify({ sql, params: params ?? [], method: options?.method }),
						signal: controller.signal,
					});

					const body = await resp.json();

					if (!resp.ok) {
						throw PodgresClientError.fromResponse(resp, body);
					}

					return body as QueryResult<T>;
				} catch (err: any) {
					if (err instanceof PodgresClientError) throw err;
					if (err.name === 'AbortError') throw PodgresClientError.timeout(this.config.timeout!);
					throw PodgresClientError.network(err);
				} finally {
					clearTimeout(timer);
				}
			},
			{ retries: this.config.retries!, delayMs: this.config.retryDelayMs! },
			(err) => err.isRetryable,
		);
	}

	async raw(sql: string, params?: any[]): Promise<any> {
		return this.query(sql, params);
	}
}
