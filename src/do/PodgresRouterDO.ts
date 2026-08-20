import { DurableObject } from 'cloudflare:workers';
import { getSandbox } from '@cloudflare/sandbox';
import type { Env } from '../types';
import { getSandboxNamespace, getSandboxStub } from '../helpers';
import { createDb, replicas, eq, and } from '../../db';
import {
	StartupParser,
	detectMode,
	applyModeOverride,
	encodePgError,
	QueryInspector,
} from './pgProtocol';
import type { DetectedMode, RouterMode } from './pgProtocol';
import { replicateDdl, DDL_PATTERN } from '../replication';
import { triggerReplicaRebuild } from '../rebuild';

const WS_BRIDGE_PORT = 5434;

/**
 * Thrown when an `ro` connection cannot reach a replica leg — the router must
 * reject with PG `57000` (never silently route a read-only intent to primary).
 */
class ReplicaUnavailableError extends Error {}

interface ReplicaCandidate {
	replicaId: string;
	tier: string;
}

/**
 * Query Router Durable Object (WS_ROUTING_SPEC.md §12).
 *
 * Terminates the client WebSocket, authenticates against the primary DO's
 * `/prepare-ws` endpoint (validates the API key + ensures the WS bridge is up),
 * parses the PG startup message to detect the connection mode, then raw-relays
 * to a single backend leg:
 *
 *   - `wo` / `rw`: primary leg (byte-identical to the direct tunnel)
 *   - `ro`: replica leg, chosen via the primary's `/replica-cache` (D1 fallback);
 *     rejects with PG `57000` when no eligible replica exists
 *
 * Because the mode lives in the startup message (sent only after the 101
 * handshake), the client socket is accepted first and the leg is opened lazily
 * once the mode is known. Establishment failures surface as a broken 101 and the
 * Worker falls back to the direct tunnel.
 */
export class PodgresRouterDO extends DurableObject<Env> {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const match = url.pathname.match(/^\/v1\/databases\/([^/]+)\/ws$/);
		if (!match) return Response.json({ error: 'Not found' }, { status: 404 });

		const clientId = match[1];
		const override = url.searchParams.get('mode');
		const modeOverride: RouterMode | null =
			override === 'ro' || override === 'wo' || override === 'rw' ? override : null;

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

			// 2. Accept the client socket first — the leg target depends on the
			//    startup message, which arrives only after the 101 handshake.
			const webSocketPair = new WebSocketPair();
			const [client, server] = Object.values(webSocketPair);
			server.accept();

			const startupParser = new StartupParser();
			const inspector = new QueryInspector();
			let detected: DetectedMode | null = null;
			let leg: WebSocket | null = null;
			let legPromise: Promise<WebSocket> | null = null;
			let draining: Promise<void> | null = null;
			let connected = false;
			const pending: Uint8Array[] = [];

			/**
			 * Fire-and-forget DDL replication: inspects client→primary traffic
			 * (simple `Q` and extended-protocol `Parse` messages) and, on a DDL
			 * statement, forwards the SQL to the replicas via the same queue path
			 * REST uses. Never blocks or alters the byte relay. `ro` legs are
			 * skipped — they already run on a replica and their DDL always fails
			 * (read-only) at the leg, so replicating it would be wrong.
			 */
			const observe = (bytes: Uint8Array) => {
				try {
					for (const q of inspector.feed(bytes)) {
						if (DDL_PATTERN.test(q.sql)) {
							this.ctx.waitUntil(
								replicateDdl(this.env, clientId, q.sql).catch((err: any) =>
									console.error(`[router] DDL replicate failed for ${clientId}: ${err.message}`),
								),
							);
						}
					}
				} catch (err: any) {
					console.error(`[router] query inspector failed for ${clientId}: ${err.message}`);
				}
			};

			const toBytes = async (data: any): Promise<Uint8Array | null> => {
				if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
				if (typeof data === 'string') return new TextEncoder().encode(data);
				if (data instanceof ArrayBuffer) return new Uint8Array(data);
				if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
				return null;
			};

