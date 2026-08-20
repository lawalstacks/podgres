import type { DurableObjectNamespace } from '@cloudflare/workers-types';
import type { Env } from './types';
import { createDb, eq, databases, replicas } from '../db';

/**
 * Maps tier names to their corresponding DO namespace bindings in the Worker env.
 * Each tier (free, starter, pro, business, enterprise) gets its own namespace
 * for resource isolation and per-tier capacity management.
 */
const NAMESPACE_MAP: Record<string, keyof Env> = {
	free: 'PODGRES_SANDBOX_FREE',
	starter: 'PODGRES_SANDBOX_STARTER',
	pro: 'PODGRES_SANDBOX_PRO',
	business: 'PODGRES_SANDBOX_BUSINESS',
	enterprise: 'PODGRES_SANDBOX_ENTERPRISE',
};

/**
 * Resolves the DurableObjectNamespace for a given tier.
 * Falls back to the default PODGRES_SANDBOX if the tier has no dedicated namespace.
 */
export function getSandboxNamespace(env: Env, tier: string): DurableObjectNamespace {
	const key = NAMESPACE_MAP[tier];
	if (!key) return env.PODGRES_SANDBOX;
	return env[key] as unknown as DurableObjectNamespace;
}

/**
 * Resolves a Durable Object stub for a database or replica by clientId/replicaId.
 *
 * First attempts to look up the ID in the `databases` table (primary databases).
 * Falls back to the `replicas` table for replica IDs. This dual-lookup pattern
 * allows the same routing function to handle both primary and replica DOs.
 *
 * @param env - Worker environment bindings
 * @param clientId - Primary database clientId or replica ID
 * @returns The DO stub and its tier name
 * @throws Error if neither databases nor replicas table contains the ID
 */
export async function getSandboxStub(env: Env, clientId: string): Promise<{ stub: DurableObjectNamespace['get'] extends (id: any) => infer R ? R : never; tier: string }> {
	const db = createDb(env.DB);
	let row = await db.select().from(databases).where(eq(databases.clientId, clientId)).limit(1);
	let tier = row[0]?.tier || 'free';

	if (row.length === 0) {
		const repRow = await db.select().from(replicas).where(eq(replicas.replicaId, clientId)).limit(1);
		if (repRow.length === 0) throw new Error('Database not found');
		tier = repRow[0].tier || 'free';
	}

	const ns = getSandboxNamespace(env, tier);
	const stub = ns.get(ns.idFromName(clientId)) as any;
	return { stub, tier };

}

const CF_API_BASE = 'https://api.cloudflare.com/client/v4';

export interface ReplicaQueue {
	queueId: string;
	queueName: string;
}

/**
 * Creates a per-replica Cloudflare Queue with a push consumer for WAL delivery.
 *
 * Each replica gets its own isolated queue (`wal-{replicaId}`) with the following
 * consumer settings matching the shared WAL_EVENTS_QUEUE:
 *   - batch_size: 100 — deliver up to 100 messages per invocation
 *   - max_wait_time_ms: 0 — immediate delivery, no batching delay
 *   - max_retries: 5 — retry before routing to DLQ
 *
 * The push consumer delivers messages directly to the `podgres` Worker's
 * queue() handler, eliminating the need for polling or alarms.
 *
 * @param env - Worker environment (requires CF_ACCOUNT_ID and CLOUDFLARE_API_TOKEN)
 * @param replicaId - Unique identifier for the replica (used to derive queue name)
 * @returns The queue ID and name for D1 storage
 * @throws Error if Queue creation or consumer binding fails
 */
export async function createReplicaQueue(env: Env, replicaId: string): Promise<ReplicaQueue> {
	const safeName = replicaId.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').substring(0, 63);
	const queueName = `wal-${safeName}`;

	// Step 1: Create the queue resource
	const createResp = await fetch(`${CF_API_BASE}/accounts/${env.CF_ACCOUNT_ID}/queues`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Authorization': `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
		},
		body: JSON.stringify({ queue_name: queueName }),
	});
	const createData = await createResp.json() as any;
	if (!createData.success) {
		throw new Error(`Queue creation failed: ${createData.errors?.[0]?.message || createResp.statusText}`);
	}
	const queueId = createData.result.queue_id;

	// Step 2: Attach push consumer — CF delivers to the Worker's queue() handler
	const consumerResp = await fetch(`${CF_API_BASE}/accounts/${env.CF_ACCOUNT_ID}/queues/${queueId}/consumers`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Authorization': `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
		},
		body: JSON.stringify({
			script_name: 'podgres',
			type: 'worker',
			settings: {
				batch_size: 100,
				// WAL events must NEVER be dropped: the replica DO cold-start (full restore,
				// 1-2 min) exceeds any small retry budget. High cap + DLQ = nothing lost
				// silently; overflow lands in podgres-wal-dlq for inspection.
				max_retries: 100,
				dead_letter_queue: 'podgres-wal-dlq',
				max_wait_time_ms: 0,
			},
		}),
	});
	const consumerData = await consumerResp.json() as any;
	if (!consumerData.success) {
		const errMsg = consumerData.errors?.[0]?.message || consumerResp.statusText;
		throw new Error(`Consumer creation failed: ${errMsg}`);
	}

	return { queueId, queueName };
}

