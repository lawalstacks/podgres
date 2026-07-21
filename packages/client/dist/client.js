import { DEFAULT_CONFIG } from './types';
import { PodgresClientError } from './errors';
import { withRetry } from './retry';
export class Podgres {
    config;
    constructor(config) {
        this.config = { ...DEFAULT_CONFIG, ...config };
    }
    get baseUrl() {
        return this.config.baseUrl.replace(/\/$/, '');
    }
    buildUrl() {
        return `${this.baseUrl}/v1/databases/${this.config.databaseId}/query`;
    }
    buildHeaders() {
        return {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${this.config.apiKey}`,
        };
    }
    async query(sql, params) {
        return withRetry(async () => {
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
                return body;
            }
            catch (err) {
                if (err instanceof PodgresClientError)
                    throw err;
                if (err.name === 'AbortError')
                    throw PodgresClientError.timeout(this.config.timeout);
                throw PodgresClientError.network(err);
            }
            finally {
                clearTimeout(timer);
            }
        }, { retries: this.config.retries, delayMs: this.config.retryDelayMs }, (err) => err.isRetryable);
    }
    async raw(sql, params) {
        return this.query(sql, params);
    }
}
