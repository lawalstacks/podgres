import { Hono } from 'hono';
import type { Env } from './types';
import type { MessageBatch } from '@cloudflare/workers-types';
import { PodgresDO } from './do/PodgresDO';
import {
	PodgresSandboxBase,
	PodgresSandboxFree,
	PodgresSandboxStarter,
	PodgresSandboxPro,
	PodgresSandboxBusiness,
	PodgresSandboxEnterprise,
} from './do/PodgresSandbox';
import { getSandboxStub, getSandboxNamespace } from './helpers';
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
 * Compares two PostgreSQL LSN strings (e.g. "0/3000060").
 * Returns negative if a < b, 0 if equal, positive if a > b.
 */
function compareLsn(a: string, b: string): number {
	const [aHi, aLo] = a.split('/').map(Number);
	const [bHi, bLo] = b.split('/').map(Number);
	if (aHi !== bHi) return aHi - bHi;
	return aLo - bLo;
}

export {
	PodgresDO,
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
 * forwards them to WAL_EVENTS_QUEUE. Each successful Queue send is
 * acknowledged with {"commitLsn":"..."}. The publisher uses the ACK
 * to advance the replication slot's restart_lsn.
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

	// Accept WebSocket and return 101 immediately — auth check runs async after.
	const webSocketPair = new WebSocketPair();
	const [client, server] = Object.values(webSocketPair);
	server.accept();
	console.log(`[wal-ingest] websocket accepted for ${clientId}`);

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

			console.log(`[wal-ingest] sending to queue: type=${parsed.type} commitLsn=${parsed.payload?.commitLsn} events=${parsed.payload?.events?.length || 0}`);
			await env.WAL_EVENTS_QUEUE.send({
				clientId: parsed.clientId || clientId,
				replicaId: parsed.replicaId || null,
				type: parsed.type || 'transaction',
				payload: parsed.payload,
				timestamp: parsed.timestamp || Date.now(),
			});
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

	// Return 101 immediately so wal-agent's WebSocket handshake completes.
	// Auth check runs async — if it fails, close the socket after the fact.
	// Also check that the token matches the API key for this database (the
	// Bearer token the wal-agent sends IS the database API key, so we just
	// need to verify the DO agrees this clientId exists).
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

export default {
	async fetch(request: Request, env: Env) {
		const url = new URL(request.url);
		if (url.pathname.match(/^\/v1\/databases\/[^/]+\/wal$/)) {
			return handleWALIngest(request, env);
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
	async queue(batch: MessageBatch, env: Env) {
		const db = createDb(env.DB);

		for (const msg of batch.messages) {
			const body = msg.body as any;
			// WAL events from wal-agent
			if (body && body.type === 'transaction' && body.payload) {
				const { clientId, payload } = body;
				const { commitLsn, events } = payload;
				try {
					// Find all active replicas for this primary
					const replicaRows = await db.select().from(replicas)
						.where(and(eq(replicas.clientId, clientId), eq(replicas.status, 'active')));

					if (replicaRows.length === 0) {
						console.log(`[wal-queue] tx clientId=${clientId} events=${events?.length || 0} lsn=${commitLsn} replicas=0 (no replicas, ack)`);
						msg.ack();
						continue;
					}

					let retryNeeded = false;
					for (const replica of replicaRows) {
						try {
							// Check replica's current LSN
							const stateRow = await db.select().from(replicaState)
								.where(eq(replicaState.replicaId, replica.replicaId))
								.limit(1);

							const appliedLsn = stateRow[0]?.appliedLsn || '0/0';

							// Skip if replica already applied a later LSN (strict > allows same-LSN chunk reprocessing)
							if (compareLsn(appliedLsn, commitLsn) > 0) {
								continue;
							}

							// Route to replica DO — auto-create is handled inside handleWalReplay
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

			// DDL events from primary — forward to replicas
			if (body && body.type === 'ddl' && body.payload) {
				const { clientId } = body;
				const { sql } = body.payload;
				try {
					const replicaRows = await db.select().from(replicas)
						.where(and(eq(replicas.clientId, clientId), eq(replicas.status, 'active')));

					if (replicaRows.length === 0) {
						console.log(`[wal-queue] ddl clientId=${clientId} replicas=0 (no replicas, ack)`);
						msg.ack();
						continue;
					}

					let retryNeeded = false;
					for (const replica of replicaRows) {
						try {
							const ns = getSandboxNamespace(env, replica.tier);
							const stub = ns.get(ns.idFromName(replica.replicaId)) as any;
							const res = await stub.fetch('http://do/wal-ddl', {
								method: 'POST',
								headers: { 'Content-Type': 'application/json' },
								body: JSON.stringify({ sql }),
							});
							if (res.ok) {
								console.log(`[wal-queue] ddl applied replica=${replica.replicaId} sql=${sql.substring(0, 100)}`);
							} else {
								const errText = await res.text();
								console.error(`[wal-queue] ddl failed replica=${replica.replicaId}: ${res.status} ${errText}`);
								retryNeeded = true;
							}
						} catch (replicaErr: any) {
							console.error(`[wal-queue] ddl replica ${replica.replicaId} error: ${replicaErr.message}`);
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

			// Legacy pg-stat refresh queue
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
