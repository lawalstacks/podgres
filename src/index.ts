import { Hono } from 'hono';
import type { Env } from './types';
import type { MessageBatch, ExecutionContext } from '@cloudflare/workers-types';
import { PodgresDO } from './do/PodgresDO';
import { PodgresRouterDO } from './do/PodgresRouterDO';
import {
	PodgresSandboxBase,
	PodgresSandboxFree,
	PodgresSandboxStarter,
	PodgresSandboxPro,
	PodgresSandboxBusiness,
	PodgresSandboxEnterprise,
} from './do/PodgresSandbox';
import { getSandboxStub, getSandboxNamespace, sendQueueMessage } from './helpers';
import { triggerReplicaRebuild } from './rebuild';
import { createDb, eq, and, replicas, replicaState } from '../db';
import databaseRoutes from './routes/databases';
import adminRoutes from './routes/admin';
import ormProxyRoutes from './routes/orm-proxy';

const app = new Hono<{ Bindings: Env }>();

app.route('/v1', databaseRoutes);
app.route('/v1', adminRoutes);
app.route('/v1', ormProxyRoutes);

app.get('/health', (c) => c.json({ ok: true }));

/**
 * Compares two PostgreSQL LSN (Log Sequence Number) strings.
 *
 * LSN format: "X/Y" where X and Y are 32-bit hex integers.
 * Example: "0/3000060" represents byte offset 0x3000060 in the WAL stream.
 *
 * @returns Negative if a < b, 0 if equal, positive if a > b
 */
function compareLsn(a: string, b: string): number {
	const [aHi, aLo] = a.split('/').map(Number);
	const [bHi, bLo] = b.split('/').map(Number);
	if (aHi !== bHi) return aHi - bHi;
	return aLo - bLo;
}

export {
	PodgresDO,
	PodgresRouterDO,
	PodgresSandboxBase as PodgresSandbox,
	PodgresSandboxBase,
	PodgresSandboxFree,
	PodgresSandboxStarter,
	PodgresSandboxPro,
	PodgresSandboxBusiness,
	PodgresSandboxEnterprise,
};

/**
 * Handles WebSocket upgrade for WAL ingest from wal-agent sidecars.
 *
 * AUTHENTICATION:
 * The wal-agent uses the primary database's API key as the Bearer token.
 * We validate it by calling the primary DO's /auth endpoint.
 *
 * PROTOCOL:
 * After upgrade, the server socket reads JSON messages and immediately
 * forwards them to per-replica queues (or the shared WAL_EVENTS_QUEUE
 * for legacy replicas). Each successful Queue send is acknowledged
 * with {"commitLsn":"..."}. The publisher uses the ACK to advance the
 * replication slot's restart_lsn.
 *
 * ROUTING (primary DO replica cache):
 *   - Resolves the primary DO stub once per connection
 *   - Calls the DO's /replica-cache endpoint per message (in-memory, zero I/O)
 *   - Replicas with queueId get direct per-replica delivery via sendQueueMessage()
 *   - Replicas without a per-replica queue fall back to the shared queue
 *   - Falls back to D1 query if DO cache is unavailable (cold start / error)
 *
 * @returns 101 WebSocket upgrade on success, 404/401/426 on failure
 */
