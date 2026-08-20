/**
 * Unit tests for the query-router protocol helpers (src/do/pgProtocol.ts).
 *
 * Covers the startup-message parser, the buffered StartupParser, mode
 * detection (rw/ro/wo + min_lsn), and the post-startup QueryInspector
 * (simple/parse message decoding) per WS_ROUTING_SPEC.md §4.2–§4.3.
 *
 * Self-contained (no framework) — run with tsx:
 *   npx tsx test/pgProtocol.test.ts
 */
import {
	StartupParser,
	parseStartupMessage,
	detectMode,
	applyModeOverride,
	encodePgError,
	encodeStartup,
	QueryInspector,
	encodeSimpleQuery,
	encodeParseMessage,
	PG_PROTOCOL_3,
	PG_SSL_REQUEST,
} from '../src/do/pgProtocol';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail?: any) {
	if (cond) {
		passed++;
		console.log(`  ok  ${name}`);
	} else {
		failed++;
		console.log(`FAIL  ${name}`, detail ?? '');
	}
}

console.log('encodeStartup round-trip:');
const params = { user: 'podgres', database: 'test', application_name: 'node-pg', options: '-c default_transaction_read_only=on' };
const startup = encodeStartup(params);
const parsed = parseStartupMessage(startup)!;
check('protocol is 3.0', parsed.protocol === PG_PROTOCOL_3, parsed.protocol);
check('length matches buffer', parsed.length === startup.length, { length: parsed.length, buf: startup.length });
check('user parsed', parsed.params.user === 'podgres', parsed.params.user);
check('database parsed', parsed.params.database === 'test', parsed.params.database);
check('options parsed', parsed.params.options === '-c default_transaction_read_only=on', parsed.params.options);

console.log('mode detection:');
check('default => rw', detectMode({ user: 'u', database: 'd', applicationName: '', options: '' }).mode === 'rw');
check('default_transaction_read_only=on => ro', detectMode({ user: 'u', database: 'd', applicationName: '', options: '-c default_transaction_read_only=on' }).mode === 'ro');
check('legacy -c read-only => ro', detectMode({ user: 'u', database: 'd', applicationName: '', options: '-c read-only' }).mode === 'ro');
check('bare -cread-only => ro', detectMode({ user: 'u', database: 'd', applicationName: '', options: '-cread-only' }).mode === 'ro');
check('podgres.write_only=on => wo', detectMode({ user: 'u', database: 'd', applicationName: '', options: '-c podgres.write_only=on' }).mode === 'wo');
check('ro beats wo flags', detectMode({ user: 'u', database: 'd', applicationName: '', options: '-c default_transaction_read_only=on -c podgres.write_only=on' }).mode === 'ro');
check('min_lsn captured', detectMode({ user: 'u', database: 'd', applicationName: '', options: '-c podgres.min_lsn=0/1AB2' }).minLsn === '0/1AB2');
check('min_lsn with rw mode', detectMode({ user: 'u', database: 'd', applicationName: '', options: '-c podgres.min_lsn=0/100' }).mode === 'rw');
check('read_only=off => rw', detectMode({ user: 'u', database: 'd', applicationName: '', options: '-c default_transaction_read_only=off' }).mode === 'rw');

console.log('StartupParser buffering:');
{
	const p = new StartupParser();
	check('partial frame returns null', p.feed(startup.slice(0, 4)) === null);
	check('rest of frame returns params', p.feed(startup.slice(4))?.user === 'podgres');
	check('idempotent after done', p.feed(startup) === null);
}
{
	const p = new StartupParser();
	const ssl = new Uint8Array(8);
	const dv = new DataView(ssl.buffer);
	dv.setInt32(0, 8);
	dv.setInt32(4, PG_SSL_REQUEST);
	check('SSLRequest skipped', p.feed(ssl) === null);
	check('startup after SSLRequest parsed', p.feed(startup)?.database === 'test');
}
{
	const p = new StartupParser();
	check(
		'startup split across 3 frames',
		p.feed(startup.slice(0, 2)) === null &&
			p.feed(startup.slice(2, 9)) === null &&
			p.feed(startup.slice(9))?.database === 'test',
	);
}
{
	const p = new StartupParser();
	check(
		'fragmented single byte at a time',
		Array.from(startup).every((_, i) =>
			i === startup.length - 1
				? p.feed(startup.slice(i))?.user === 'podgres'
				: p.feed(startup.slice(i, i + 1)) === null,
		),
	);
}

console.log('mode override (?mode=):');
check('null override leaves mode unchanged', applyModeOverride({ mode: 'wo', minLsn: null }, null).mode === 'wo');
check('ro override wins over detected wo', applyModeOverride({ mode: 'wo', minLsn: null }, 'ro').mode === 'ro');
check('rw override downgrades ro', applyModeOverride({ mode: 'ro', minLsn: '0/100' }, 'rw').mode === 'rw');
check('wo override beats detected rw', applyModeOverride({ mode: 'rw', minLsn: null }, 'wo').mode === 'wo');
check('override preserves minLsn', applyModeOverride({ mode: 'ro', minLsn: '0/1AB2' }, 'rw').minLsn === '0/1AB2');
check('undefined override is a no-op', applyModeOverride({ mode: 'ro', minLsn: null }, undefined).mode === 'ro');