			const close = (code: number, reason: string) => {
				try { leg?.close(code, reason); } catch { /* noop */ }
				try { server.close(code, reason); } catch { /* noop */ }
			};

			const attachLegRelay = (target: WebSocket) => {
				target.addEventListener('message', async (event) => {
					const bytes = await toBytes(event.data);
					if (!bytes || bytes.length === 0) return;
					console.log(`[router] leg msg ${clientId}: ${bytes.length}B`);
					try {
						server.send(bytes);
					} catch (err: any) {
						console.error(`[router] client send failed for ${clientId}: ${err.message}`);
						close(1011, 'send failed');
					}
				});

				target.addEventListener('close', (ev) => {
					console.log(`[router] leg closed for ${clientId}: ${ev.code} ${ev.reason || ''}`);
					close(ev.code, ev.reason || 'leg closed');
				});
			};

			/**
			 * Opens the backend leg for a detected mode. `ro` targets a replica
			 * selected from the primary's replica cache; everything else targets
			 * the primary (raw relay, same as the direct tunnel).
			 */
			const openLeg = async (mode: RouterMode): Promise<WebSocket> => {
				if (mode === 'ro') {
					const rep = await this.pickReplica(clientId, stub, tier);
					if (!rep) throw new ReplicaUnavailableError('no eligible replica');
					const repNs = getSandboxNamespace(this.env, rep.tier) as any;
					const repStub = repNs.get(repNs.idFromName(rep.replicaId));
					const repPrep = await repStub.fetch('http://do/prepare-ws', {
						headers: auth ? { Authorization: auth } : {},
					});
					if (!repPrep.ok) throw new ReplicaUnavailableError('replica not ready');
					const repSandbox = getSandbox(repNs, rep.replicaId);
					const repLegResp = await repSandbox.wsConnect(request, WS_BRIDGE_PORT);
					if (repLegResp.status !== 101 || !repLegResp.webSocket) {
						throw new ReplicaUnavailableError(`replica wsConnect status=${repLegResp.status}`);
					}
					const repLeg = repLegResp.webSocket;
					repLeg.accept();
					console.log(`[router] ${clientId} ro leg -> replica ${rep.replicaId} (${rep.tier})`);
					return repLeg;
				}

				const ns = getSandboxNamespace(this.env, tier) as any;
				const sandbox = getSandbox(ns, clientId);
				const legResp = await sandbox.wsConnect(request, WS_BRIDGE_PORT);
				if (legResp.status !== 101 || !legResp.webSocket) {
					throw new Error(`primary leg establish failed status=${legResp.status}`);
				}
				const primaryLeg = legResp.webSocket;
				primaryLeg.accept();
				console.log(`[router] ${clientId} ${mode} leg -> primary`);
				return primaryLeg;
			};

			const drain = async (): Promise<void> => {
				const target = await legPromise!;
				leg = target;
				attachLegRelay(target);
				while (pending.length > 0) {
					target.send(pending.shift()!);
				}
				connected = true;
			};

			server.addEventListener('message', async (event) => {
				const bytes = await toBytes(event.data);
				const hex = bytes ? [...bytes.slice(0, 24)].map((b) => b.toString(16).padStart(2, '0')).join('') : 'n/a';
				console.log(`[router] client msg ${clientId}: len=${bytes?.length ?? 'n/a'} bytes=${hex}`);
				if (!bytes || bytes.length === 0) return;

				if (!detected) {
					const before = startupParser.consumed;
					const params = startupParser.feed(bytes);
					if (params) {
						detected = applyModeOverride(detectMode(params), modeOverride);
						console.log(`[router] ${clientId} mode=${detected.mode} min_lsn=${detected.minLsn || 'none'} user=${params.user || '?'} db=${params.database || '?'}`);
					}
					const consumedHere = startupParser.consumed - before;
					// A single WS frame can carry the startup tail + first queries.
					if (detected && detected.mode !== 'ro' && consumedHere < bytes.length) {
						observe(bytes.subarray(consumedHere));
					}
				} else if (detected.mode !== 'ro') {
					observe(bytes);
				}

				if (connected && leg) {
					try {
						leg.send(bytes);
					} catch (err: any) {
						console.error(`[router] leg send failed for ${clientId}: ${err.message}`);
						close(1011, 'send failed');
					}
					return;
				}

				pending.push(bytes);

				if (!legPromise && detected) {
					legPromise = openLeg(detected.mode);
				}

				if (legPromise && !draining) {
					draining = drain().catch((err: any) => {
						console.error(`[router] leg establish failed for ${clientId}: ${err.message}`);
						if (err instanceof ReplicaUnavailableError) {
							// ro with no eligible replica: PG-level 57000, never primary.
							try { server.send(encodePgError('57000', 'read-only connection requested but no replica is available')); } catch { /* noop */ }
							setTimeout(() => close(1011, 'no replica'), 50);
						} else {
							close(1011, 'leg establish failed');
						}
					}).finally(() => {
						draining = null;
					});
				}
			});