async function handleWALIngest(request: Request, env: Env): Promise<Response> {
	const url = new URL(request.url);
	const match = url.pathname.match(/^\/v1\/databases\/([^/]+)\/wal$/);
	if (!match) {
		return new Response('not found', { status: 404 });
	}
	const clientId = match[1];

	const upgradeHeader = request.headers.get('Upgrade');
	if (upgradeHeader !== 'websocket') {
		return new Response('expected websocket', { status: 426 });
	}

	const auth = request.headers.get('Authorization') || '';
	const token = auth.replace(/^Bearer\s+/i, '').trim();
	if (!token) {
		return new Response('unauthorized', { status: 401 });
	}

	const webSocketPair = new WebSocketPair();
	const [client, server] = Object.values(webSocketPair);
	server.accept();
	console.log(`[wal-ingest] websocket accepted for ${clientId}`);

	// Resolve primary DO stub once — used for replica cache lookups on each message
	const stubPromise = getSandboxStub(env, clientId).then(r => r.stub).catch(() => null);

	server.addEventListener('message', async (event) => {
		try {
			const data = typeof event.data === 'string' ? event.data : '';
			console.log(`[wal-ingest] received msg from ${clientId}, len=${data.length}`);
			const parsed = JSON.parse(data) as {
				clientId?: string;
				replicaId?: string;
				type?: string;
				payload?: any;
				timestamp?: number;
			};

			const msgClientId = parsed.clientId || clientId;

			// Fetch replica topology from primary DO in-memory cache
			let activeReplicas: Array<{ replicaId: string; queueId: string | null; queueName: string | null; tier: string }> = [];
			const stub = await stubPromise;
			if (stub) {
				try {
					const resp = await stub.fetch('http://do/replica-cache', { method: 'GET' });
					if (resp.ok) activeReplicas = await resp.json();
				} catch (e: any) {
					console.error(`[wal-ingest] DO cache error for ${msgClientId}: ${e.message}`);
				}
			}

			// Fall back to D1 if DO cache returned empty
			if (activeReplicas.length === 0) {
				console.log(`[wal-ingest] DO cache empty for ${msgClientId}, falling back to D1`);
				const db = createDb(env.DB);
				const rows = await db.select({
					replicaId: replicas.replicaId,
					queueId: replicas.queueId,
					queueName: replicas.queueName,
					tier: replicas.tier,
				}).from(replicas)
					.where(and(eq(replicas.clientId, msgClientId), eq(replicas.status, 'active')));
				activeReplicas = rows as any[];
			}

			if (activeReplicas.length === 0) {
				console.log(`[wal-ingest] no active replicas for ${msgClientId}, sending to shared queue`);
				await env.WAL_EVENTS_QUEUE.send({
					clientId: msgClientId,
					replicaId: null,
					type: parsed.type || 'transaction',
					payload: parsed.payload,
					timestamp: parsed.timestamp || Date.now(),
				});
			} else {
				console.log(`[wal-ingest] ${activeReplicas.length} active replicas for ${msgClientId}`);
				const msgBody = {
					clientId: msgClientId,
					type: parsed.type || 'transaction',
					payload: parsed.payload,
					timestamp: parsed.timestamp || Date.now(),
				};

			for (const replica of activeReplicas) {
				if (replica.queueId && replica.queueName && replica.queueName !== 'podgres-wal-events') {
					console.log(`[wal-ingest] sending to per-replica queue ${replica.queueName} (replica=${replica.replicaId})`);
					await sendQueueMessage(env, replica.queueId, { ...msgBody, replicaId: replica.replicaId });
				} else {
						console.log(`[wal-ingest] fallback to shared queue for ${replica.replicaId} (queueId=${replica.queueId} queueName=${replica.queueName})`);
						await env.WAL_EVENTS_QUEUE.send({
							...msgBody,
							replicaId: replica.replicaId,
						});
					}
				}
			}
			console.log(`[wal-ingest] queue send OK`);

			const commitLsn = parsed.payload?.commitLsn || '';
			server.send(JSON.stringify({ commitLsn, ok: true }));
			console.log(`[wal-ingest] ack sent: commitLsn=${commitLsn}`);
		} catch (err: any) {
			console.error(`[wal-ingest] message error for ${clientId}: ${err.message}`);
			try {
				server.send(JSON.stringify({ ok: false, error: err.message }));
			} catch (sendErr: any) {
				console.error(`[wal-ingest] ack send failed: ${sendErr.message}`);
			}
		}
	});

	server.addEventListener('close', () => {
		console.log(`[wal-ingest] connection closed for ${clientId}`);
	});

	(async () => {
		try {
			const { stub } = await getSandboxStub(env, clientId);
			const authResp = await stub.fetch('http://do/auth', {
				method: 'GET',
				headers: { Authorization: `Bearer ${token}` },
			});
			if (!authResp.ok) {
				console.log(`[wal-ingest] auth failed for ${clientId}, closing socket`);
				server.close(4001, 'unauthorized');
			} else {
				console.log(`[wal-ingest] auth OK for ${clientId}`);
			}
		} catch (err: any) {
			console.error(`[wal-ingest] auth error for ${clientId}: ${err.message}`);
			server.close(4001, 'auth error');
		}
	})();

	return new Response(null, { status: 101, webSocket: client });
}