console.log('encodePgError (57000 rejection frame):');
{
	const frame = encodePgError('57000', 'no replica');
	check('starts with type byte E', frame[0] === 0x45, frame[0]);
	const len = new DataView(frame.buffer).getInt32(1);
	check('length covers type byte + payload', len === frame.length - 1, { len, total: frame.length });
	const text = new TextDecoder().decode(frame);
	check('contains SQLSTATE', text.includes('57000'), text);
	check('contains severity', text.includes('ERROR'), text);
	check('contains message', text.includes('no replica'), text);
	check('ends with field terminator', frame[frame.length - 1] === 0, frame[frame.length - 1]);
}

console.log('malformed:');
check('empty buffer => null', parseStartupMessage(new Uint8Array(0)) === null);
check('garbage length => null', parseStartupMessage(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0])) === null);

console.log('QueryInspector (simple + parse):');
{
	const insp = new QueryInspector();
	const q1 = encodeSimpleQuery('CREATE TABLE t (id int)');
	const q2 = encodeParseMessage('stmt1', 'SELECT * FROM t');
	const out = insp.feed(Uint8Array.from([...q1, ...q2]));
	check('two queries in one frame', out.length === 2, out);
	check('simple query sql extracted', out[0]?.sql === 'CREATE TABLE t (id int)', out[0]);
	check('simple kind', out[0]?.kind === 'simple', out[0]);
	check('parse query sql extracted', out[1]?.sql === 'SELECT * FROM t', out[1]);
	check('parse kind', out[1]?.kind === 'parse', out[1]);
}
{
	const insp = new QueryInspector();
	const q = encodeSimpleQuery('INSERT INTO t VALUES (1)');
	const q2 = encodeSimpleQuery('SELECT 1');
	check('simple query decoded', insp.feed(q)[0]?.sql === 'INSERT INTO t VALUES (1)');
	check('no residue after complete message', insp.feed(q2)[0]?.sql === 'SELECT 1');
}
{
	const insp = new QueryInspector();
	const q = encodeSimpleQuery('CREATE TABLE t (id int)');
	const a = q.slice(0, 4);
	const b = q.slice(4, 9);
	const c = q.slice(9);
	check('fragmented feed returns nothing until complete', insp.feed(a).length === 0 && insp.feed(b).length === 0);
	check('fragmented feed completes', insp.feed(c)[0]?.sql === 'CREATE TABLE t (id int)');
}
{
	const insp = new QueryInspector();
	const e = encodeSimpleQuery('DROP TABLE t');
	check('single byte at a time', Array.from(e).every((_, i) =>
		i === e.length - 1
			? insp.feed(e.slice(i))[0]?.sql === 'DROP TABLE t'
			: insp.feed(e.slice(i, i + 1)).length === 0,
	));
}
{
	const insp = new QueryInspector();
	// Garbage length (0xffffffff) must disable, not loop.
	const bad = new Uint8Array([0x51, 0xff, 0xff, 0xff, 0xff, 0x00]);
	check('garbage length disables inspector', insp.feed(bad).length === 0);
	check('inspector stays disabled', insp.feed(encodeSimpleQuery('SELECT 1')).length === 0);
}
{
	const insp = new QueryInspector();
	check('empty sql ignored', insp.feed(encodeSimpleQuery('')).length === 0);
}
{
	// Regression: a real client frames Q as type(1)+len(4+payload) and follows
	// with a 1-byte Terminate ('X'). The SQL must decode clean — no \0X tail.
	const insp = new QueryInspector();
	const q = encodeSimpleQuery('CREATE TABLE t (id int)');
	const x = new Uint8Array([0x58]); // Terminate, no length field
	const out = insp.feed(Uint8Array.from([...q, ...x]));
	check('Q + Terminate in one frame', out.length === 1, out);
	check('SQL clean (no Terminate byte)', out[0]?.sql === 'CREATE TABLE t (id int)', out[0]);
}
{
	// Q followed by Terminate, then a new Q on the next frame.
	const insp = new QueryInspector();
	const q1 = encodeSimpleQuery('CREATE TABLE a (id int)');
	const x = new Uint8Array([0x58]);
	const q2 = encodeSimpleQuery('CREATE TABLE b (id int)');
	const out1 = insp.feed(Uint8Array.from([...q1, ...x]));
	const out2 = insp.feed(q2);
	check('first Q decoded clean', out1[0]?.sql === 'CREATE TABLE a (id int)', out1);
	check('second Q still decoded after Terminate', out2[0]?.sql === 'CREATE TABLE b (id int)', out2);
}

console.log('StartupParser consumed-bytes tracking:');
{
	const p = new StartupParser();
	const startup = encodeStartup({ user: 'u', database: 'd', application_name: 'app' });
	check('consumed 0 before feed', p.consumed === 0);
	p.feed(startup);
	check('consumed covers startup frame', p.consumed === startup.length, p.consumed);
}
{
	// SSLRequest + startup coalesced in a single frame: first feed consumes the
	// SSLRequest (keeping the trailing startup buffered), second consumes startup.
	const p = new StartupParser();
	const ssl = new Uint8Array(8);
	new DataView(ssl.buffer).setInt32(0, 8);
	new DataView(ssl.buffer).setInt32(4, PG_SSL_REQUEST);
	const startup = encodeStartup({ user: 'u', database: 'd' });
	const frame = Uint8Array.from([...ssl, ...startup]);
	check('first feed consumes SSL only', p.feed(frame) === null && p.consumed === ssl.length);
	check('second feed parses startup', p.feed(new Uint8Array(0))?.database === 'd');
	check('consumed covers SSL + startup', p.consumed === ssl.length + startup.length, p.consumed);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
