import type { PodgresConfig, QueryResult } from './types';
import { DEFAULT_CONFIG } from './types';
import { PodgresClientError } from './errors';
import { withRetry } from './retry';

export class Podgres {
	private config: PodgresConfig;

	constructor(config: PodgresConfig) {
		this.config = { ...DEFAULT_CONFIG, ...config };
	}

	private get baseUrl(): string {
		return this.config.baseUrl!.replace(/\/$/, '');
	}

	private buildUrl(): string {
		return `${this.baseUrl}/v1/databases/${this.config.databaseId}/query`;
	}

	private buildHeaders(): Record<string, string> {
		return {
			'Content-Type': 'application/json',
			'Authorization': `Bearer ${this.config.apiKey}`,
		};
	}

	async query<T = any>(sql: string, params?: any[]): Promise<QueryResult<T>> {
		return withRetry(
			async () => {
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), this.config.timeout);

				try {
					const resp = await fetch(this.buildUrl(), {
						method: 'POST',
						headers: this.buildHeaders(),
						body: JSON.stringify({ sql, params: params ?? [] }),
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
