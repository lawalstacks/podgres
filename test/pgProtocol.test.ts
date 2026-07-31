/**
 * Unit tests for the query-router protocol helpers (src/do/pgProtocol.ts).
 *
 * Covers the startup-message parser, the buffered StartupParser, and mode
 * detection (rw/ro/wo + min_lsn) per WS_ROUTING_SPEC.md §4.2–§4.3.
 *
 * Self-contained (no framework) — run with tsx:
 *   npx tsx test/pgProtocol.test.ts
 */
import {
	StartupParser,
	parseStartupMessage,
	detectMode,
	encodeStartup,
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

console.log('malformed:');
check('empty buffer => null', parseStartupMessage(new Uint8Array(0)) === null);
check('garbage length => null', parseStartupMessage(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0])) === null);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
