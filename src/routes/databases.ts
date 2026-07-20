import { Hono } from 'hono';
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

export default app;
