import type { DurableObjectNamespace } from '@cloudflare/workers-types';
import type { Env } from './types';
import { createDb, eq, databases, replicas } from '../db';

const NAMESPACE_MAP: Record<string, keyof Env> = {
	free: 'PODGRES_SANDBOX_FREE',
	starter: 'PODGRES_SANDBOX_STARTER',
	pro: 'PODGRES_SANDBOX_PRO',
	business: 'PODGRES_SANDBOX_BUSINESS',
	enterprise: 'PODGRES_SANDBOX_ENTERPRISE',
};

export function getSandboxNamespace(env: Env, tier: string): DurableObjectNamespace {
	const key = NAMESPACE_MAP[tier];
	if (!key) return env.PODGRES_SANDBOX;
	return env[key] as unknown as DurableObjectNamespace;
}

export async function getSandboxStub(env: Env, clientId: string): Promise<{ stub: DurableObjectNamespace['get'] extends (id: any) => infer R ? R : never; tier: string }> {
	const db = createDb(env.DB);
	let row = await db.select().from(databases).where(eq(databases.clientId, clientId)).limit(1);
	let tier = row[0]?.tier || 'free';

	// Replica IDs are in the replicas table, not databases
	if (row.length === 0) {
		const repRow = await db.select().from(replicas).where(eq(replicas.replicaId, clientId)).limit(1);
		if (repRow.length === 0) throw new Error('Database not found');
		tier = repRow[0].tier || 'free';
	}

	const ns = getSandboxNamespace(env, tier);
	const stub = ns.get(ns.idFromName(clientId)) as any;
	return { stub, tier };
}
