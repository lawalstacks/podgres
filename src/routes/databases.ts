import { Hono } from 'hono';
import { getSandbox } from '@cloudflare/sandbox';
import { createDb, databases, desc, eq, ne, and, replicas, replicaState } from '../../db';
import type { Env, Region } from '../types';
import { getSandboxNamespace, getSandboxStub, createReplicaQueue, deleteReplicaQueue } from '../helpers';
import { triggerReplicaRebuild } from '../rebuild';
import { TIER_FEATURES } from '../tiers';

/**
 * Database Management API Routes
 *
 * ARCHITECTURE: These routes serve as the control plane for Podgres databases.
 * They handle provisioning, lifecycle management, query routing, and metrics.
 *
 * ROUTE HIERARCHY:
 * - POST /databases          → Provision new database (creates DO)
 * - GET  /databases          → List all databases (from D1)
 * - GET  /databases/:id      → Get database status (from DO)
 * - POST /databases/:id/query → Execute SQL (routed to DO → sql-bridge → PG)
 * - POST /databases/:id/stop  → Evict container with final backup
 * - DELETE /databases/:id     → Destroy database + cleanup R2
 * - GET  /databases/:id/metrics → Query metrics (from Analytics Engine)
 * - GET  /databases/:id/usage   → Usage summary with disk info
 * - POST /branches            → Create branch snapshot (pg_dump → R2)
 * - GET  /branches/:name/download → Stream branch SQL from R2
 *
 * AUTHENTICATION: All routes require Authorization: Bearer pod_v1_* header.
 * The API key is validated against D1 api_keys table via sha256 hash.
 *
 * DISK GUARD: Query responses include X-Disk-Used-MB, X-Disk-Limit-MB,
 * X-Disk-Percent headers for client-side monitoring.
 */
const app = new Hono<{ Bindings: Env }>();

const VALID_REGIONS = ['weur', 'enam', 'apac', 'oc', 'afr', 'me', 'sam'];