/**
 * Deletes a per-replica queue by its Cloudflare Queue ID.
 * Called during replica deprovisioning to clean up the associated queue resource.
 * Best-effort: failures are logged but not propagated to avoid blocking replica deletion.
 */
export async function deleteReplicaQueue(env: Env, queueId: string): Promise<void> {
	await fetch(`${CF_API_BASE}/accounts/${env.CF_ACCOUNT_ID}/queues/${queueId}`, {
		method: 'DELETE',
		headers: { 'Authorization': `Bearer ${env.CLOUDFLARE_API_TOKEN}` },
	});
}

/**
 * Pulls messages from a queue via the CF Queues REST API (HTTP pull mode).
 * Used in the legacy polling alarm loop before the push consumer migration.
 * TODO: Remove after migration — push consumer eliminates need for pull.
 *
 * @param env - Worker environment
 * @param queueId - Target queue ID
 * @param batchSize - Max messages to pull (default: 50)
 * @returns Array of pulled messages with lease IDs for ack/retry
 */
export async function pullQueueMessages(env: Env, queueId: string, batchSize: number = 50): Promise<any[]> {
	const resp = await fetch(`${CF_API_BASE}/accounts/${env.CF_ACCOUNT_ID}/queues/${queueId}/messages/pull`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Authorization': `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
		},
		body: JSON.stringify({
			batch_size: batchSize,
			visibility_timeout_ms: 30000,
		}),
	});
	if (!resp.ok) {
		const text = await resp.text();
		console.error(`[queue-pull] HTTP ${resp.status} for queue ${queueId}: ${text.slice(0, 200)}`);
		return [];
	}
	const data = await resp.json() as any;
	if (!data.success) {
		console.error(`[queue-pull] API error for queue ${queueId}: ${data.errors?.[0]?.message || 'unknown'}`);
	}
	return data.result?.messages || [];
}

/**
 * Acknowledges or retries pulled messages via the CF Queues REST API.
 * After processing a batch, the caller provides:
 *   - acks: lease IDs of successfully processed messages
 *   - retries: lease IDs + delay for messages that need redelivery
 *
 * @param env - Worker environment
 * @param queueId - Target queue ID
 * @param acks - Array of lease IDs to acknowledge (remove from queue)
 * @param retries - Array of { lease_id, delay_seconds } for retry
 */
export async function ackQueueMessages(env: Env, queueId: string, acks: string[], retries: { lease_id: string; delay_seconds: number }[] = []): Promise<void> {
	const resp = await fetch(`${CF_API_BASE}/accounts/${env.CF_ACCOUNT_ID}/queues/${queueId}/messages/ack`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Authorization': `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
		},
		body: JSON.stringify({ acks: acks.map(id => ({ lease_id: id })), retries }),
	});
	if (!resp.ok) {
		const text = await resp.text();
		console.error(`[ack-queue] HTTP ${resp.status} for queue ${queueId}: ${text.slice(0, 200)}`);
	}
}

/**
 * Sends a single message to a Cloudflare Queue via the REST API.
 *
 * This is the primary entry point for both DDL and DML replication paths:
 *   - DDL: handleQuery sends schema changes directly to per-replica queues
 *   - DML: handleWALIngest sends transaction events to per-replica queues
 *
 * The message body is wrapped in CF's envelope format ({ body: ... }) and
 * delivered to the push consumer attached to the target queue.
 *
 * @param env - Worker environment (requires CF_ACCOUNT_ID and CLOUDFLARE_API_TOKEN)
 * @param queueId - Target queue ID (stored in D1 replicas table)
 * @param body - Message payload (contains clientId, replicaId, type, payload)
 * @throws Error if the HTTP request fails or returns a non-2xx status
 */
export async function sendQueueMessage(env: Env, queueId: string, body: any): Promise<void> {
	const resp = await fetch(`${CF_API_BASE}/accounts/${env.CF_ACCOUNT_ID}/queues/${queueId}/messages`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Authorization': `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
		},
		body: JSON.stringify({ body }),
	});
	if (!resp.ok) {
		const text = await resp.text();
		throw new Error(`sendMessage HTTP ${resp.status} for queue ${queueId}: ${text.slice(0, 200)}`);
	}
}
