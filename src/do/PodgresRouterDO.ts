import { DurableObject } from 'cloudflare:workers';
import { getSandbox } from '@cloudflare/sandbox';
import type { Env } from '../types';
import { getSandboxNamespace, getSandboxStub } from '../helpers';
import {
	StartupParser,
	detectMode,
} from './pgProtocol';
import type { DetectedMode, StartupParams } from './pgProtocol';

const WS_BRIDGE_PORT = 5434;

/**
 * Phase 0 — Query Router Durable Object (see WS_ROUTING_SPEC.md §12).
 *
 * Terminates the client WebSocket, authenticates against the primary DO's
 * existing `/prepare-ws` endpoint (validates the API key + ensures the WS
 * bridge is up), parses the PG startup message, then raw-relays to a single
 * backend leg (the primary) — byte-identical behavior to today's direct
 * tunnel, but with the protocol-awareness the router needs for later phases.
 *
 * Phase 1 adds `ro`/`wo` connection-level routing to replica legs; Phase 2
 * adds the `rw` per-query multiplexer. Rollout stays non-disruptive: the
 * Worker falls back to the direct tunnel whenever this DO errors during
 * establishment.
 */
export class PodgresRouterDO extends DurableObject<Env> {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const match = url.pathname.match(/^\/v1\/databases\/([^/]+)\/ws$/);
		if (!match) return Response.json({ error: 'Not found' }, { status: 404 });

		const clientId = match[1];
		const upgradeHeader = request.headers.get('Upgrade');
		if (upgradeHeader !== 'websocket') {
			return new Response('expected websocket', { status: 426 });
		}

		const auth = request.headers.get('Authorization') || '';

		try {
			// 1. Resolve the primary container DO + authenticate (also ensures bridge up).
			const { stub, tier } = await getSandboxStub(this.env, clientId);
			const prepResp = await stub.fetch('http://do/prepare-ws', {
				headers: auth ? { Authorization: auth } : {},
			});
			if (!prepResp.ok) return prepResp as any;

			// 2. Open the backend leg to the primary container (same wsConnect path as today).
			const ns = getSandboxNamespace(this.env, tier) as any;
			const sandbox = getSandbox(ns, clientId);
			const legResp = await sandbox.wsConnect(request, WS_BRIDGE_PORT);
			if (legResp.status !== 101 || !legResp.webSocket) {
				console.error(`[router] leg establish failed for ${clientId}: status=${legResp.status}`);
				return Response.json({ error: 'backend connect failed' }, { status: 502 });
			}
			const leg = legResp.webSocket;
			leg.accept();

			// 3. Accept the client socket and wire the relay.
			const webSocketPair = new WebSocketPair();
			const [client, server] = Object.values(webSocketPair);
			server.accept();

			const startupParser = new StartupParser();
			let detected: DetectedMode | null = null;

			const toBytes = async (data: any): Promise<Uint8Array | null> => {
				if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
				if (typeof data === 'string') return new TextEncoder().encode(data);
				if (data instanceof ArrayBuffer) return new Uint8Array(data);
				if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
				return null;
			};

			server.addEventListener('message', async (event) => {
				const bytes = await toBytes(event.data);
				const hex = bytes ? [...bytes.slice(0, 24)].map((b) => b.toString(16).padStart(2, '0')).join('') : 'n/a';
				console.log(`[router] client msg ${clientId}: len=${bytes?.length ?? 'n/a'} bytes=${hex}`);
				if (!bytes || bytes.length === 0) return;
				try {
					leg.send(bytes);
					if (!detected) {
						const params = startupParser.feed(bytes);
						if (params) {
							detected = detectMode(params);
							console.log(`[router] ${clientId} mode=${detected.mode} min_lsn=${detected.minLsn || 'none'} user=${params.user || '?'} db=${params.database || '?'}`);
						}
					}
				} catch (err: any) {
					console.error(`[router] leg send failed for ${clientId}: ${err.message}`);
					try { server.close(1011, 'send failed'); } catch { /* noop */ }
				}
			});

			leg.addEventListener('message', async (event) => {
				const bytes = await toBytes(event.data);
				if (!bytes || bytes.length === 0) return;
				console.log(`[router] leg msg ${clientId}: ${bytes.length}B`);
				try {
					server.send(bytes);
				} catch (err: any) {
					console.error(`[router] client send failed for ${clientId}: ${err.message}`);
					try { leg.close(1011, 'send failed'); } catch { /* noop */ }
				}
			});

			const close = (code: number, reason: string) => {
				try { leg.close(code, reason); } catch { /* noop */ }
				try { server.close(code, reason); } catch { /* noop */ }
			};

			server.addEventListener('close', (ev) => {
				console.log(`[router] client closed for ${clientId}: ${ev.code} ${ev.reason || ''}`);
				close(ev.code, ev.reason || 'client closed');
			});

			leg.addEventListener('close', (ev) => {
				console.log(`[router] leg closed for ${clientId}: ${ev.code} ${ev.reason || ''}`);
				close(ev.code, ev.reason || 'leg closed');
			});

			console.log(`[router] websocket accepted for ${clientId}`);
			return new Response(null, { status: 101, webSocket: client });
		} catch (err: any) {
			console.error(`[router] establish error for ${clientId}: ${err.message}`);
			return Response.json({ error: err.message }, { status: 502 });
		}
	}
}
