import { Hono } from 'hono';
import { getSandbox } from '@cloudflare/sandbox';
import { createDb, databases, desc, eq, ne } from '../../db';
import type { Env } from '../types';
import { getSandboxNamespace, getSandboxStub } from '../helpers';

const app = new Hono<{ Bindings: Env }>();

const VALID_REGIONS = ['weur', 'enam', 'apac', 'oc', 'afr', 'me', 'sam'];

app.post('/databases', async (c) => {
	const { clientId, region, tier } = await c.req.json();

	if (!clientId || !region) {
		return c.json({ error: 'clientId and region are required' }, 400);
	}
	if (!VALID_REGIONS.includes(region)) {
		return c.json({ error: `Invalid region. Must be one of: ${VALID_REGIONS.join(', ')}` }, 400);
	}

	const id = c.env.PODGRES_DO.idFromName(clientId);
	const stub = c.env.PODGRES_DO.get(id);
	const response = await stub.fetch('http://do/provision', {
		method: 'POST',
		body: JSON.stringify({ clientId, region, tier: tier || 'free' }),
	});

	const result = await response.json();
	return c.json(result, response.status as any);
});

app.get('/databases', async (c) => {
	const db = createDb(c.env.DB);
	const rows = await db.select({
		id: databases.id,
		clientId: databases.clientId,
		region: databases.region,
		tier: databases.tier,
		status: databases.status,
		createdAt: databases.createdAt,
	}).from(databases)
		.where(ne(databases.status, 'deleted'))
		.orderBy(desc(databases.createdAt));

	return c.json(rows);
});

app.get('/databases/:clientId', async (c) => {
	const clientId = c.req.param('clientId');
	const id = c.env.PODGRES_DO.idFromName(clientId);
	const stub = c.env.PODGRES_DO.get(id);
	const response = await stub.fetch(`http://do/status?clientId=${clientId}`);
	return response as any;
});

app.get('/databases/:clientId/debug', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const { stub } = await getSandboxStub(c.env, clientId);
		const response = await stub.fetch('http://do/status');
		return response as any;
	} catch (err: any) {
		return c.json({ error: err.message }, 404);
	}
});

app.post('/databases/:clientId/stop', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const { stub } = await getSandboxStub(c.env, clientId);
		const response = await stub.fetch('http://do/stop', { method: 'POST' });
		return response as any;
	} catch (err: any) {
		return c.json({ error: err.message }, 404);
	}
});

app.delete('/databases/:clientId', async (c) => {
	const clientId = c.req.param('clientId');
	const id = c.env.PODGRES_DO.idFromName(clientId);
	const stub = c.env.PODGRES_DO.get(id);
	const response = await stub.fetch(`http://do/destroy?clientId=${clientId}`);
	return response as any;
});

