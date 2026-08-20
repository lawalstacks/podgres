/**
 * Shared DDL-replication helpers used by both transports (REST handleQuery and
 * the WS Router DO) so schema DDL issued over WebSockets reaches replicas the
 * same way REST does.
 *
 * A statement counts as DDL when it matches DDL_PATTERN — identical to the
 * rule in PodgresSandbox.handleQuery. The SQL text is forwarded verbatim to
 * each replica's queue (or the legacy WAL_EVENTS_QUEUE for replicas without a
 * per-replica queue), where the worker's /wal-ddl route applies it.
 */
import { createDb, eq, and, replicas } from '../db';
import { sendQueueMessage } from './helpers';
import type { Env } from './types';

export const DDL_PATTERN = /^\s*(CREATE|ALTER|DROP|TRUNCATE|COMMENT|GRANT|REVOKE)\b/i;

export interface ReplicaRef {
	replicaId: string;
	queueId: string | null;
	queueName: string | null;
}

export async function loadActiveReplicas(env: Env, clientId: string): Promise<ReplicaRef[]> {
	try {
		const db = createDb(env.DB);
		const rows = await db
			.select({
				replicaId: replicas.replicaId,
				queueId: replicas.queueId,
				queueName: replicas.queueName,
			})
			.from(replicas)
			.where(and(eq(replicas.clientId, clientId), eq(replicas.status, 'active')));
		return rows as unknown as ReplicaRef[];
	} catch (err: any) {
		console.error(`[replication] loadActiveReplicas failed for ${clientId}: ${err.message}`);
		return [];
	}
}

export async function sendDdlToReplicas(
	env: Env,
	clientId: string,
	sql: string,
	replicaList: ReplicaRef[],
): Promise<void> {
	let hasLegacyReplica = false;
	for (const r of replicaList) {
		if (r.queueId && r.queueName) {
			await sendQueueMessage(env, r.queueId, {
				clientId,
				replicaId: r.replicaId,
				type: 'ddl',
				payload: { sql },
				timestamp: Date.now(),
			});
		} else {
			hasLegacyReplica = true;
		}
	}

	if (hasLegacyReplica) {
		await env.WAL_EVENTS_QUEUE.send({
			clientId,
			type: 'ddl',
			payload: { sql },
			timestamp: Date.now(),
		});
	}

	console.log(
		`[ddl-replicate] sent DDL for ${clientId}: ${sql.substring(0, 100)} (${replicaList.length} replicas)`,
	);
}

export async function replicateDdl(env: Env, clientId: string, sql: string): Promise<void> {
	const replicaList = await loadActiveReplicas(env, clientId);
	if (replicaList.length === 0) return;
	await sendDdlToReplicas(env, clientId, sql, replicaList);
}
