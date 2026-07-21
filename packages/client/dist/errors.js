export class PodgresClientError extends Error {
    code;
    status;
    sqlState;
    constructor(err) {
        super(err.message);
        this.name = 'PodgresClientError';
        this.code = err.code;
        this.status = err.status;
        this.sqlState = err.sqlState;
    }
    static fromResponse(resp, body) {
        return new PodgresClientError({
            code: body?.code || 'PODGRES_UNKNOWN',
            message: body?.error || resp.statusText,
            status: resp.status,
            sqlState: body?.sqlState,
        });
    }
    static network(error) {
        return new PodgresClientError({
            code: 'PODGRES_NETWORK_ERROR',
            message: error.message,
            status: 0,
        });
    }
    static timeout(ms) {
        return new PodgresClientError({
            code: 'PODGRES_TIMEOUT',
            message: `Request timed out after ${ms}ms`,
            status: 504,
        });
    }
    get isAuthError() {
        return this.code === 'PODGRES_AUTH_ERROR' || this.status === 401;
    }
    get isRetryable() {
        return this.status >= 500 || this.status === 429 || this.status === 0;
    }
}
