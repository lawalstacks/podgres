import { DEFAULT_CONFIG } from './types';
import { PodgresClientError } from './errors';
import { withRetry } from './retry';
export class Podgres {
    config;
    constructor(config) {
        if (typeof config === 'string') {
            config = Podgres.parseConnectionString(config);
        }
        else if (config.connectionString) {
            const parsed = Podgres.parseConnectionString(config.connectionString);
            config = { ...parsed, ...config };
        }
        this.config = { ...DEFAULT_CONFIG, ...config };
    }
    static parseConnectionString(url) {
        const parsed = new URL(url);
        const databaseId = parsed.pathname.replace(/^\//, '');
        const apiKey = decodeURIComponent(parsed.password || parsed.username);
        const baseUrl = `https://${parsed.hostname}${parsed.port ? ':' + parsed.port : ''}`;
        return { databaseId, apiKey, baseUrl };
    }
    get baseUrl() {
        return this.config.baseUrl.replace(/\/$/, '');
    }
    buildUrl() {
        const endpoint = this.config.endpoint || 'query';
        return `${this.baseUrl}/v1/databases/${this.config.databaseId}/${endpoint}`;
    }
    buildHeaders() {
        return {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${this.config.apiKey}`,
        };
    }
    async query(sql, params, options) {
        return withRetry(async () => {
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