/**
 * Provision a new database.
 *
 * PROVISIONING FLOW:
 * 1. Validate request (clientId, region, tier)
 * 2. Create DO stub for client isolation
 * 3. Trigger DO.provision() → initdb → create user → create database
 * 4. Return provisioning status (async — DO continues in background)
 *
 * TIER SUPPORT: Each tier maps to a different container class:
 * - free: PodgresSandboxFree (basic, 1GB RAM, 4GB disk)
 * - starter: PodgresSandboxStarter (standard-1, 4GB RAM)
 * - pro: PodgresSandboxPro (standard-2, 6GB RAM)
 * - business: PodgresSandboxBusiness (standard-3, 8GB RAM)
 * - enterprise: PodgresSandboxEnterprise (standard-4, 12GB RAM)
 *
 * @returns { status: 'provisioning', clientId, region }
 */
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
					body: `SELECT blob3 AS query_type, blob4 AS fingerprint, double1 AS duration_ms, double2 AS row_count, timestamp FROM podgres_metrics WHERE blob1 = '${clientId}' AND timestamp > now() - INTERVAL '${period}' HOUR LIMIT 250`,
				},
			),
			c.env.ARCHIVE.get(`clients/${clientId}/pg_stat_cache.json`),
		]);

		const aeBody: any = aeResp.ok ? await aeResp.json() : {};
		const aeRows = aeBody?.data ?? aeBody?.result?.data ?? aeBody?.result ?? [];
		const row = (Array.isArray(aeRows) ? aeRows[0] : aeRows) ?? {};

		const slowestBody: any = slowestResp.ok ? await slowestResp.json() : {};
		const slowestRows = slowestBody?.data ?? slowestBody?.result?.data ?? slowestBody?.result ?? [];
		const slowestFromAE = (Array.isArray(slowestRows) ? slowestRows : [])
			.sort((a: any, b: any) => (b.duration_ms || 0) - (a.duration_ms || 0))
			.slice(0, 25)
			.map((r: any) => ({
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

		const upgradeHeader = c.req.header('Upgrade');
		if (upgradeHeader !== 'websocket') return c.text('expected websocket', 426);

		const ns = getSandboxNamespace(c.env, row[0].tier || 'free') as any;
		const stub = ns.get(ns.idFromName(clientId));
		const authHeaders: Record<string, string> = {};
		const auth = c.req.header('Authorization');
		if (auth) authHeaders['Authorization'] = auth;

		// 1. Route through the query Router DO (WS_ROUTING_SPEC.md Phase 0).
		//    The Router DO authenticates, parses the startup message, and relays
		//    to the primary. Any establishment error falls back to the direct
		//    tunnel below so behavior stays byte-identical to today.
		//    Gated by ROUTER_ENABLED (default off) while the router is being debugged.
		if (c.env.ROUTER_ENABLED === 'true') {
			try {
				const routerNs = c.env.PODGRES_ROUTER;
				const routerStub = routerNs.get(routerNs.idFromName(clientId));
				const routerResp = await routerStub.fetch(c.req.raw as any);
				if (routerResp.status === 101) return routerResp;
				console.warn(`[ws-router] router errored for ${clientId} (status=${routerResp.status}), falling back to direct tunnel`);
			} catch (routerErr: any) {
				console.error(`[ws-router] router unavailable for ${clientId}, falling back to direct tunnel: ${routerErr.message}`);
			}
		}

		// 2. Direct tunnel (today's behavior)
		const prepResp = await stub.fetch('http://do/prepare-ws', { headers: authHeaders });
		if (!prepResp.ok) return prepResp as any;

		// 3. Call wsConnect through getSandbox() proxy (required by SDK)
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

/**
 * Provisions a read replica for a primary database.
 *
 * LIFECYCLE:
 *   1. Validate region, verify primary DB exists and tier supports replicas
 *   2. Check replica count hasn't hit the tier limit
 *   3. Create a per-replica CF Queue (wal-{replicaId}) with push consumer
 *   4. Insert D1 records (replicas table: provisioning status, replicaState: LSN tracking)
 *   5. Trigger a fresh pgBackRest backup on the primary for diff-base restore
 *   6. Fetch primary status + API keys, provision a new DO stub in replica mode
 *   7. Update replica status to active/failed based on provision response
 *
 * PER-REPLICA QUEUE: Created before DO provisioning so the DO has queueId/queueName
 * available for configuration during its provision handler. The queue is deleted
 * during deprovisioning (DELETE route).
 *
 * @returns 202 with replicaId and status on success, 4xx/5xx on failure
 */
app.post('/databases/:clientId/replicas', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const body = await c.req.json() as { region?: Region };
		const region = body.region || 'weur';

		if (!VALID_REGIONS.includes(region)) {
			return c.json({ error: `Invalid region. Must be one of: ${VALID_REGIONS.join(', ')}` }, 400);
		}

		const db = createDb(c.env.DB);

		const primaryRows = await db.select().from(databases).where(eq(databases.clientId, clientId)).limit(1);
		if (primaryRows.length === 0) return c.json({ error: 'Primary database not found' }, 404);

		const primary = primaryRows[0];
		const tierFeatures = TIER_FEATURES[primary.tier as keyof typeof TIER_FEATURES] || TIER_FEATURES.free;
		if (tierFeatures.maxReplicas === 0) {
			return c.json({ error: `Tier ${primary.tier} does not support read replicas. Please upgrade.` }, 403);
		}

		const activeReplicas = await db.select().from(replicas)
			.where(and(eq(replicas.clientId, clientId), ne(replicas.status, 'deleted')));
		if (activeReplicas.length >= tierFeatures.maxReplicas) {
			return c.json({ error: `Maximum replicas (${tierFeatures.maxReplicas}) reached for tier ${primary.tier}` }, 403);
		}

		const replicaId = `rep_${clientId.slice(0, 16)}_${Date.now().toString(36)}`;
		const id = crypto.randomUUID();

		const queue = await createReplicaQueue(c.env, replicaId);

		await db.insert(replicas).values({
			id,
			clientId,
			replicaId,
			region,
			tier: primary.tier,
			status: 'provisioning',
			mode: 'read_only',
			queueId: queue.queueId,
			queueName: queue.queueName,
		});
		await db.insert(replicaState).values({
			id: crypto.randomUUID(),
			clientId,
			replicaId,
			primaryClientId: clientId,
			appliedLsn: '0/0',
			receivedLsn: '0/0',
		});

		const { stub: primaryStub } = await getSandboxStub(c.env, clientId);
		const backupResp = await primaryStub.fetch('http://do/backup', { method: 'POST' });
		if (!backupResp.ok) {
			const errBody = await backupResp.json().catch(() => null) as { error?: string } | null;
			return c.json({ error: `Primary backup failed: ${errBody?.error || backupResp.statusText}` }, 500);
		}

		const [primaryStatusResp, apiKeysResp] = await Promise.all([
			primaryStub.fetch('http://do/status'),
			primaryStub.fetch('http://do/api-keys'),
		]);
		if (!primaryStatusResp.ok) return c.json({ error: 'Primary database is not ready' }, 400);

		const primaryStatus: any = await primaryStatusResp.json();
		if (!primaryStatus.dbPassword) {
			return c.json({ error: 'Primary credentials unavailable' }, 500);
		}
		const apiKeysList: any = apiKeysResp.ok ? await apiKeysResp.json() : [];
		const apiKeys: Record<string, { keyId: string; keyHash: string; name: string; createdAt: number }> = {};
		for (const k of Array.isArray(apiKeysList) ? apiKeysList : []) {
			if (k.keyId && k.keyHash) {
				apiKeys[k.keyId] = { keyId: k.keyId, keyHash: k.keyHash, name: k.name || 'default', createdAt: k.createdAt || Date.now() };
			}
		}

		const ns = getSandboxNamespace(c.env, primary.tier || 'free');
		const replicaStub = ns.get(ns.idFromName(replicaId)) as any;

		const provisionResp = await replicaStub.fetch('http://do/provision', {
			method: 'POST',
			body: JSON.stringify({
				clientId: replicaId,
				region,
				tier: primary.tier,
				mode: 'replica',
				primaryClientId: clientId,
				apiKeys,
				dbPassword: primaryStatus.dbPassword,
				queueId: queue.queueId,
				queueName: queue.queueName,
			}),
		});

		await db.update(replicas)
			.set({ status: provisionResp.ok ? 'active' : 'failed', updatedAt: Math.floor(Date.now() / 1000) })
			.where(eq(replicas.replicaId, replicaId));

		// Push cache entry to primary DO (D1 bypass for WAL routing hot path)
		if (provisionResp.ok) {
			primaryStub.fetch('http://do/replica-cache/add', {
				method: 'POST',
				body: JSON.stringify({
					replicaId,
					queueId: queue.queueId,
					queueName: queue.queueName,
					tier: primary.tier,
				}),
			}).catch(() => console.error(`[replica-cache] add failed for ${replicaId}`));
		}

		const result = await provisionResp.json();
		return c.json({
			replicaId,
			clientId,
			region,
			tier: primary.tier,
			status: result.status === 'provisioning' ? 'provisioning' : (provisionResp.ok ? 'active' : 'failed'),
			primaryClientId: clientId,
		}, provisionResp.ok ? 202 : 500);
	} catch (err: any) {
		return c.json({ error: err.message }, 500);
	}
});

/**
 * Lists all active (non-deleted) replicas for a primary database.
 * Returns selected fields suitable for display: replicaId, region, tier, status, mode, createdAt.
 * Ordered by creation date descending (newest first).
 *
 * Deleted replicas are excluded via the status != 'deleted' filter.
 */
app.get('/databases/:clientId/replicas', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const db = createDb(c.env.DB);
		const rows = await db.select({
			replicaId: replicas.replicaId,
			region: replicas.region,
			tier: replicas.tier,
			status: replicas.status,
			mode: replicas.mode,
			createdAt: replicas.createdAt,
		}).from(replicas)
			.where(and(eq(replicas.clientId, clientId), ne(replicas.status, 'deleted')))
			.orderBy(desc(replicas.createdAt));
		return c.json(rows);
	} catch (err: any) {
		return c.json({ error: err.message }, 500);
	}
});

