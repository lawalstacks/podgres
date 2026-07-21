// HTTP mode — one-shot queries via fetch()
// Similar to Neon's @neondatabase/serverless sql template tag

import { DatabaseError, createErrorFromResponse } from './errors';
import type { QueryResult, FieldDef } from './types';

interface NeonQueryResult {
	rows: any[];
	fields?: Array<{
		name: string;
		tableOID?: number;
		tableAttributeNumber?: number;
		dataTypeOID?: number;
		dataTypeSize?: number;
		typeModifier?: number;
		format?: string | number;
	}>;
	rowCount?: number;
	command?: string;
}

type SqlTemplateValue = string | number | boolean | null | undefined;

function connectionFromEnv(): { url: string; apiKey: string } {
	const url = process.env.PODGRES_URL || process.env.DATABASE_URL || '';
	const apiKey = process.env.PODGRES_API_KEY || '';
	if (!url && !apiKey) {
		throw new Error('PODGRES_URL or DATABASE_URL environment variable required for HTTP mode');
	}
	if (url && !apiKey) {
		return connectionFromUrl(url);
	}
	return { url, apiKey };
}

function buildRequestBody(strings: readonly string[], values: SqlTemplateValue[]): { sql: string; params: any[] } {
	let sql = '';
	const params: any[] = [];

	for (let i = 0; i < strings.length; i++) {
		sql += strings[i];
		if (i < values.length) {
			const val = values[i];
			if (val === null || val === undefined) {
				params.push(null);
			} else if (typeof val === 'object') {
				params.push(val);
			} else {
				params.push(val);
			}
			sql += `$${params.length}`;
		}
	}

	return { sql, params };
}

export type SqlTag = (strings: readonly string[], ...values: SqlTemplateValue[]) => Promise<QueryResult>;

export function neon(connectionString?: string): SqlTag {
	return async function sql(strings: readonly string[], ...values: SqlTemplateValue[]): Promise<QueryResult> {
		const { sql: queryText, params } = buildRequestBody(strings, values);
		const { url, apiKey } = connectionString ? connectionFromUrl(connectionString) : connectionFromEnv();
		return executeQuery(url, apiKey, queryText, params);
	};
}

function connectionFromUrl(connectionString: string): { url: string; apiKey: string } {
	try {
		const parsed = new URL(connectionString);
		const password = parsed.password;
		const dbId = parsed.pathname.replace(/^\//, '');
		const url = `https://${parsed.host}/v1/databases/${dbId}/query`;
		return { url, apiKey: password };
	} catch {
		throw new Error('Invalid PODGRES_URL format');
	}
}

async function executeQuery(url: string, apiKey: string, sql: string, params: any[]): Promise<QueryResult> {
	const response = await fetch(url, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${apiKey}`,
		},
		body: JSON.stringify({ sql, params }),
	});

	if (!response.ok) {
		const err = await response.json().catch(() => ({ error: response.statusText }));
		throw createErrorFromResponse({ ...err, status: response.status });
	}

	const data: NeonQueryResult = await response.json();

	return {
		rows: data.rows || [],
		fields: (data.fields || []).map((f: any): FieldDef => ({
			name: f.name || '',
			tableID: f.tableOID || 0,
			columnID: f.tableAttributeNumber || 0,
			dataTypeID: f.dataTypeOID || 0,
			dataTypeSize: f.dataTypeSize || 0,
			dataTypeModifier: f.typeModifier || 0,
			format: typeof f.format === 'number' ? (f.format === 0 ? 'text' : 'binary') : f.format || 'text',
		})),
		rowCount: data.rowCount ?? data.rows?.length ?? 0,
		command: data.command || '',
		oid: 0,
	};
}

export const sql: SqlTag = Object.assign(
	async function sql(strings: readonly string[], ...values: SqlTemplateValue[]): Promise<QueryResult> {
		const fn = neon();
		return fn(strings, ...values);
	},
	{ neon },
);
