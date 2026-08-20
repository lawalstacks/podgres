import { DurableObject } from 'cloudflare:workers';
import { createDb, eq, databases, credits, balances, sql } from '../../db';
import type { Env, Region, ProvisionRequest } from '../types';
import { getSandboxNamespace } from '../helpers';

export class PodgresDO extends DurableObject<Env> {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		switch (url.pathname) {
			case '/provision':
				return this.handleProvision(request);
			case '/status':
				return this.handleStatus(request);
			case '/destroy':
				return this.handleDestroy(request);
			default:
				return new Response('Not found', { status: 404 });
		}
	}

	async handleProvision(request: Request): Promise<Response> {
		const body = (await request.json()) as ProvisionRequest;
		const { clientId, region, tier = 'free' } = body;
		const db = createDb(this.env.DB);

		const existing = await db.select().from(databases).where(eq(databases.clientId, clientId)).limit(1);

		if (existing.length > 0 && existing[0].status !== 'deleted') {
			return Response.json({
				id: existing[0].id,
				connectionString: existing[0].connectionString,
				status: existing[0].status,
			});
		}

		const dbId = crypto.randomUUID();
		await db.insert(databases).values({ id: dbId, clientId, region, tier, status: 'provisioning' });

		this.ctx.waitUntil(this.provisionSandbox(dbId, clientId, region, tier));

		return Response.json({ id: dbId, clientId, region, status: 'provisioning' });
	}

	private async provisionSandbox(dbId: string, clientId: string, region: Region, tier: string): Promise<void> {
		const db = createDb(this.env.DB);

		try {
			const ns = getSandboxNamespace(this.env, tier);
			const sandboxId = ns.idFromName(clientId);
			const sandboxStub = ns.get(sandboxId);

			const res = await sandboxStub.fetch('http://do/provision', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ clientId, region }),
			});

			if (!res.ok) throw new Error(`Provision start failed: ${res.status} ${await res.text()}`);

			let info: { connectionString: string; hostname: string; user: string; password: string } | null = null;
			for (let attempt = 1; attempt <= 120; attempt++) {
				await new Promise((r) => setTimeout(r, 5000));

				const statusRes = await sandboxStub.fetch('http://do/status');
				if (!statusRes.ok) continue;

				const statusData = await statusRes.json() as any;
				if (statusData.status === 'active') {
					info = statusData;
					break;
				}
				if (statusData.status === 'failed') {
					throw new Error(statusData.error || 'Provisioning failed');
				}
				console.log(`[PodgresDO] ${clientId} still provisioning (attempt ${attempt}/120)`);
			}

			if (!info) throw new Error('Sandbox provisioning did not complete within timeout');

			await db
				.update(databases)
				.set({ status: 'active', connectionString: info.connectionString, tunnelHostname: info.hostname })
				.where(eq(databases.id, dbId));

			await db.insert(credits).values({
				id: crypto.randomUUID(),
				clientId,
				balanceUsd: tier === 'free' ? 0 : 10,
				totalSpent: 0,
			});

			// Billing gate (canRunQuery) reads podgres_balances, NOT credits — a fresh
			// client seeded only into credits started life blocked with "Balance
			// depleted". Mirror the credit into balances so provisioning yields a
			// usable client (10 free USD for paid tiers, 0 for free).
			const seedBalance = tier === 'free' ? 0 : 10;
			const monthKey = `${new Date().getUTCFullYear()}-${String(new Date().getUTCMonth() + 1).padStart(2, '0')}`;
			await db
				.insert(balances)
				.values({
					id: `bal_${clientId}`,
					clientId,
					tier,
					balanceUsd: seedBalance,
					totalDeposited: seedBalance,
					totalSpent: 0,
					freeHoursUsed: 0,
					freeHoursResetMonth: monthKey,
				})
				.onConflictDoUpdate({
					target: balances.clientId,
					set: { balanceUsd: seedBalance, tier },
				});

			console.log(`[PodgresDO] Successfully provisioned ${clientId} tier=${tier}`, JSON.stringify(info));
		} catch (err: any) {
			console.error(`[PodgresDO] Provisioning failed for ${clientId}:`, err.message);
			await db.update(databases).set({ status: 'failed' }).where(eq(databases.id, dbId));
		}
	}

	async handleStatus(request: Request): Promise<Response> {
		const clientId = new URL(request.url).searchParams.get('clientId');
		if (!clientId) return new Response('Missing clientId', { status: 400 });

		const db = createDb(this.env.DB);
		const row = await db.select().from(databases).where(eq(databases.clientId, clientId)).limit(1);

		if (row.length === 0) return new Response('Not found', { status: 404 });
		return Response.json(row[0]);
	}

	async handleDestroy(request: Request): Promise<Response> {
		const clientId = new URL(request.url).searchParams.get('clientId');
		if (!clientId) return new Response('Missing clientId', { status: 400 });

		const db = createDb(this.env.DB);
		const row = await db.select().from(databases).where(eq(databases.clientId, clientId)).limit(1);

		if (row.length === 0) return new Response('Not found', { status: 404 });

		try {
			const ns = getSandboxNamespace(this.env, row[0].tier || 'free');
			const sandboxId = ns.idFromName(clientId);
			const sandboxStub = ns.get(sandboxId);
			await sandboxStub.fetch('http://do/destroy', { method: 'POST' });
		} catch {
			// Best-effort
		}

		await db
			.update(databases)
			.set({ status: 'deleted', deletedAt: new Date() })
			.where(eq(databases.id, row[0].id));

		try {
			const objects = await this.env.ARCHIVE.list({ prefix: `clients/${clientId}/` });
			await Promise.all(objects.objects.map((obj) => this.env.ARCHIVE.delete(obj.key)));
		} catch {
			// Best-effort
		}

		return Response.json({ status: 'deleted' });
	}
}