app.get('/databases/:clientId/replicas', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const db = createDb(c.env.DB);
		const rows = await db.select({
			replicaId: replicas.replicaId,
			region: replicas.region,
			tier: replicas.tier,
			status: replicas.status,
			mode: replicas.mode,
			createdAt: replicas.createdAt,
		}).from(replicas)
			.where(and(eq(replicas.clientId, clientId), ne(replicas.status, 'deleted')))
			.orderBy(desc(replicas.createdAt));
		return c.json(rows);
	} catch (err: any) {
		return c.json({ error: err.message }, 500);
	}
});

app.get('/databases/:clientId/replicas/:replicaId/status', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const replicaId = c.req.param('replicaId');

		const db = createDb(c.env.DB);
		const row = await db.select().from(replicas)
			.where(and(eq(replicas.clientId, clientId), eq(replicas.replicaId, replicaId)))
			.limit(1);
		if (row.length === 0) return c.json({ error: 'Replica not found' }, 404);

		const replica = row[0];
		if (replica.status === 'deleted') return c.json({ error: 'Replica has been deleted' }, 410);

		// Fetch live DO status
		const ns = getSandboxNamespace(c.env, replica.tier || 'free');
		const replicaStub = ns.get(ns.idFromName(replicaId)) as any;
		const doResp = await replicaStub.fetch('http://do/status');
		const doStatus: any = await doResp.json();

		const stateRow = await db.select().from(replicaState).where(eq(replicaState.replicaId, replicaId)).limit(1);

		return c.json({
			replicaId,
			clientId,
			region: replica.region,
			tier: replica.tier,
			status: doStatus.status || replica.status,
			mode: replica.mode,
			primaryClientId: stateRow[0]?.primaryClientId,
			appliedLsn: stateRow[0]?.appliedLsn,
			receivedLsn: stateRow[0]?.receivedLsn,
			lastHeartbeat: stateRow[0]?.lastHeartbeat,
			connectionString: doStatus.connectionString || null,
			do: doStatus,
		});
	} catch (err: any) {
		return c.json({ error: err.message }, 404);
	}
});