/**
 * Fix C (WAL_AGENT_RELIABILITY_SPEC): durable resume position for the wal-agent.
 *
 * Returns the minimum applied_lsn across all replicas of a client (the most-behind
 * replica defines the required retention point). The publisher combines this with the
 * slot's confirmed_flush_lsn before START_REPLICATION so a recreated slot never
 * silently skips events the replicas have not applied.
 *
 * AUTH: same as /wal — Bearer API key validated against the primary DO /auth.
 */
async function handleResumeLSN(request: Request, env: Env): Promise<Response> {
	const url = new URL(request.url);
	const match = url.pathname.match(/^\/v1\/databases\/([^/]+)\/wal\/resume-lsn$/);
	if (!match) {
		return new Response('not found', { status: 404 });
	}
	const clientId = match[1];

	const auth = request.headers.get('Authorization') || '';
	const token = auth.replace(/^Bearer\s+/i, '').trim();
	if (!token) {
		return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
	}

	try {
		const { stub } = await getSandboxStub(env, clientId);
		const authResp = await stub.fetch('http://do/auth', {
			method: 'GET',
			headers: { Authorization: `Bearer ${token}` },
		});
		if (!authResp.ok) {
			return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
		}
	} catch (err: any) {
		return new Response(JSON.stringify({ error: `auth error: ${err.message}` }), { status: 500, headers: { 'Content-Type': 'application/json' } });
	}

	try {
		const db = createDb(env.DB);
		const rows = await db.select({ appliedLsn: replicaState.appliedLsn })
			.from(replicaState)
			.where(eq(replicaState.clientId, clientId));

		let resumeLsn = '0/0';
		for (const row of rows) {
			if (compareLsn(row.appliedLsn, resumeLsn) < 0) {
				resumeLsn = row.appliedLsn;
			}
		}
		console.log(`[resume-lsn] clientId=${clientId} replicas=${rows.length} resumeLsn=${resumeLsn}`);
		return new Response(JSON.stringify({ resumeLsn, replicas: rows.length }), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		});
	} catch (err: any) {
		console.error(`[resume-lsn] error for ${clientId}: ${err.message}`);
		return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: { 'Content-Type': 'application/json' } });
	}
}

/**
 * Fix E (WAL_AGENT_RELIABILITY_SPEC): primary slot resume position lost (58P01) →
 * every replica of this client has an unrecoverable data gap. Marks them `broken` so
 * they are rebuilt from a fresh backup instead of silently serving stale data.
 * AUTH: same as /wal — Bearer API key validated against the primary DO /auth.
 */
