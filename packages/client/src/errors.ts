import type { PodgresError } from './types';

export class PodgresClientError extends Error {
	code: string;
	status: number;
	sqlState?: string;

	constructor(err: PodgresError) {
		super(err.message);
		this.name = 'PodgresClientError';
		this.code = err.code;
		this.status = err.status;
		this.sqlState = err.sqlState;
	}

	static fromResponse(resp: Response, body: any): PodgresClientError {
		return new PodgresClientError({
			code: body?.code || 'PODGRES_UNKNOWN',
			message: body?.error || resp.statusText,
			status: resp.status,
			sqlState: body?.sqlState,
		});
	}

	static network(error: Error): PodgresClientError {
		return new PodgresClientError({
			code: 'PODGRES_NETWORK_ERROR',
			message: error.message,
			status: 0,
		});
	}

	static timeout(ms: number): PodgresClientError {
		return new PodgresClientError({
			code: 'PODGRES_TIMEOUT',
			message: `Request timed out after ${ms}ms`,
			status: 504,
		});
	}

	get isAuthError(): boolean {
		return this.code === 'PODGRES_AUTH_ERROR' || this.status === 401;
	}

	get isRetryable(): boolean {
		return this.status >= 500 || this.status === 429 || this.status === 0;
	}
}
