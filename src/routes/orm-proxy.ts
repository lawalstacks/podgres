import { Hono } from 'hono';
import { createDb, databases, eq } from '../../db';
import type { Env } from '../types';
import { getSandboxStub } from '../helpers';
import { normalizeResponse } from '../orm-adapters/types';
import type { OrmAdapter, QueryResult } from '../orm-adapters/types';

const VALID_ADAPTERS: OrmAdapter[] = ['drizzle', 'prisma'];

const app = new Hono<{ Bindings: Env }>();

app.post('/databases/:clientId/orm-proxy', async (c) => {
	try {
		const adapter = (c.req.header('X-ORM-Adapter') || 'drizzle') as OrmAdapter;
		if (!VALID_ADAPTERS.includes(adapter)) {
			return c.json({ error: `Unsupported adapter. Must be one of: ${VALID_ADAPTERS.join(', ')}` }, 400);
		}

		const clientId = c.req.param('clientId');
		const { sql, params, method } = await c.req.json();
		if (!sql) return c.json({ error: 'sql is required' }, 400);

		const db = createDb(c.env.DB);
		const row = await db.select().from(databases).where(eq(databases.clientId, clientId)).limit(1);
		if (row.length === 0) return c.json({ error: 'Not found', code: 'PODGRES_NOT_FOUND' }, 404);
		if (row[0].status !== 'active') {
			return c.json({ error: `Database is ${row[0].status}`, code: 'PODGRES_NOT_ACTIVE' }, 400);
		}

		const { stub } = await getSandboxStub(c.env, clientId);
		const auth = c.req.header('Authorization');
		const headers: Record<string, string> = { 'Content-Type': 'application/json' };
		if (auth) headers['Authorization'] = auth;

		const doResp = await stub.fetch('http://do/query', {
			method: 'POST',
			headers,
			body: JSON.stringify({ sql, params }),
		});

		if (!doResp.ok) {
			const err = await doResp.json();
			return c.json(err, doResp.status as any);
		}

		const raw: QueryResult = await doResp.json();
		return c.json(normalizeResponse(raw, adapter, method));
	} catch (err: any) {
		return c.json({ error: err.message, code: 'PODGRES_INTERNAL_ERROR' }, 500);
	}
});

export default app;
