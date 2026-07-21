export interface FieldDef {
	name: string;
	tableID: number;
	columnID: number;
	dataTypeID: number;
	dataTypeSize: number;
	dataTypeModifier: number;
	format: string;
}

export interface QueryResult {
	rows: any[];
	fields: FieldDef[];
	rowCount: number;
	command: string;
	oid: number;
}

export interface QueryConfig {
	text: string;
	values?: any[];
	name?: string;
	rowMode?: 'array';
	types?: any;
}

export type QueryResultCallback = (err: Error | null, result?: QueryResult) => void;

export interface Notification {
	channel: string;
	payload: string;
	processId: number;
}

export type TypeParser = (value: string) => any;

export interface TypeOverrides {
	getTypeParser(oid: number): TypeParser;
	setTypeParser(oid: number, parser: TypeParser): void;
}

export interface ConnectionConfig {
	user?: string;
	password?: string;
	host?: string;
	port?: number;
	database?: string;
	connectionString?: string;
	connectionTimeoutMillis?: number;
	ssl?: boolean | any;
	statement_timeout?: number;
	query_timeout?: number;
	keepalives?: number;
	keepalives_idle?: number;
	application_name?: string;
	idle_in_transaction_session_timeout?: number;
	[key: string]: any;
}

export interface PoolConfig extends ConnectionConfig {
	max?: number;
	min?: number;
	idleTimeoutMillis?: number;
	reapIntervalMillis?: number;
	createTimeoutMillis?: number;
	destroyTimeoutMillis?: number;
	propagateCreateError?: boolean;
	log?: (...args: any[]) => void;
}

export const builtins: Record<string, number> = {
	BOOL: 16,
	BYTEA: 17,
	CHAR: 18,
	INT8: 20,
	INT2: 21,
	INT4: 23,
	REGPROC: 24,
	TEXT: 25,
	OID: 26,
	TID: 27,
	XID: 28,
	CID: 29,
	JSON: 114,
	XML: 142,
	PG_NODE_TREE: 194,
	SMGR: 210,
	POINT: 600,
	LSEG: 601,
	PATH: 602,
	BOX: 603,
	POLYGON: 604,
	LINE: 628,
	LINE_SEGMENT: 629,
	CIDR: 650,
	FLOAT4: 700,
	FLOAT8: 701,
	ABSTIME: 702,
	RELTIME: 703,
	TINTERVAL: 704,
	CIRCLE: 718,
	MACADDR8: 774,
	MONEY: 790,
	MACADDR: 829,
	INET: 869,
	ACLITEM: 1033,
	BPCHAR: 1042,
	VARCHAR: 1043,
	DATE: 1082,
	TIME: 1083,
	TIMESTAMP: 1114,
	TIMESTAMPTZ: 1184,
	INTERVAL: 1186,
	TIMETZ: 1266,
	BIT: 1560,
	VARBIT: 1562,
	NUMERIC: 1700,
	REFCURSOR: 1790,
	REGPROCEDURE: 2202,
	REGOPER: 2203,
	REGOPERATOR: 2204,
	REGCLASS: 2205,
	REGTYPE: 2206,
	UUID: 2950,
	TXID_SNAPSHOT: 2970,
	PG_LSN: 3220,
	PG_NDISTINCT: 3361,
	PG_DEPENDENCIES: 3402,
	TSVECTOR: 3614,
	TSQUERY: 3615,
	GTSVECTOR: 3642,
	JSONB: 3802,
	JSONPATH: 4072,
	INT4RANGE: 3904,
	INT8RANGE: 3926,
	NUMRANGE: 3906,
	TSRANGE: 3908,
	TSTZRANGE: 3910,
	DATERANGE: 3912,
	INT4MULTIRANGE: 4451,
	INT8MULTIRANGE: 4536,
	NUMMULTIRANGE: 4532,
	TSMULTIRANGE: 4533,
	TSTZMULTIRANGE: 4534,
	DATEMULTIRANGE: 4535,
};

export const defaults = {
	host: '127.0.0.1',
	port: 443,
	database: '',
	user: '',
	password: '',
	ssl: false,
	connectionTimeoutMillis: 10000,
	statement_timeout: 0,
	query_timeout: 0,
	keepalives: 1,
	keepalives_idle: 0,
	application_name: '',
	idle_in_transaction_session_timeout: 0,
};

let defaultGetParser: (oid: number) => TypeParser = () => (v: string) => v;
try {
	const pgTypes = require('pg-types');
	defaultGetParser = (oid: number) => pgTypes.getTypeParser(oid);
} catch {}

export class TypeOverridesImpl implements TypeOverrides {
	private parsers: Map<number, TypeParser> = new Map();

	getTypeParser(oid: number): TypeParser {
		if (this.parsers.has(oid)) return this.parsers.get(oid)!;
		return defaultGetParser(oid);
	}

	setTypeParser(oid: number, parser: TypeParser): void {
		this.parsers.set(oid, parser);
	}
}
