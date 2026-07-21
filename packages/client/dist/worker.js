import { PodgresClientError } from './errors';
export class PodgresWorker {
    binding;
    databaseId;
    apiKey;
    constructor(config) {
        this.binding = config.binding;
        this.databaseId = config.databaseId;
        this.apiKey = config.apiKey;
    }
    async query(sql, params) {
        const resp = await this.binding.fetch(new Request('http://internal/v1/databases/' + this.databaseId + '/query', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + this.apiKey,
            },
            body: JSON.stringify({ sql, params: params ?? [] }),
        }));
        const body = await resp.json();
        if (!resp.ok) {
            throw PodgresClientError.fromResponse(resp, body);
        }
        return body;
    }
}
