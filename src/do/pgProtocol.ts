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

	/** Total bytes consumed from startup messages so far (for slicing later traffic). */
	consumed = 0;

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
			this.consumed += parsed.length;
			return parsed.params;
		}

		// SSLRequest / CancelRequest — skip it but keep any trailing bytes in the
		// same frame (e.g. a coalesced startup message) for the next feed.
		this.consumed += parsed.length;
		const leftover = buf.subarray(parsed.length);
		this.chunks = leftover.length > 0 ? [leftover] : [];
		this.total = leftover.length;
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

/**
 * Applies a `?mode=` URL override on top of startup-option detection.
 * The override wins (WS_ROUTING_SPEC §4.3) — it is a convenience for clients
 * that cannot set startup options.
 */
export function applyModeOverride(detected: DetectedMode, override: RouterMode | null | undefined): DetectedMode {
	if (!override) return detected;
	return { ...detected, mode: override };
}

/**
 * Builds a PostgreSQL ErrorResponse message (`'E'` + Int32 length + fields).
 * Used to reject a connection with a SQLSTATE (e.g. `57000`) when the router
 * cannot satisfy the requested mode — the driver surfaces it as a connection
 * error.
 */
export function encodePgError(code: string, message: string): Uint8Array {
	const body: number[] = [];
	const field = (type: string, value: string) => {
		body.push(type.charCodeAt(0));
		for (const ch of value) body.push(ch.charCodeAt(0));
		body.push(0);
	};
	field('S', 'ERROR');
	field('V', 'ERROR');
	field('C', code);
	field('M', message);
	body.push(0);

	const buf = new Uint8Array(1 + 4 + body.length);
	buf[0] = 0x45;
	new DataView(buf.buffer).setInt32(1, 4 + body.length);
	buf.set(body, 5);
	return buf;
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-query inspection (post-startup client→server messages)
// ─────────────────────────────────────────────────────────────────────────────

export interface InspectedQuery {
	sql: string;
	kind: 'simple' | 'parse';
}

const PG_MAX_MESSAGE_LENGTH = 65535;

/**
 * Buffered decoder for PostgreSQL client→server messages that arrive after the
 * startup message. Extracts the SQL text from Simple Query (`Q`) and Parse
 * (`P`, extended protocol) messages so the router can observe queries without
 * decoding binary parameters.
 *
 * Frame layout: `type byte | Int32 length | payload`.
 *   - `Q`: payload is the SQL C-string (NUL-terminated).
 *   - `P`: payload is `statement name C-string | query C-string | Int16 count
 *          of parameter type OIDs` — only the query string is extracted.
 *
 * Defensive by design: if the stream ever looks malformed the inspector
 * permanently disables itself and returns [] — the relay never depends on it.
 * This guarantees the router degrades to a pure byte relay on any protocol
 * mismatch instead of corrupting the stream.
 */
export class QueryInspector {
	private buf: number[] = [];
	private broken = false;

	feed(chunk: Uint8Array): InspectedQuery[] {
		if (this.broken) return [];
		const out: InspectedQuery[] = [];
		for (const b of chunk) this.buf.push(b);
		while (this.buf.length >= 5) {
			const type = this.buf[0];
			const length =
				(this.buf[1] << 24) | (this.buf[2] << 16) | (this.buf[3] << 8) | this.buf[4];
			if (length <= 0 || length > PG_MAX_MESSAGE_LENGTH) {
				this.disable();
				return out;
			}
			// PG framing: the Int32 length includes the length field itself but
			// NOT the leading type byte, so a typed message occupies 1 + length
			// bytes on the wire (type(1) + length(4) + payload).
			const total = 1 + length;
			if (this.buf.length < total) break;
			const payload = this.buf.slice(5, total);
			this.buf.splice(0, total);
			const q = this.decodeQuery(type, payload);
			if (q) out.push(q);
		}
		// Terminate ('X') is a 1-byte message with no length field — consume a
		// trailing one so it can't misalign the next frame's header.
		if (this.buf.length === 1 && this.buf[0] === 0x58) {
			this.buf = [];
		}
		return out;
	}

	private disable(): void {
		this.broken = true;
		this.buf = [];
	}

	private decodeQuery(type: number, payload: number[]): InspectedQuery | null {
		try {
			if (type === 0x51) {
				// Simple Query ('Q'): SQL text, NUL-terminated.
				let end = payload.length;
				while (end > 0 && payload[end - 1] === 0) end--;
				const sql = new TextDecoder().decode(Uint8Array.from(payload.slice(0, end)));
				return sql ? { sql, kind: 'simple' } : null;
			}
			if (type === 0x50) {
				// Parse ('P'): statement name C-string, query C-string, param types.
				const stmtEnd = payload.indexOf(0, 0);
				if (stmtEnd === -1) return null;
				const off = stmtEnd + 1;
				const queryEnd = payload.indexOf(0, off);
				if (queryEnd === -1) return null;
				const sql = new TextDecoder().decode(Uint8Array.from(payload.slice(off, queryEnd)));
				return sql ? { sql, kind: 'parse' } : null;
			}
		} catch {
			this.disable();
		}
		return null;
	}
}

/** Encodes a PG wire message: `type byte | Int32 length | payload`. */
export function encodePgMessage(type: string, payload: Uint8Array): Uint8Array {
	const out = new Uint8Array(5 + payload.length);
	out[0] = type.charCodeAt(0);
	// PG length semantics: includes the 4-byte length field itself but not the
	// type byte (so a message is 1 + length bytes on the wire).
	new DataView(out.buffer).setInt32(1, 4 + payload.length);
	out.set(payload, 5);
	return out;
}

/** Encodes a Simple Query (`Q`) message for tests. */
export function encodeSimpleQuery(sql: string): Uint8Array {
	return encodePgMessage('Q', new TextEncoder().encode(sql + '\0'));
}

/** Encodes an extended-protocol Parse (`P`) message for tests. */
export function encodeParseMessage(stmtName: string, sql: string): Uint8Array {
	const name = new TextEncoder().encode(stmtName + '\0');
	const query = new TextEncoder().encode(sql + '\0');
	const body = new Uint8Array(name.length + query.length + 2);
	body.set(name, 0);
	body.set(query, name.length);
	body.set([0, 0], name.length + query.length); // Int16 param type count = 0
	return encodePgMessage('P', body);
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
