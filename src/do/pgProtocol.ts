/**
 * PostgreSQL wire-protocol parsing helpers for the query router
 * (WS_ROUTING_SPEC.md). Pure module — no DO/Worker imports, unit-testable.
 */

export const PG_PROTOCOL_3 = 196608;
export const PG_SSL_REQUEST = 80877103;
export const PG_CANCEL_REQUEST = 80877102;

export type RouterMode = 'rw' | 'ro' | 'wo';

export interface StartupParams {
	user: string;
	database: string;
	applicationName: string;
	options: string;
	[key: string]: string;
}

export interface DetectedMode {
	mode: RouterMode;
	minLsn: string | null;
}

/**
 * Parses a single complete PostgreSQL startup message.
 *
 * PG wire protocol: `int32 length, int32 protocol (196608 = 3.0), then
 * NUL-terminated key=value pairs` terminated by a final NUL. SSLRequest /
 * CancelRequest carry a different protocol code and carry no key-value pairs.
 *
 * Defensive by design: length-bounded, tolerant of unknown keys, unknown
 * protocol codes still return `{ protocol, params: {} }`.
 *
 * @returns null if the buffer does not contain a complete startup message
 */
export function parseStartupMessage(bytes: Uint8Array): { length: number; protocol: number; params: StartupParams } | null {
	if (bytes.length < 8) return null;

	const length =
		(bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3];
	if (length < 8 || length > 65536) return null;
	if (bytes.length < length) return null;

	const protocol =
		(bytes[4] << 24) | (bytes[5] << 16) | (bytes[6] << 8) | bytes[7];

	const params = {} as StartupParams;
	if (protocol === PG_PROTOCOL_3) {
		const end = length - 1;
		let off = 8;
		while (off < end) {
			let keyEnd = off;
			while (keyEnd < end && bytes[keyEnd] !== 0) keyEnd++;
			if (keyEnd === off) break;
			const key = new TextDecoder().decode(bytes.subarray(off, keyEnd));
			off = keyEnd + 1;

			let valEnd = off;
			while (valEnd < end && bytes[valEnd] !== 0) valEnd++;
			const val = new TextDecoder().decode(bytes.subarray(off, valEnd));
			off = valEnd + 1;

			params[key] = val;
		}
	}

	return { length, protocol, params };
}

/**
 * Accumulates client bytes until the first complete startup message is
 * available, then reports it once. Non-startup first messages (SSLRequest,
 * CancelRequest) are observed and skipped so the real startup can follow.
 */
export class StartupParser {
	private chunks: Uint8Array[] = [];
	private total = 0;
	private done = false;

	feed(chunk: Uint8Array): StartupParams | null {
		if (this.done) return null;
		this.chunks.push(chunk);
		this.total += chunk.length;
		if (this.total < 8) return null;

		const buf = new Uint8Array(this.total);
		let off = 0;
		for (const c of this.chunks) {
			buf.set(c, off);
			off += c.length;
		}

		const length = (buf[0] << 24) | (buf[1] << 16) | (buf[2] << 8) | buf[3];
		if (length < 8 || length > 65536) {
			this.done = true;
			return null;
		}
		if (this.total < length) return null;

		const parsed = parseStartupMessage(buf);
		if (!parsed) {
			this.done = true;
			return null;
		}

		if (parsed.protocol === PG_PROTOCOL_3) {
			this.done = true;
			return parsed.params;
		}

		this.chunks = [];
		this.total = 0;
		return null;
	}
}

/**
 * Detects the connection mode from the startup message `options` parameter
 * (space-separated `-c name=value` GUC flags), per WS_ROUTING_SPEC §4.3:
 *
 *   ro: `-c default_transaction_read_only=on` (also legacy `-c read-only`)
 *   wo: `-c podgres.write_only=on`
 *   rw: default (no read-only flag)
 *   min_lsn: `-c podgres.min_lsn=0/XXXX`
 */
export function detectMode(params: StartupParams): DetectedMode {
	let mode: RouterMode = 'rw';
	let minLsn: string | null = null;

	const options = params.options || '';
	const tokens = options.split(/\s+/).filter(Boolean);
	let expectNext = false;

	for (const tok of tokens) {
		if (tok === '-c') {
			expectNext = true;
			continue;
		}

		let name: string;
		let value: string;
		if (tok.startsWith('-c')) {
			const kv = tok.slice(2);
			const eq = kv.indexOf('=');
			if (eq === -1) {
				name = kv;
				value = 'on';
			} else {
				name = kv.slice(0, eq).trim();
				value = kv.slice(eq + 1).trim();
			}
		} else {
			const eq = tok.indexOf('=');
			if (eq === -1) {
				if (!expectNext) continue;
				name = tok;
				value = 'on';
			} else {
				name = tok.slice(0, eq).trim();
				value = tok.slice(eq + 1).trim();
			}
		}
		expectNext = false;

		const enabled = value === 'on' || value === 'true' || value === '1';

		if (name === 'default_transaction_read_only' || name === 'read-only') {
			if (enabled) mode = 'ro';
		} else if (name === 'podgres.write_only') {
			// Read-only intent is the stricter guarantee: it wins over write-only.
			if (enabled && mode !== 'ro') mode = 'wo';
		} else if (name === 'podgres.min_lsn') {
			minLsn = value;
		}
	}

	return { mode, minLsn };
}

/** Encodes a startup message for tests / leg replay. */
export function encodeStartup(params: Record<string, string>): Uint8Array {
	const body: number[] = [];
	for (const [k, v] of Object.entries(params)) {
		for (const c of k) body.push(c.charCodeAt(0));
		body.push(0);
		for (const c of v) body.push(c.charCodeAt(0));
		body.push(0);
	}
	body.push(0);

	const length = 8 + body.length;
	const buf = new Uint8Array(length);
	const view = new DataView(buf.buffer);
	view.setInt32(0, length);
	view.setInt32(4, PG_PROTOCOL_3);
	buf.set(body, 8);
	return buf;
}
