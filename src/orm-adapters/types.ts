export interface FieldInfo {
	name: string;
	dataTypeID: number;
	format?: 'text' | 'binary';
}

export interface QueryResult {
	rows: any[];
	fields?: FieldInfo[];
	rowCount?: number;
	affectedRows?: number;
	command?: string;
}

export interface AdapterRequest {
	sql: string;
	params?: any[];
}

export interface AdapterResponse {
	rows: any[];
	fields?: FieldInfo[];
}

export type OrmAdapter = 'drizzle' | 'prisma';

export function normalizeResponse(raw: QueryResult, adapter: OrmAdapter, method?: string): AdapterResponse {
	switch (adapter) {
		case 'drizzle': {
			const fields = raw.fields ?? [];
			const rows = (raw.rows ?? []).map((row: any) => {
				if (Array.isArray(row)) return row;
				if (method === 'all') {
					return fields.map((f: any) => row[f.name ?? f]);
				}
				return row;
			});
			return { rows, fields };
		}
		case 'prisma':
			return { rows: raw.rows ?? [], fields: raw.fields?.map(f => ({ ...f, format: 'text' as const })) };
	}
}
