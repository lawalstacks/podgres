import { Hono } from 'hono';
import { createDb, databases } from '../../db';
import { eq, sql } from 'drizzle-orm';
import type { Env } from '../types';

const app = new Hono<{ Bindings: Env }>();

app.get('/admin/metrics', async (c) => {
	const db = createDb(c.env.DB);

	const activeByTier = await db
		.select({
			tier: databases.tier,
			count: sql<number>`count(*)`,
		})
		.from(databases)
		.where(eq(databases.status, 'active'))
		.groupBy(databases.tier);

	const statusCounts = await db
		.select({
			status: databases.status,
			count: sql<number>`count(*)`,
		})
		.from(databases)
		.groupBy(databases.status);

	const provisioned24h = await db
		.select({ count: sql<number>`count(*)` })
		.from(databases)
		.where(sql`created_at > datetime('now', '-1 day')`);

	const aeResp = await fetch(
		`https://api.cloudflare.com/client/v4/accounts/${c.env.CF_ACCOUNT_ID}/analytics_engine/sql`,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${c.env.CLOUDFLARE_API_TOKEN}`,
				'Content-Type': 'application/json',
			},
			body: `SELECT count() AS total, avg(double1) AS avg_latency_ms, max(double1) AS max_latency_ms, countIf(blob3 = 'error') AS errors, countIf(blob3 = 'read') AS reads, countIf(blob3 = 'write') AS writes, countIf(blob3 = 'multi') AS multi FROM podgres_metrics WHERE timestamp > now() - INTERVAL '1' HOUR`,
		},
	);

	let ae: any = { total: 0, avg_latency_ms: 0, max_latency_ms: 0, errors: 0, reads: 0, writes: 0, multi: 0 };
	let aeError: string | null = null;
	if (aeResp.ok) {
		const aeBody: any = await aeResp.json();
		ae = aeBody?.data?.[0] ?? aeBody?.result?.[0] ?? ae;
	} else {
		aeError = await aeResp.text();
	}

	const aeQps24h = await fetch(
		`https://api.cloudflare.com/client/v4/accounts/${c.env.CF_ACCOUNT_ID}/analytics_engine/sql`,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${c.env.CLOUDFLARE_API_TOKEN}`,
				'Content-Type': 'application/json',
			},
			body: `SELECT count() AS total FROM podgres_metrics WHERE timestamp > now() - INTERVAL '24' HOUR`,
		},
	);

	let ae24h: any = { total: 0 };
	if (aeQps24h.ok) {
		const aeBody: any = await aeQps24h.json();
		ae24h = aeBody?.data?.[0] ?? aeBody?.result?.[0] ?? ae24h;
	}

	const aePerDb = await fetch(
		`https://api.cloudflare.com/client/v4/accounts/${c.env.CF_ACCOUNT_ID}/analytics_engine/sql`,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${c.env.CLOUDFLARE_API_TOKEN}`,
				'Content-Type': 'application/json',
			},
			body: `SELECT blob1 AS clientId, count() AS queries, avg(double1) AS avg_ms, max(double1) AS max_ms, countIf(blob3 = 'error') AS errors FROM podgres_metrics WHERE timestamp > now() - INTERVAL '24' HOUR GROUP BY blob1 ORDER BY queries DESC`,
		},
	);

	let perDb: any[] = [];
	if (aePerDb.ok) {
		const body: any = await aePerDb.json();
		perDb = body?.data ?? body?.result ?? [];
	}

	return c.json({
		aeError,
		databases: {
			total: statusCounts.reduce((s, r) => s + r.count, 0),
			byStatus: Object.fromEntries(statusCounts.map((r) => [r.status, r.count])),
			activeByTier: Object.fromEntries(activeByTier.map((r) => [r.tier, r.count])),
			provisioned24h: provisioned24h[0]?.count ?? 0,
		},
		queries: {
			lastHour: ae.total,
			last24h: ae24h.total,
			qps: Math.round((ae.total / 3600) * 100) / 100,
			avgLatencyMs: Math.round(ae.avg_latency_ms * 100) / 100,
			maxLatencyMs: Math.round(ae.max_latency_ms * 100) / 100,
			errors: ae.errors,
			reads: ae.reads,
			writes: ae.writes,
			multi: ae.multi,
			perDatabase: perDb,
		},
	});
});

export default app;