app.get('/databases/:clientId/metrics', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const period = c.req.query('period') || '1';

		const [aeResp, slowestResp, r2Obj] = await Promise.all([
			fetch(
				`https://api.cloudflare.com/client/v4/accounts/${c.env.CF_ACCOUNT_ID}/analytics_engine/sql`,
				{
					method: 'POST',
					headers: {
						Authorization: `Bearer ${c.env.CLOUDFLARE_API_TOKEN}`,
						'Content-Type': 'application/json',
					},
					body: `SELECT count() AS queries, avg(double1) AS avg_latency_ms, max(double1) AS max_latency_ms, min(double1) AS min_latency_ms, countIf(blob3 = 'error') AS errors, countIf(blob3 = 'read') AS reads, countIf(blob3 = 'write') AS writes, countIf(blob3 = 'multi') AS multi FROM podgres_metrics WHERE blob1 = '${clientId}' AND timestamp > now() - INTERVAL '${period}' HOUR`,
				},
			),
			fetch(
				`https://api.cloudflare.com/client/v4/accounts/${c.env.CF_ACCOUNT_ID}/analytics_engine/sql`,
				{
					method: 'POST',
					headers: {
						Authorization: `Bearer ${c.env.CLOUDFLARE_API_TOKEN}`,
						'Content-Type': 'application/json',
					},
					body: `SELECT blob3 AS query_type, blob4 AS fingerprint, double1 AS duration_ms, double2 AS row_count, timestamp FROM podgres_metrics WHERE blob1 = '${clientId}' AND timestamp > now() - INTERVAL '${period}' HOUR ORDER BY double1 DESC LIMIT 25`,
				},
			),
			c.env.ARCHIVE.get(`clients/${clientId}/pg_stat_cache.json`),
		]);

		const aeBody: any = aeResp.ok ? await aeResp.json() : {};
		const row = aeBody?.data?.[0] ?? aeBody?.result?.[0] ?? {};

		const slowestBody: any = slowestResp.ok ? await slowestResp.json() : {};
		const slowestFromAE = (slowestBody?.data ?? slowestBody?.result ?? []).map((r: any) => ({
			query: r.fingerprint || r.query_type || '(unknown)',
			type: r.query_type || 'unknown',
			mean_ms: Math.round((r.duration_ms || 0) * 100) / 100,
			rows: r.row_count || 0,
		}));

		let slowestQueries: any[] = slowestFromAE;
		let cachedAt: number | null = null;
		if (r2Obj) {
			const cache: any = await r2Obj.json();
			if (cache.rows?.length > 0) slowestQueries = cache.rows;
			cachedAt = cache.collectedAt ?? null;
		}

		return c.json({
			clientId,
			period: `${period}h`,
			queries: row.queries ?? 0,
			avgLatencyMs: Math.round((row.avg_latency_ms ?? 0) * 100) / 100,
			maxLatencyMs: Math.round((row.max_latency_ms ?? 0) * 100) / 100,
			minLatencyMs: Math.round((row.min_latency_ms ?? 0) * 100) / 100,
			errors: row.errors ?? 0,
			reads: row.reads ?? 0,
			writes: row.writes ?? 0,
			multi: row.multi ?? 0,
			slowestQueries,
			cachedAt,
		});
	} catch (err: any) {
		return c.json({ error: err.message }, 500);
	}
});

app.get('/databases/:clientId/ws', async (c) => {
	try {
		const clientId = c.req.param('clientId');

		const db = createDb(c.env.DB);
		const row = await db.select().from(databases).where(eq(databases.clientId, clientId)).limit(1);
		if (row.length === 0) return c.json({ error: 'Not found' }, 404);
		if (row[0].status !== 'active') return c.json({ error: `Database is ${row[0].status}` }, 400);

		const ns = getSandboxNamespace(c.env, row[0].tier || 'free') as any;
		const stub = ns.get(ns.idFromName(clientId));

		// 1. Validate auth + ensure bridge is running
		const authHeaders: Record<string, string> = {};
		const auth = c.req.header('Authorization');
		if (auth) authHeaders['Authorization'] = auth;
		const prepResp = await stub.fetch('http://do/prepare-ws', { headers: authHeaders });
		if (!prepResp.ok) return prepResp as any;

		// 2. Call wsConnect through getSandbox() proxy (required by SDK)
		const sandbox = getSandbox(ns, clientId);
		return sandbox.wsConnect(c.req.raw, 5434) as unknown as Response;
	} catch (err: any) {
		return c.json({ error: err.message }, 500);
	}
});

app.post('/databases/:clientId/query', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const { sql, params } = await c.req.json();
		if (!sql) return c.json({ error: 'sql is required' }, 400);

		const db = createDb(c.env.DB);
		const row = await db.select().from(databases).where(eq(databases.clientId, clientId)).limit(1);
		if (row.length === 0) return c.json({ error: 'Not found' }, 404);
		if (row[0].status !== 'active') return c.json({ error: `Database is ${row[0].status}` }, 400);

		const { stub } = await getSandboxStub(c.env, clientId);
		const headers: Record<string, string> = { 'Content-Type': 'application/json' };
		const auth = c.req.header('Authorization');
		if (auth) headers['Authorization'] = auth;
		const response = await stub.fetch('http://do/query', {
			method: 'POST',
			headers,
			body: JSON.stringify({ sql, params }),
		});
		return response as any;
	} catch (err: any) {
		return c.json({ error: err.message }, 404);
	}
});

