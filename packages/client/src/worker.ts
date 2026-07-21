import type { QueryResult } from './types';
import { PodgresClientError } from './errors';

interface WorkerBindingConfig {
	binding: { fetch(input: Request): Promise<Response> };
	databaseId: string;
	apiKey: string;
}

export class PodgresWorker {
	private binding: { fetch(input: Request): Promise<Response> };
	private databaseId: string;
	private apiKey: string;

	constructor(config: WorkerBindingConfig) {
		this.binding = config.binding;
		this.databaseId = config.databaseId;
		this.apiKey = config.apiKey;
	}

	async query<T = any>(sql: string, params?: any[]): Promise<QueryResult<T>> {
		const resp = await this.binding.fetch(new Request(
			'http://internal/v1/databases/' + this.databaseId + '/query',
			{
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Authorization': 'Bearer ' + this.apiKey,
				},
				body: JSON.stringify({ sql, params: params ?? [] }),
			},
		));

		const body = await resp.json();

		if (!resp.ok) {
			throw PodgresClientError.fromResponse(resp, body);
		}

		return body as QueryResult<T>;
	}
}