/**
 * Fix E rebuild trigger (WAL_AGENT_RELIABILITY_SPEC): rebuilds a replica from the
 * latest primary backup. Manual/admin variant — the same shared orchestration
 * (`triggerReplicaRebuild`) also auto-fires from the read path and the cron sweep.
 * Lifecycle: broken/active → rebuilding (atomic claim) → active | back to broken.
 */
app.post('/databases/:clientId/replicas/:replicaId/rebuild', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const replicaId = c.req.param('replicaId');

		const db = createDb(c.env.DB);
		const row = await db.select().from(replicas)
			.where(and(eq(replicas.clientId, clientId), eq(replicas.replicaId, replicaId)))
			.limit(1);
		if (row.length === 0) return c.json({ error: 'Replica not found' }, 404);
		const replica = row[0];
		if (replica.status === 'deleted') return c.json({ error: 'Replica has been deleted' }, 410);

		const result = await triggerReplicaRebuild(c.env, clientId, replica as any);
		if (result.skipped) return c.json({ ok: false, error: 'Rebuild already in progress' }, 409);
		if (!result.ok) return c.json({ error: `Rebuild failed: ${result.error}` }, 502);
		return c.json({ ok: true, replicaId, status: 'active' });
	} catch (err: any) {
		return c.json({ error: err.message }, 500);
	}
});