			server.addEventListener('close', (ev) => {
				console.log(`[router] client closed for ${clientId}: ${ev.code} ${ev.reason || ''}`);
				close(ev.code, ev.reason || 'client closed');
			});

			console.log(`[router] websocket accepted for ${clientId}`);
			return new Response(null, { status: 101, webSocket: client });
		} catch (err: any) {
			console.error(`[router] establish error for ${clientId}: ${err.message}`);
			return Response.json({ error: err.message }, { status: 502 });
		}
	}

	/**
	 * Picks an eligible replica leg for an `ro` connection. Phase 1: first entry
	 * from the primary DO's replica cache (hot path, hydrated from DO storage);
	 * falls back to an authoritative D1 query for `status = 'active'` replicas.
	 * Region affinity + round-robin + lag are Phase 2.
	 */
	private async pickReplica(clientId: string, primaryStub: any, _primaryTier: string): Promise<ReplicaCandidate | null> {
		let candidates: ReplicaCandidate[] = [];

		try {
			const resp = await primaryStub.fetch('http://do/replica-cache');
			if (resp.ok) {
				const list = await resp.json() as any[];
				if (Array.isArray(list)) {
					for (const entry of list) {
						if (entry?.replicaId && entry?.tier) {
							candidates.push({ replicaId: entry.replicaId, tier: entry.tier });
						}
					}
				}
			}
		} catch (err: any) {
			console.error(`[router] replica-cache fetch failed for ${clientId}: ${err.message}`);
		}

		try {
			const db = createDb(this.env.DB);
			const rows = await db.select({
				replicaId: replicas.replicaId,
				tier: replicas.tier,
				status: replicas.status,
			}).from(replicas).where(eq(replicas.clientId, clientId));

			if (candidates.length > 0) {
				// Status-verify cached candidates — the replica cache is topology-only and
				// can still point at broken replicas; never serve reads from one.
				const statusMap = new Map(rows.map((r) => [r.replicaId, r.status]));
				candidates = candidates.filter((c) => statusMap.get(c.replicaId) === 'active');
			} else {
				for (const row of rows) {
					if (row.status === 'active') candidates.push({ replicaId: row.replicaId, tier: row.tier });
				}
			}

			// Auto-heal: no active replica but broken/rebuilding rows exist → fire
			// rebuilds. triggerReplicaRebuild's claim is atomic (no duplicates), and
			// for a stuck 'rebuilding' row it probes the DO's /status first —
			// rebuildInProgress=true → skip (rebuild genuinely in flight), false →
			// re-claim + re-fire (a dead claim can no longer strand the row). The
			// caller rejects this leg with 57000; the next ro attempt lands on the
			// rebuilt one.
			if (candidates.length === 0) {
				for (const row of rows) {
					if (row.status === 'broken' || row.status === 'rebuilding') {
						this.ctx.waitUntil(
							triggerReplicaRebuild(this.env, clientId, { replicaId: row.replicaId, tier: row.tier })
								.catch((err: any) => console.error(`[router] auto-rebuild failed for ${row.replicaId}: ${err.message}`)),
						);
					}
				}
			}
		} catch (err: any) {
			console.error(`[router] D1 replica lookup failed for ${clientId}: ${err.message}`);
		}

		return candidates[0] || null;
	}
}
