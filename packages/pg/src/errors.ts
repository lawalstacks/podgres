export class DatabaseError extends Error {
	severity: string;
	code: string;
	detail?: string;
	hint?: string;
	position?: string;
	internalPosition?: string;
	internalQuery?: string;
	where?: string;
	schema?: string;
	table?: string;
	column?: string;
	dataType?: string;
	constraint?: string;
	file?: string;
	line?: string;
	routine?: string;

	constructor(msg: string, code: string = 'PODGRES_UNKNOWN', severity: string = 'ERROR') {
		super(msg);
		this.name = 'DatabaseError';
		this.code = code;
		this.severity = severity;
	}
}

export function createErrorFromResponse(err: any): DatabaseError {
	if (err.code && err.severity) {
		const de = new DatabaseError(err.message || err.msg, err.code, err.severity);
		de.detail = err.detail;
		de.hint = err.hint;
		de.position = err.position;
		de.where = err.where;
		de.schema = err.schema;
		de.table = err.table;
		de.column = err.column;
		de.constraint = err.constraint;
		return de;
	}

	const statusCode = err.status || err.statusCode || 500;
	switch (statusCode) {
		case 401:
			return new DatabaseError(err.error || 'Authentication failed', 'PODGRES_AUTH_ERROR', 'FATAL');
		case 404:
			return new DatabaseError(err.error || 'Not found', 'PODGRES_NOT_FOUND', 'FATAL');
		default:
			return new DatabaseError(err.error || err.message || 'Internal error', 'PODGRES_INTERNAL_ERROR', 'ERROR');
	}
}
