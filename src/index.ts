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
import { getSandboxStub } from './helpers';
import databaseRoutes from './routes/databases';
import adminRoutes from './routes/admin';
import ormProxyRoutes from './routes/orm-proxy';

const app = new Hono<{ Bindings: Env }>();

app.route('/v1', databaseRoutes);
app.route('/v1', adminRoutes);
app.route('/v1', ormProxyRoutes);

app.get('/health', (c) => c.json({ ok: true }));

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

	const auth = request.headers.get('Authorization') || '';
	const token = auth.replace(/^Bearer\s+/i, '').trim();
	if (!token) {
		return new Response('unauthorized', { status: 401 });
	}

	// Validate token against primary DO
	try {
		const { stub } = await getSandboxStub(env, clientId);
		const authResp = await stub.fetch('http://do/auth', {
			method: 'GET',
			headers: { Authorization: `Bearer ${token}` },
		});
		if (!authResp.ok) {
			return new Response('unauthorized', { status: 401 });
		}
	} catch (err: any) {
		console.error(`[wal-ingest] auth check failed for ${clientId}: ${err.message}`);
		return new Response('not found', { status: 404 });
	}

	const upgradeHeader = request.headers.get('Upgrade');
	if (upgradeHeader !== 'websocket') {
		return new Response('expected websocket', { status: 426 });
	}

	const webSocketPair = new WebSocketPair();
	const [client, server] = Object.values(webSocketPair);

	server.accept();
	server.addEventListener('message', async (event) => {
		try {
			const data = typeof event.data === 'string' ? event.data : '';
			const parsed = JSON.parse(data) as {
				clientId?: string;
				replicaId?: string;
				type?: string;
				payload?: any;
				timestamp?: number;
			};

			await env.WAL_EVENTS_QUEUE.send({
				clientId: parsed.clientId || clientId,
				replicaId: parsed.replicaId || null,
				type: parsed.type || 'transaction',
				payload: parsed.payload,
				timestamp: parsed.timestamp || Date.now(),
			});

			const commitLsn = parsed.payload?.commitLsn || '';
			server.send(JSON.stringify({ commitLsn, ok: true }));
		} catch (err: any) {
			console.error(`[wal-ingest] message error for ${clientId}: ${err.message}`);
			server.send(JSON.stringify({ ok: false, error: err.message }));
		}
	});

	server.addEventListener('close', () => {
		console.log(`[wal-ingest] connection closed for ${clientId}`);
	});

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
		return app.fetch(request, env);
	},
	async queue(batch: MessageBatch, env: Env) {
		for (const msg of batch.messages) {
			const body = msg.body as any;
			// WAL events from wal-agent
			if (body && body.type === 'transaction' && body.payload) {
				try {
					console.log(`[wal-queue] tx clientId=${body.clientId} events=${body.payload.events?.length || 0} lsn=${body.payload.commitLsn}`);
					// Phase C: route events to replica DOs here
					msg.ack();
				} catch (err: any) {
					console.error(`[wal-queue] failed for ${body.clientId}: ${err.message}`);
					msg.retry({ delaySeconds: 5 });
				}
				continue;
			}

			// Legacy pg-stat refresh queue
			const { clientId, db }: { clientId: string; db: string } = body;
			try {
				const { stub } = await getSandboxStub(env, clientId);
				await stub.fetch('http://do/refresh-pg-stat', {
					method: 'POST',
					body: JSON.stringify({ db }),
				});
				msg.ack();
			} catch (err: any) {
				console.error(`[queue] refresh-pg-stat failed for ${clientId}: ${err.message}`);
				msg.retry({ delaySeconds: 10 });
			}
		}
	},
};