async function handleGapNotify(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const url = new URL(request.url);
	const match = url.pathname.match(/^\/v1\/databases\/([^/]+)\/wal\/gap$/);
	if (!match) {
		return new Response('not found', { status: 404 });
	}
	const clientId = match[1];

	const auth = request.headers.get('Authorization') || '';
	const token = auth.replace(/^Bearer\s+/i, '').trim();
	if (!token) {
		return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
	}

	try {
		const { stub } = await getSandboxStub(env, clientId);
		const authResp = await stub.fetch('http://do/auth', {
			method: 'GET',
			headers: { Authorization: `Bearer ${token}` },
		});
		if (!authResp.ok) {
			return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
		}
	} catch (err: any) {
		return new Response(JSON.stringify({ error: `auth error: ${err.message}` }), { status: 500, headers: { 'Content-Type': 'application/json' } });
	}

	try {
		const db = createDb(env.DB);
		const now = Math.floor(Date.now() / 1000);
		const updated = await db.update(replicas)
			.set({ status: 'broken', updatedAt: now })
			.where(and(eq(replicas.clientId, clientId), eq(replicas.status, 'active')));
		const affected = updated.meta.changes || 0;
		console.log(`[wal-gap] clientId=${clientId} replicas marked broken: ${affected}`);

		// Event-driven auto-rebuild (Fix E): the gap notification IS the trigger — fire
		// the rebuild immediately for every replica just marked broken, not on a poll.
		// Each triggerReplicaRebuild claim is atomic, so concurrent calls (read path)
		// never double-rebuild. waitUntil keeps the response fast for the wal-agent.
		if (affected > 0) {
			const rows = await db.select({ replicaId: replicas.replicaId, tier: replicas.tier })
				.from(replicas)
				.where(and(eq(replicas.clientId, clientId), eq(replicas.status, 'broken')));
			for (const r of rows) {
				ctx.waitUntil(
					triggerReplicaRebuild(env, clientId, { replicaId: r.replicaId, tier: r.tier })
						.then((result) => console.log(`[wal-gap] auto-rebuild ${r.replicaId}: ${result.ok ? 'ok' : result.skipped ? 'skipped' : `failed: ${result.error}`}`))
						.catch((err: any) => console.error(`[wal-gap] auto-rebuild ${r.replicaId} error: ${err.message}`)),
				);
			}
		}
		return new Response(JSON.stringify({ ok: true, broken: affected }), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		});
	} catch (err: any) {
		console.error(`[wal-gap] error for ${clientId}: ${err.message}`);
		return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: { 'Content-Type': 'application/json' } });
	}
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext) {
		const url = new URL(request.url);
		if (url.pathname.match(/^\/v1\/databases\/[^/]+\/wal$/)) {
			return handleWALIngest(request, env);
		}
		if (url.pathname.match(/^\/v1\/databases\/[^/]+\/wal\/resume-lsn$/)) {
			return handleResumeLSN(request, env);
		}
		if (url.pathname.match(/^\/v1\/databases\/[^/]+\/wal\/gap$/)) {
			return handleGapNotify(request, env, ctx);
		}
		if (url.pathname === '/admin/wal-debug' && request.method === 'POST') {
			const body = await request.json().catch(() => ({})) as { clientId?: string };
			const clientId = body.clientId;
			if (!clientId) return new Response(JSON.stringify({ error: 'clientId required' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
			try {
				const { stub } = await getSandboxStub(env, clientId);
				const resp = await stub.fetch('http://do/admin/wal-debug', {
					method: 'POST',
					headers: { Authorization: request.headers.get('Authorization') || '' },
					body: JSON.stringify(body),
				});
				return resp;
			} catch (err: any) {
				return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: { 'Content-Type': 'application/json' } });
			}
		}
		if (url.pathname === '/admin/kill-wal' && request.method === 'POST') {
			const body = await request.json().catch(() => ({})) as { clientId?: string };
			const clientId = body.clientId;
			if (!clientId) return new Response(JSON.stringify({ error: 'clientId required' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
			try {
				const { stub } = await getSandboxStub(env, clientId);
				const resp = await stub.fetch('http://do/admin/kill-wal', {
					method: 'POST',
					headers: { Authorization: request.headers.get('Authorization') || '' },
					body: JSON.stringify(body),
				});
				return resp;
			} catch (err: any) {
				return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: { 'Content-Type': 'application/json' } });
			}
		}
		return app.fetch(request, env);
	},
	/**
	 * Cloudflare Queue push consumer — handles both per-replica and shared queues.
	 *
	 * DISPATCH:
	 *   Per-replica queues (wal-*): Messages routed directly to the target replica DO
	 *     via getSandboxStub(replicaId). DDL -> /wal-ddl, Transaction -> /wal-replay.
	 *     Shared queue fallback replicas are skipped here (handled by shared queue).
	 *
	 *   Shared queue (WAL_EVENTS_QUEUE): Processes messages in LSN order for legacy
	 *     replicas. For each replica, checks appliedLsn >= commitLsn for idempotency,
	 *     then forwards to the replica DO. Skips replicas with per-replica queues
	 *     (already handled by the push consumer path above).
	 *
	 * DDL LOOP PREVENTION:
	 *   handleQuery() sends DDL directly to per-replica queues. The per-replica
	 *     queue handler above routes them. The shared queue handler filters to
	 *     legacy-only replicas (no queueId/queueName). This ensures no double-delivery.
	 *
	 * @param batch - MessageBatch from CF Queues (possibly containing 100 messages)
	 * @param env - Worker environment bindings
	 */
	async queue(batch: MessageBatch, env: Env) {
		const queueName = batch.queue;
		const isPerReplica = queueName?.startsWith('wal-');

		// DLQ observability: WAL events that exhausted their retry budget must never
		// vanish silently — log every overflow with its payload shape for ops triage.
		if (queueName === 'podgres-wal-dlq') {
			for (const msg of batch.messages) {
				console.error(`[wal-dlq] overflow message: queue=${queueName} ts=${msg.timestamp} body=${JSON.stringify(msg.body).slice(0, 500)}`);
				msg.ack();
			}
			return;
		}

		if (isPerReplica) {
			for (const msg of batch.messages) {
				const body = msg.body as any;
				const targetId = body.replicaId || body.clientId;
				if (!targetId) {
					msg.ack();
					continue;
				}
				try {
					const { stub } = await getSandboxStub(env, targetId);
					if (body.type === 'ddl' && body.payload?.sql) {
						const res = await stub.fetch('http://do/wal-ddl', {
							method: 'POST',
							body: JSON.stringify({ sql: body.payload.sql }),
						});
						if (res.ok) msg.ack(); else msg.retry({ delaySeconds: 5 });
					} else if (body.type === 'transaction' && body.payload?.events?.length) {
						const res = await stub.fetch('http://do/wal-replay', {
							method: 'POST',
							body: JSON.stringify({ commitLsn: body.payload.commitLsn, events: body.payload.events }),
						});
						if (res.ok) msg.ack(); else msg.retry({ delaySeconds: 5 });
					} else {
						msg.ack();
					}
				} catch (err: any) {
					console.error(`[per-replica-queue] error: ${err.message}`);
					msg.retry({ delaySeconds: 5 });
				}
			}
			return;
		}

		const db = createDb(env.DB);

		const sorted = [...batch.messages].sort((a: any, b: any) => {
			const aBody = a.body as any;
			const bBody = b.body as any;
			const aLsn = aBody?.payload?.commitLsn || '0/0';
			const bLsn = bBody?.payload?.commitLsn || '0/0';
			return compareLsn(aLsn, bLsn);
		});

		for (const msg of sorted) {
			const body = msg.body as any;
			if (body && body.type === 'transaction' && body.payload) {
				const { clientId, payload } = body;
				const { commitLsn, events } = payload;
				try {
					const replicaRows = await db.select().from(replicas)
						.where(and(eq(replicas.clientId, clientId), eq(replicas.status, 'active')));

					if (replicaRows.length === 0) {
						console.log(`[wal-queue] tx clientId=${clientId} events=${events?.length || 0} lsn=${commitLsn} replicas=0 (no replicas, ack)`);
						msg.ack();
						continue;
					}

					let retryNeeded = false;
					for (const replica of replicaRows) {
						if (replica.queueId && replica.queueName && replica.queueName !== 'podgres-wal-events') {
							continue;
						}

						try {
							const stateRow = await db.select().from(replicaState)
								.where(eq(replicaState.replicaId, replica.replicaId))
								.limit(1);

							const appliedLsn = stateRow[0]?.appliedLsn || '0/0';

							if (compareLsn(appliedLsn, commitLsn) >= 0) {
								continue;
							}

							const ns = getSandboxNamespace(env, replica.tier);
							const stub = ns.get(ns.idFromName(replica.replicaId)) as any;
							const res = await stub.fetch('http://do/wal-replay', {
								method: 'POST',
								headers: { 'Content-Type': 'application/json' },
								body: JSON.stringify({ commitLsn, events }),
							});

							if (res.ok) {
								const body = await res.json() as { applied: number; missingTables?: string[] };
								if (body.applied > 0) {
									const now = Math.floor(Date.now() / 1000);
									if (stateRow.length > 0) {
										await db.update(replicaState)
											.set({ appliedLsn: commitLsn, lastHeartbeat: now, updatedAt: now })
											.where(eq(replicaState.replicaId, replica.replicaId));
									}
									console.log(`[wal-queue] replayed clientId=${clientId} replica=${replica.replicaId} lsn=${commitLsn} applied=${body.applied} total=${events?.length || 0}`);
								} else {
									console.error(`[wal-queue] applied=0 clientId=${clientId} replica=${replica.replicaId} lsn=${commitLsn} missing=${body.missingTables?.join(',') || 'none'}`);
									retryNeeded = true;
								}
							} else {
								const errText = await res.text();
								console.error(`[wal-queue] replay failed replica=${replica.replicaId}: ${res.status} ${errText}`);
								retryNeeded = true;
							}
						} catch (replicaErr: any) {
							console.error(`[wal-queue] replica ${replica.replicaId} error: ${replicaErr.message}`);
							retryNeeded = true;
						}
					}
					if (retryNeeded) {
						msg.retry({ delaySeconds: 2 });
					} else {
						msg.ack();
					}
				} catch (err: any) {
					console.error(`[wal-queue] failed for ${clientId}: ${err.message}`);
					msg.retry({ delaySeconds: 2 });
				}
				continue;
			}

			if (body && body.type === 'ddl' && body.payload) {
				const { clientId } = body;
				const { sql } = body.payload;
				try {
					const replicaRows = await db.select().from(replicas)
						.where(and(eq(replicas.clientId, clientId), eq(replicas.status, 'active')));

					const legacyReplicas = replicaRows.filter(
						r => !(r.queueId && r.queueName && r.queueName !== 'podgres-wal-events')
					);

					if (legacyReplicas.length === 0) {
						msg.ack();
						continue;
					}

					let retryNeeded = false;
					for (const replica of legacyReplicas) {
						try {
							const ns = getSandboxNamespace(env, replica.tier);
							const stub = ns.get(ns.idFromName(replica.replicaId)) as any;
							const res = await stub.fetch('http://do/wal-ddl', {
								method: 'POST',
								headers: { 'Content-Type': 'application/json' },
								body: JSON.stringify({ sql }),
							});
							if (!res.ok) {
								const errText = await res.text();
								console.error(`[wal-queue] ddl failed legacy replica=${replica.replicaId}: ${res.status} ${errText}`);
								retryNeeded = true;
							}
						} catch (replicaErr: any) {
							console.error(`[wal-queue] ddl legacy replica ${replica.replicaId} error: ${replicaErr.message}`);
							retryNeeded = true;
						}
					}
					if (retryNeeded) {
						msg.retry({ delaySeconds: 2 });
					} else {
						msg.ack();
					}
				} catch (err: any) {
					console.error(`[wal-queue] ddl failed for ${clientId}: ${err.message}`);
					msg.retry({ delaySeconds: 2 });
				}
				continue;
			}

			const { clientId, db: dbName }: { clientId: string; db: string } = body;
			try {
				const { stub } = await getSandboxStub(env, clientId);
				await stub.fetch('http://do/refresh-pg-stat', {
					method: 'POST',
					body: JSON.stringify({ db: dbName }),
				});
				msg.ack();
			} catch (err: any) {
				console.error(`[queue] refresh-pg-stat failed for ${clientId}: ${err.message}`);
				msg.retry({ delaySeconds: 10 });
			}
		}
	},
};