app.get('/databases/:clientId/replicas/:replicaId/debug/replicator', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const replicaId = c.req.param('replicaId');

		const db = createDb(c.env.DB);
		const row = await db.select().from(replicas)
			.where(and(eq(replicas.clientId, clientId), eq(replicas.replicaId, replicaId)))
			.limit(1);
		if (row.length === 0) return c.json({ error: 'Replica not found' }, 404);

		const ns = getSandboxNamespace(c.env, row[0].tier || 'free');
		const replicaStub = ns.get(ns.idFromName(replicaId)) as any;
		const response = await replicaStub.fetch('http://do/debug/replicator');
		return response as any;
	} catch (err: any) {
		return c.json({ error: err.message }, 404);
	}
});

/**
 * Deprovisions a read replica and cleans up all associated resources.
 *
 * CLEANUP SEQUENCE:
 *   1. Look up replica in D1; return 404 if not found
 *   2. Destroy the replica DO stub (kills PG, removes R2 backups, stops replicator)
 *   3. Delete the per-replica CF Queue (wal-{replicaId}) via CF Queues REST API
 *   4. Soft-delete the D1 replicas row (status = 'deleted' — keeps record for audit)
 *   5. Fully delete the replicaState row (LSN tracking no longer needed)
 *
 * Both DO destroy and Queue deletion are best-effort (caught errors) to ensure
 * D1 cleanup always succeeds even if the DO or Queue is in a bad state.
 *
 * @returns { status: 'deleted', replicaId }
 */
app.delete('/databases/:clientId/replicas/:replicaId', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const replicaId = c.req.param('replicaId');

		const db = createDb(c.env.DB);
		const row = await db.select().from(replicas)
			.where(and(eq(replicas.clientId, clientId), eq(replicas.replicaId, replicaId)))
			.limit(1);
		if (row.length === 0) return c.json({ error: 'Replica not found' }, 404);

		const replica = row[0];
		const ns = getSandboxNamespace(c.env, replica.tier || 'free');
		const replicaStub = ns.get(ns.idFromName(replicaId)) as any;
		await replicaStub.fetch('http://do/destroy', { method: 'POST' }).catch(() => {});

		if (replica.queueId) {
			await deleteReplicaQueue(c.env, replica.queueId).catch(() => {});
		}

		// Remove cache entry from primary DO (D1 bypass)
		getSandboxStub(c.env, clientId).then(({ stub }) =>
			stub.fetch('http://do/replica-cache/remove', {
				method: 'POST',
				body: JSON.stringify({ replicaId }),
			})
		).catch(() => console.error(`[replica-cache] remove failed for ${replicaId}`));

		await db.update(replicas)
			.set({ status: 'deleted' })
			.where(eq(replicas.replicaId, replicaId));
		await db.delete(replicaState).where(eq(replicaState.replicaId, replicaId));

		return c.json({ status: 'deleted', replicaId });
	} catch (err: any) {
		return c.json({ error: err.message }, 500);
	}
});

app.post('/databases/:clientId/replicas/:replicaId/query', async (c) => {
	try {
		const clientId = c.req.param('clientId');
		const replicaId = c.req.param('replicaId');
		const { sql, params } = await c.req.json();
		if (!sql) return c.json({ error: 'sql is required' }, 400);

		const db = createDb(c.env.DB);
		const row = await db.select().from(replicas)
			.where(and(eq(replicas.clientId, clientId), eq(replicas.replicaId, replicaId)))
			.limit(1);
		if (row.length === 0) return c.json({ error: 'Replica not found' }, 404);
		if (row[0].status === 'deleted') return c.json({ error: 'Replica has been deleted' }, 410);

		const ns = getSandboxNamespace(c.env, row[0].tier || 'free');
		const replicaStub = ns.get(ns.idFromName(replicaId)) as any;
		const headers: Record<string, string> = { 'Content-Type': 'application/json' };
		const auth = c.req.header('Authorization');
		if (auth) headers['Authorization'] = auth;
		const response = await replicaStub.fetch('http://do/query', {
			method: 'POST',
			headers,
			body: JSON.stringify({ sql, params }),
		});
		return response as any;
	} catch (err: any) {
		return c.json({ error: err.message }, 404);
	}
});

export default app;