app.post('/databases/:clientId/branches', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const { name, mask } = await c.req.json();
		if (!name) return c.json({ error: 'name is required' }, 400);

		const db = createDb(c.env.DB);
		const row = await db.select().from(databases).where(eq(databases.clientId, clientId)).limit(1);
		if (row.length === 0) return c.json({ error: 'Not found' }, 404);
		if (row[0].status !== 'active') return c.json({ error: `Database is ${row[0].status}` }, 400);

		const { stub } = await getSandboxStub(c.env, clientId);
		const headers: Record<string, string> = { 'Content-Type': 'application/json' };
		const auth = c.req.header('Authorization');
		if (auth) headers['Authorization'] = auth;
		const response = await stub.fetch('http://do/branch', {
			method: 'POST',
			headers,
			body: JSON.stringify({ name, mask }),
		});
		return response as any;
	} catch (err: any) {
		return c.json({ error: err.message }, 404);
	}
});

app.get('/databases/:clientId/branches/:name/download', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const name = c.req.param('name');

		const db = createDb(c.env.DB);
		const row = await db.select().from(databases).where(eq(databases.clientId, clientId)).limit(1);
		if (row.length === 0) return c.json({ error: 'Not found' }, 404);
		if (row[0].status !== 'active') return c.json({ error: `Database is ${row[0].status}` }, 400);

		// Validate auth via DO (lightweight, no data transfer)
		const { stub } = await getSandboxStub(c.env, clientId);
		const auth = c.req.header('Authorization');
		const authResp = await stub.fetch('http://do/auth', {
			method: 'GET',
			headers: auth ? { Authorization: auth } : {},
		});
		if (!authResp.ok) {
			const err = await authResp.json<any>();
			return c.json(err, authResp.status as any);
		}

		// Read directly from R2 — no DO data transfer
		const r2Key = `${clientId}/${name}.tar`;
		const obj = await c.env.BRANCHES.get(r2Key);
		if (!obj) return c.json({ error: 'Branch not found' }, 404);

		return new Response(obj.body as any, {
			headers: {
				'Content-Type': 'text/plain',
				'Content-Length': String(obj.size),
			},
		});
	} catch (err: any) {
		return c.json({ error: err.message }, 404);
	}
});

app.post('/databases/:clientId/api-keys', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const { name } = await c.req.json();
		const { stub } = await getSandboxStub(c.env, clientId);
		const headers: Record<string, string> = { 'Content-Type': 'application/json' };
		const auth = c.req.header('Authorization');
		if (auth) headers['Authorization'] = auth;
		const response = await stub.fetch('http://do/api-keys', {
			method: 'POST',
			headers,
			body: JSON.stringify({ name: name || 'default' }),
		});
		return response as any;
	} catch (err: any) {
		return c.json({ error: err.message }, 404);
	}
});

app.get('/databases/:clientId/api-keys', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const { stub } = await getSandboxStub(c.env, clientId);
		const headers: Record<string, string> = {};
		const auth = c.req.header('Authorization');
		if (auth) headers['Authorization'] = auth;
		const response = await stub.fetch('http://do/api-keys', { headers });
		return response as any;
	} catch (err: any) {
		return c.json({ error: err.message }, 404);
	}
});

app.delete('/databases/:clientId/api-keys/:keyId', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const keyId = c.req.param('keyId');
		const { stub } = await getSandboxStub(c.env, clientId);
		const headers: Record<string, string> = {};
		const auth = c.req.header('Authorization');
		if (auth) headers['Authorization'] = auth;
		const response = await stub.fetch(`http://do/api-keys/${keyId}`, { method: 'DELETE', headers });
		return response as any;
	} catch (err: any) {
		return c.json({ error: err.message }, 404);
	}
});

app.get('/databases/:clientId/usage', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const hours = c.req.query('hours') || '24';
		const { stub } = await getSandboxStub(c.env, clientId);
		const headers: Record<string, string> = {};
		const auth = c.req.header('Authorization');
		if (auth) headers['Authorization'] = auth;
		const response = await stub.fetch(`http://do/usage?hours=${hours}`, { headers });
		return response as any;
	} catch (err: any) {
		return c.json({ error: err.message }, 500);
	}
});

export default app;
