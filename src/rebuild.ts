import { createDb, eq, and, inArray, replicas } from '../db';
import { getSandboxNamespace, getSandboxStub } from './helpers';
import type { Env } from './types';

/**
 * Rebuild orchestration (WAL_AGENT_RELIABILITY_SPEC Fix E) — shared by the manual
 * admin route, the read-path auto-heal (Router DO) and the wal-gap notifier.
 *
 * Lifecycle: broken → rebuilding (atomic claim) → active | broken.
 * The claim (status='broken'/'active' → 'rebuilding') is atomic in D1, so
 * concurrent triggers never rebuild the same replica twice.
 *
 * Re-claim: a row stuck in 'rebuilding' is NOT bricked — before skipping, the
 * trigger probes the replica DO's /status. `rebuildInProgress=false` means the
 * row is stale (no rebuild actually in flight) and it is re-claimed and re-fired.
 * The probe resurrects a dead DO, whose boot reconciliation (PodgresSandbox
 * reconcileRebuildState) first repairs the row to 'broken', so the re-claim
 * always sees an eligible state on the retry.
 *
 * Sequence: fresh primary diff backup (restore base ≈ now → minimal re-stream
 * gap) → replica DO /rebuild. The DO writes its own terminal D1 status inside
 * handleRebuild — this orchestrator never touches status on completion, so a
 * request killed mid-flight cannot strand the row.
 */
export async function triggerReplicaRebuild(
	env: Env,
	clientId: string,
	replica: { replicaId: string; tier: string },
): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
	const now = Math.floor(Date.now() / 1000);
	const db = createDb(env.DB);

	const row = await db.select({ status: replicas.status })
		.from(replicas)
		.where(and(eq(replicas.replicaId, replica.replicaId), eq(replicas.clientId, clientId)))
		.limit(1);
	if (!row[0]) return { ok: false, error: 'Replica not found' };
	if (row[0].status === 'deleted') return { ok: false, error: 'Replica has been deleted' };

	try {
		const eligible = ['broken', 'active'];
		let claimed = false;

		if (eligible.includes(row[0].status)) {
			const claim = await db.update(replicas)
				.set({ status: 'rebuilding', updatedAt: now })
				.where(and(eq(replicas.replicaId, replica.replicaId), inArray(replicas.status, eligible)));
			claimed = ((claim as any).meta?.changes ?? 0) > 0;
		} else if (row[0].status === 'rebuilding') {
			// Stuck row: is a rebuild actually in flight on the DO? The DO is the
			// authority — probe it. Probing a dead DO resurrects it, whose boot
			// reconcile repairs the row to 'broken' before we re-claim.
			const ns = getSandboxNamespace(env, replica.tier);
			const stub = ns.get(ns.idFromName(replica.replicaId)) as any;
			let inFlight = true;
			try {
				const resp = await stub.fetch('http://do/status');
				const body = await resp.json().catch(() => ({})) as any;
				inFlight = body?.rebuildInProgress === true;
			} catch (err: any) {
				console.error(`[rebuild] ${replica.replicaId} status probe failed: ${err.message}`);
				inFlight = false;
			}
			if (inFlight) {
				console.log(`[rebuild] ${replica.replicaId} rebuild in flight, skipping`);
				return { ok: false, skipped: true };
			}
			const reclaim = await db.update(replicas)
				.set({ status: 'rebuilding', updatedAt: now })
				.where(eq(replicas.replicaId, replica.replicaId));
			claimed = ((reclaim as any).meta?.changes ?? 0) > 0;
			if (claimed) console.log(`[rebuild] ${replica.replicaId} stale 'rebuilding' re-claimed`);
		}

		if (!claimed) {
			console.log(`[rebuild] ${replica.replicaId} not eligible (status=${row[0].status}), skipping`);
			return { ok: false, skipped: true };
		}
		console.log(`[rebuild] ${replica.replicaId} claimed (rebuilding)`);
	} catch (err: any) {
		console.error(`[rebuild] claim failed for ${replica.replicaId}: ${err.message}`);
		return { ok: false, error: err.message };
	}

	try {
		// 1. Fresh primary backup first — the replica restores from the latest baseline,
		// so the gap the rebuild must close is as small as possible.
		try {
			const { stub } = await getSandboxStub(env, clientId);
			const backupResp = await stub.fetch('http://do/backup', { method: 'POST' });
			if (!backupResp.ok) {
				console.error(`[rebuild] primary backup failed for ${clientId}: ${backupResp.status}`);
			}
		} catch (err: any) {
			console.error(`[rebuild] primary backup error for ${clientId}: ${err.message}`);
		}

		// 2. Rebuild the replica DO (restore + re-arm checkpoint + re-stream). The DO
		// writes the terminal D1 status itself — no state to reconcile here.
		const ns = getSandboxNamespace(env, replica.tier);
		const replicaStub = ns.get(ns.idFromName(replica.replicaId)) as any;
		const rebuildResp = await replicaStub.fetch('http://do/rebuild', {
			method: 'POST',
			headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}` },
		});
		const body = await rebuildResp.json().catch(() => ({})) as any;
		if (rebuildResp.status === 409) {
			console.log(`[rebuild] ${replica.replicaId} already rebuilding on DO, skipping`);
			return { ok: false, skipped: true };
		}
		if (!rebuildResp.ok || !body.ok) {
			throw new Error(body.error || `rebuild HTTP ${rebuildResp.status}`);
		}

		console.log(`[rebuild] ${replica.replicaId} rebuild fired (DO owns terminal state)`);
		return { ok: true };
	} catch (err: any) {
		console.error(`[rebuild] ${replica.replicaId} failed: ${err.message}`);
		return { ok: false, error: err.message };
	}
}
