import { Sandbox } from '@cloudflare/sandbox';
import type { DurableObjectState } from '@cloudflare/workers-types';
import type { Env, Region, Tier } from '../types';
import { TIERS } from '../types';
import { classifyQuery, writeQueryMetric } from '../metrics';
import { recordUsageDirect, getUsageSummary, getUptimeSummary, recordComputeSession, canRunQuery, recordStorageUsage } from '../billing';
import { createDb, eq, and, databases, replicas, replicaState } from '../../db';
import { getSandboxNamespace } from '../helpers';
import { sendDdlToReplicas } from '../replication';

const WS_BRIDGE_PORT = 5434;

const PGDATA = '/var/lib/postgresql/data';
const PG_PORT = 5433;

/** Compare two LSN strings (e.g. "0/1234567"). Returns -1, 0, or 1. */
function compareLsn(a: string, b: string): number {
	const [aT, aO] = a.split('/').map(Number);
	const [bT, bO] = b.split('/').map(Number);
	if (aT !== bT) return aT < bT ? -1 : 1;
	if (aO !== bO) return aO < bO ? -1 : 1;
	return 0;
}

interface ApiKeyEntry {
	keyId: string;
	keyHash: string;
	name: string;
	createdAt: number;
}

interface TunedConfig {
	shared_buffers: string;
	effective_cache_size: string;
	work_mem: string;
	maintenance_work_mem: string;
	wal_buffers: string;
	max_connections: number;
	max_worker_processes: number;
	max_parallel_workers: number;
	max_parallel_workers_per_gather: number;
	random_page_cost: string;
	effective_io_concurrency: number;
	wal_compression: string;
	checkpoint_completion_target: string;
	min_wal_size: string;
	max_wal_size: string;
}

async function sha256Hex(input: string): Promise<string> {
	const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
	return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function calcConfig(cpuCount: number, totalMemMB: number, tier: string): TunedConfig {
	const tierInfo = TIERS[tier as Tier] || TIERS.free;
	const memForPostgres = totalMemMB * 0.8;
	const shared_buffers = Math.round(memForPostgres * 0.25);
	const effective_cache_size = Math.round(memForPostgres * 0.6);
	const maxConnections = tierInfo.maxConnections;
	const work_mem_bytes = Math.max(64, Math.round((memForPostgres - shared_buffers) / (maxConnections * 16)));
	const maintenance_work_mem = Math.min(Math.round(memForPostgres * 0.05), 1024);
	const wal_buffers = Math.min(Math.max(16, Math.round(shared_buffers / 32)), 64);
	const cpuCountInt = Math.max(1, Math.round(cpuCount));

	return {
		shared_buffers: `${shared_buffers}MB`,
		effective_cache_size: `${effective_cache_size}MB`,
		work_mem: `${work_mem_bytes}MB`,
		maintenance_work_mem: `${maintenance_work_mem}MB`,
		wal_buffers: `${wal_buffers}MB`,
		max_connections: maxConnections,
		max_worker_processes: cpuCountInt * 2,
		max_parallel_workers: cpuCountInt,
		max_parallel_workers_per_gather: Math.max(1, Math.round(cpuCountInt / 2)),
		random_page_cost: '1.1',
		effective_io_concurrency: 200,
		wal_compression: 'zstd',
		checkpoint_completion_target: '0.9',
		min_wal_size: '1GB',
		max_wal_size: '4GB',
	};
}

async function detectResources(execFn: (cmd: string) => Promise<{ stdout: string }>): Promise<{ totalMemMB: number; cpuCount: number }> {
	let totalMemMB = 4096;
	let cpuCount = 1;

	const mem = await execFn('cat /sys/fs/cgroup/memory.max 2>/dev/null || echo 0').catch(() => ({ stdout: '0' }));
	if (mem && mem.stdout) {
		const val = parseInt(mem.stdout.trim());
		if (val > 0) totalMemMB = val / (1024 * 1024);
	}

	const cpu = await execFn('cat /sys/fs/cgroup/cpu.max 2>/dev/null || echo "0 0"').catch(() => ({ stdout: '0 0' }));
	if (cpu && cpu.stdout) {
		const parts = cpu.stdout.trim().split(' ');
		const quota = parseInt(parts[0]);
		const period = parseInt(parts[1]);
		if (quota > 0 && period > 0) cpuCount = quota / period;
	}

	return { totalMemMB, cpuCount };
}

/**
 * Generates PostgreSQL configuration optimized for serverless container execution.
 *
 * ARCHITECTURE NOTE: This configuration is written on every cold start (container wake)
 * and must account for the ephemeral nature of DO containers. Key design decisions:
 *
 * - WAL_LEVEL=logical: Required for logical replication (read replicas + WAL CDC)
 *   while remaining compatible with pgBackRest archive_command and PITR.
 * - ARCHIVE_MODE=ON: WAL segments are continuously archived to R2 for disaster recovery.
 * - ARCHIVE_TIMEOUT=30: Forces WAL rotation every 30s even if idle, ensuring RPO ≤ 30s.
 * - WAL_KEEP_SIZE=256: Limits local WAL retention to 256MB. Combined with archive_command,
 *   PG recycles WAL beyond this threshold automatically. This prevents disk exhaustion
 *   on constrained free-tier containers (4GB disk).
 * - MAX_REPLICATION_SLOTS/MAX_WAL_SENDERS: Sized for read replicas (1) + WAL CDC (1) + headroom (2).
 * - MAX_SLOT_WAL_KEEP_SIZE=10GB: Caps how much WAL a lagging replica can retain on the primary,
 *   protecting primary disk. When exceeded, the slot becomes invalid and the replica rebuilds.
 * - RECOVERY_TARGET_ACTION=promote: Auto-promotes PG to read-write after WAL replay completes
 *   on cold start. Without this, PG stays in read-only recovery mode indefinitely.
 *
 * PERFORMANCE TUNING:
 * - shared_buffers: 25% of allocated RAM (tier-dependent)
 * - effective_cache_size: 60% of allocated RAM (OS page cache hint)
 * - work_mem: Floor at 64MB to avoid query spills on complex sorts
 * - max_connections: Tier-limited (10 free, 100 enterprise) — PgBouncer pools connections
 *
 * @param clientId - Unique database identifier for pgBackRest stanza isolation
 * @param cfg - Auto-tuned configuration from pgTune formulas
 * @param options - Optional flags for replica mode
 * @returns Complete postgresql.conf content as newline-joined string
 */
function generatePostgresConf(clientId: string, cfg: TunedConfig, options: { readOnly?: boolean } = {}): string {
	return [
		`data_directory = '${PGDATA}'`,
		`port = ${PG_PORT}`,
		'wal_level = logical',
		`archive_mode = ${options.readOnly ? 'off' : 'on'}`,
		...(options.readOnly ? [] : ["archive_command = 'pgbackrest --stanza=podgres archive-push %p'"]),
		'archive_timeout = 30',
		"restore_command = 'pgbackrest --stanza=podgres archive-get %f %p'",
		'max_wal_senders = 10',
		'max_replication_slots = 4',
		'max_slot_wal_keep_size = 10GB',
		'wal_keep_size = 256',
		...(options.readOnly ? ['default_transaction_read_only = on'] : []),
		`shared_buffers = ${cfg.shared_buffers}`,
		`effective_cache_size = ${cfg.effective_cache_size}`,
		`work_mem = ${cfg.work_mem}`,
		`maintenance_work_mem = ${cfg.maintenance_work_mem}`,
		`wal_buffers = ${cfg.wal_buffers}`,
		`max_connections = ${cfg.max_connections}`,
		`max_worker_processes = ${cfg.max_worker_processes}`,
		`max_parallel_workers = ${cfg.max_parallel_workers}`,
		`max_parallel_workers_per_gather = ${cfg.max_parallel_workers_per_gather}`,
		`random_page_cost = ${cfg.random_page_cost}`,
		`effective_io_concurrency = ${cfg.effective_io_concurrency}`,
		`wal_compression = ${cfg.wal_compression}`,
		`checkpoint_completion_target = ${cfg.checkpoint_completion_target}`,
		`min_wal_size = ${cfg.min_wal_size}`,
		`max_wal_size = ${cfg.max_wal_size}`,
		"listen_addresses = '0.0.0.0'",
		"dynamic_shared_memory_type = 'mmap'",
		"unix_socket_directories = '/tmp'",
		'shared_preload_libraries = \'pg_stat_statements,pg_cron,pgaudit,pg_hint_plan\'',
		'compute_query_id = auto',
		"cron.database_name = 'podgres'",
		'pg_stat_statements.max = 10000',
		'pg_stat_statements.track = top',
		'pg_stat_statements.track_planning = on',
		"recovery_target_action = promote",
	].join('\n');
}

export class PodgresSandboxBase extends Sandbox {
	protected doState: DurableObjectState;
	protected tier: string = 'free';
	protected tuneConfig!: TunedConfig;
	sleepAfter = '30m';

	/**
	 * In-memory replica topology cache — eliminates D1 queries from the WAL replication
	 * hot path (both DML and DDL). Updated via RPC on provision/deprovision.
	 * Keyed by replicaId, each entry stores queue routing info.
	 */
	private replicaCache: Map<string, { queueId: string | null; queueName: string | null; tier: string }> = new Map();

	/**
	 * Fix A (WAL_AGENT_RELIABILITY_SPEC): single-instance guard for the wal-agent.
	 * The fetch hook and provisioning both call startWALAgent concurrently; the old
	 * read-then-act proc-id check could race and spawn TWO wal-agent processes fighting
	 * over one replication slot (permanent 55006 loop, observed live 2026-08-01).
	 * This in-flight promise dedups concurrent starts on the same DO instance, and the
	 * `wal_agent_starting` storage marker (with staleness timeout) dedups across
	 * DO instances/restarts during the spawn window.
	 */
	private walAgentStartInFlight: Promise<void> | null = null;
	private static readonly WAL_AGENT_STARTING_STALE_MS = 120_000;

	/**
	 * Rebuild state machine (WAL_AGENT_RELIABILITY_SPEC Fix E hardening).
	 *
	 * The rebuild lifecycle is event-driven and owned by the replica DO itself,
	 * never by the orchestrating request (which can be killed mid-flight and would
	 * otherwise strand the D1 row in 'rebuilding' forever):
	 *
	 *   - `rebuild_state` DO-storage marker (survives eviction):
	 *       'rebuilding' → set when /rebuild starts; a resurrected instance seeing
	 *                       this marker knows the previous rebuild never finished.
	 *       'ok'         → set after the rebuild completed AND the terminal D1
	 *                       status write was attempted; a resurrected instance with
	 *                       this marker + D1 row 'rebuilding' knows the terminal
	 *                       write was lost and re-applies it.
	 *   - Terminal D1 writes (status → 'active' | 'broken') happen inside
	 *     handleRebuild — the only code that knows the real outcome.
	 *   - Boot reconciliation (reconcileRebuildState) repairs rows the previous
	 *     instance could not: mid-rebuild death → 'broken' (retryable), completed
	 *     rebuild with lost write → 'active'.
	 */
	private static readonly REBUILD_STATE_KEY = 'rebuild_state';
	private rebuildStateReconciled = false;

	constructor(state: DurableObjectState, env: Env) {
		super(state as any, env);
		this.doState = state;
		this.hydrateReplicaCache();
	}

	private async hydrateReplicaCache(): Promise<void> {
		try {
			const stored = await this.doState.storage.get<Array<[string, { queueId: string | null; queueName: string | null; tier: string }]>>('replica_cache');
			if (stored && stored.length > 0) {
				this.replicaCache = new Map(stored);
				console.log(`[replica-cache] hydrated ${stored.length} entries from DO storage`);
			}
		} catch (err: any) {
			console.error(`[replica-cache] hydration failed: ${err.message}`);
		}
	}

	private async persistReplicaCache(): Promise<void> {
		try {
			await this.doState.storage.put('replica_cache', [...this.replicaCache.entries()]);
		} catch (err: any) {
			console.error(`[replica-cache] persist failed: ${err.message}`);
		}
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		try {
			// Repair stale rebuild state left by a previous instance (event-driven —
			// the next interaction with this DO is the heal trigger). Once per DO
			// instance; idempotent. Never blocks the wal-agent/warm-start paths.
			await this.reconcileRebuildState();

			// Lightweight liveness probe — storage-read only, never boots Postgres.
			if (url.pathname === '/ping' && request.method === 'GET') {
				const [state, lastSeenAt] = await Promise.all([
					this.doState.storage.get<string>('runtime_state'),
					this.doState.storage.get<number>('last_seen_at'),
				]);
				return Response.json({ state: state ?? null, last_seen_at: lastSeenAt ?? null });
			}

			// Ensure WAL agent is running on primaries (survives DO cold starts)
			if (!url.pathname.startsWith('/status') && !url.pathname.startsWith('/ping') && !url.pathname.startsWith('/provision') && !url.pathname.startsWith('/stop') && !url.pathname.startsWith('/destroy') && !url.pathname.startsWith('/admin') && !url.pathname.startsWith('/health')) {
				const config = await this.doState.storage.get<any>('provision_config');
				const result = await this.doState.storage.get<any>('provision_result');
				if (config && config.mode !== 'replica' && config.clientId && result?.apiKey && result?.dbPassword) {
					this.doState.waitUntil(
						this.startWALAgent(config.clientId, `https://${(this.env as any).WORKER_URL || 'podgres.lawalqozim.workers.dev'}`, result.apiKey, result.dbPassword).catch(() => { }),
					);
				}
			}

			if (url.pathname === '/provision' && request.method === 'POST') {
				const body = (await request.json()) as {
					clientId: string;
					region: Region;
					mode?: 'primary' | 'replica';
					primaryClientId?: string;
					apiKeys?: Record<string, ApiKeyEntry>;
					dbPassword?: string;
					queueId?: string;
					queueName?: string;
				};
				const { clientId, region } = body;
				const provisionConfig = {
					clientId,
					region,
					tier: this.tier,
					mode: body.mode || 'primary',
					primaryClientId: body.primaryClientId,
					apiKeys: body.apiKeys,
					dbPassword: body.dbPassword,
					queueId: body.queueId,
					queueName: body.queueName,
					replicaId: body.mode === 'replica' ? clientId : undefined,
				};
				await this.doState.storage.put('provision_config', provisionConfig);
				this.doState.waitUntil(this.doProvision(clientId, region));
				return Response.json({ status: 'provisioning' });
			}

			if (url.pathname === '/status') {
				const info = await this.doState.storage.get<any>('provision_result');
				const rebuildState = await this.doState.storage.get<string>(PodgresSandboxBase.REBUILD_STATE_KEY);
				let base: any;
				if (info) {
					base = info;
				} else {
					const config = await this.doState.storage.get<any>('provision_config');
					base = config ? { status: 'provisioning', clientId: config.clientId } : { status: 'unknown' };
				}
				// `rebuildInProgress` is the authoritative answer for rebuild re-claims:
				// false means a 'rebuilding' D1 row is stale and can be re-claimed.
				return Response.json({ ...base, rebuildInProgress: rebuildState === 'rebuilding' });
			}

			if (url.pathname === '/backups' && request.method === 'GET') {
				const authErr = await this.validateRequestKey(request);
				if (authErr) return authErr;
				return await this.handleBackupList();
			}

			if (url.pathname === '/backup/download' && request.method === 'GET') {
				const authErr = await this.validateRequestKey(request);
				if (authErr) return authErr;
				return await this.handleBackupDownload(url);
			}

			if (url.pathname === '/backup' && request.method === 'POST') {
				const provisionConfig = await this.doState.storage.get<any>('provision_config');
				const clientId = provisionConfig?.clientId;
				const isReplica = provisionConfig?.mode === 'replica';
				if (!clientId || isReplica) {
					return Response.json({ error: 'Backup only supported on primary databases' }, { status: 400 });
				}
				try {
					await this.ensurePostgres(clientId);
				} catch (err: any) {
					console.error(`[PodgresSandbox] backup ensurePostgres failed: ${err.message}`);
					return Response.json({ error: `PG not ready for backup: ${err.message}` }, { status: 500 });
				}
				const dbUser = provisionConfig?.user || 'podgres';
				const label = `backup-${Date.now()}`;
				const tmpPath = `/tmp/${label}.tar`;
				const r2Key = `backups/${clientId}/${label}.tar`;
				const dump = await this.exec(
					`su - postgres -c "pg_dump -h 127.0.0.1 -p ${PG_PORT} -U ${dbUser} -d ${dbUser} --inserts --no-owner --no-privileges -f '${tmpPath}'"`,
				);
				if (dump.exitCode !== 0) {
					return Response.json({ error: `pg_dump failed: ${dump.stderr || dump.stdout}` }, { status: 500 });
				}
				const sizeResult = await this.exec(`stat -c%s '${tmpPath}'`);
				const sizeBytes = parseInt(sizeResult.stdout.trim(), 10) || 0;
				const sizeMB = Math.round((sizeBytes / (1024 * 1024)) * 10) / 10;
				const fileResult = await this.readFile(tmpPath, { encoding: 'none' });
				const reader = fileResult.content.getReader();
				const chunks: Uint8Array[] = [];
				let totalLen = 0;
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					chunks.push(value);
					totalLen += value.length;
				}
				const buf = new Uint8Array(totalLen);
				let off = 0;
				for (const chunk of chunks) {
					buf.set(chunk, off);
					off += chunk.length;
				}
				const env = this.env as Env;
				await env.BRANCHES.put(r2Key, buf as any, {
					httpMetadata: { contentType: 'text/plain' },
				});
				await this.exec(`rm -f '${tmpPath}'`).catch(() => {});
				return Response.json({ label, sizeMB, r2Key });
			}



			if (url.pathname === '/stop' && request.method === 'POST') {
				const provisionConfig = await this.doState.storage.get<any>('provision_config');
				const clientId = provisionConfig?.clientId;
				const isReplica = provisionConfig?.mode === 'replica';
				if (clientId && !isReplica) {
					await this.setupPgBackRestConfig(clientId);
					const bp = await this.exec(`su postgres -c 'pgbackrest --stanza=podgres --type=full backup'`).catch(() => null);
					if (bp?.exitCode === 0) {
						await this.doState.storage.put('last_backup_at', Date.now());
					}
				}
				await this.doState.storage.put('runtime_state', 'stopped');
				await this.doState.storage.deleteAlarm();
				const r = Response.json({ status: 'stopped' });
				this.doState.waitUntil(this.destroy());
				return r;
			}

			if (url.pathname === '/destroy' && request.method === 'POST') {
				return await this.handleDestroy();
			}

			if (url.pathname === '/query' && request.method === 'POST') {
				const authErr = await this.validateRequestKey(request);
				if (authErr) return authErr;
				return await this.handleQuery(request);
			}

			if (url.pathname === '/schema' && request.method === 'GET') {
				return await this.handleGetSchema();
			}

			if (url.pathname === '/schema/refresh' && request.method === 'POST') {
				const authErr = await this.validateRequestKey(request);
				if (authErr) return authErr;
				return await this.handleRefreshSchema();
			}

			if (url.pathname === '/pitr-restore' && request.method === 'POST') {
				const authErr = await this.validateRequestKey(request);
				if (authErr) return authErr;
				return await this.handlePitrRestore(request);
			}

			if (url.pathname === '/api-keys' && request.method === 'POST') {
				return await this.handleCreateApiKey(request);
			}

			if (url.pathname === '/api-keys' && request.method === 'GET') {
				return await this.handleListApiKeys();
			}

			if (url.pathname.startsWith('/api-keys/') && request.method === 'DELETE') {
				const keyId = url.pathname.replace('/api-keys/', '');
				return await this.handleDeleteApiKey(request, keyId);
			}

			if (url.pathname === '/metrics' && request.method === 'GET') {
				const authErr = await this.validateRequestKey(request);
				if (authErr) return authErr;
				return await this.handleMetrics();
			}

			if (url.pathname === '/usage' && request.method === 'GET') {
				const authErr = await this.validateRequestKey(request);
				if (authErr) return authErr;
				return await this.handleUsage(request);
			}

			if (url.pathname === '/refresh-pg-stat' && request.method === 'POST') {
				const { db } = await request.json() as { db: string };
				const result = await this.doState.storage.get<any>('provision_result');
				if (!result) return Response.json({ error: 'Not provisioned' }, { status: 400 });
				await this.refreshPgStatStatements(result.clientId as string, db);
				return Response.json({ ok: true });
			}

			if (url.pathname === '/prepare-ws') {
				const authErr = await this.validateRequestKey(request);
				if (authErr) return authErr;
				return await this.handlePrepareWS(request);
			}

			if (url.pathname === '/branch' && request.method === 'POST') {
				const authErr = await this.validateRequestKey(request);
				if (authErr) return authErr;
				return await this.handleBranch(request);
			}

			if (url.pathname === '/pitr-branch' && request.method === 'POST') {
				const authErr = await this.validateRequestKey(request);
				if (authErr) return authErr;
				return await this.handlePitrBranch(request);
			}

			if (url.pathname === '/auth' && request.method === 'GET') {
				const authErr = await this.validateRequestKey(request);
				if (authErr) return authErr;
				return Response.json({ ok: true });
			}

			if (url.pathname === '/replica-cache' && request.method === 'GET') {
				return this.handleReplicaCacheGet();
			}
			if (url.pathname === '/replica-cache/add' && request.method === 'POST') {
				return this.handleReplicaCacheAdd(request);
			}
			if (url.pathname === '/replica-cache/remove' && request.method === 'POST') {
				return this.handleReplicaCacheRemove(request);
			}

			if (url.pathname === '/internal/schema' && request.method === 'POST') {
				return await this.handleInternalSchema(request);
			}

			if (url.pathname === '/wal-ddl' && request.method === 'POST') {
				return await this.handleWalDdl(request);
			}

			if (url.pathname === '/admin/wal-debug' && request.method === 'POST') {
				const auth = request.headers.get('Authorization') || '';
				const env = this.env as Env;
				if (!env.ADMIN_TOKEN || auth !== `Bearer ${env.ADMIN_TOKEN}`) {
					return new Response('Unauthorized', { status: 401 });
				}
				const body = (await request.json().catch(() => ({}))) as { cmd?: string };
				try {
					const ls = await this.exec('ls -l /usr/local/bin/wal-agent 2>&1 || echo "MISSING"');
					const logTail = await this.exec('tail -n 100 /tmp/wal-agent.log 2>&1 || echo "NO_LOG"');
					const ps = await this.exec('ps aux 2>&1 || echo "ps failed"');
					const slots = await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -tAc 'SELECT slot_name, plugin, active FROM pg_replication_slots;'" 2>&1`);
					return Response.json({
						walAgentBinary: ls.stdout,
						walAgentLog: logTail.stdout,
						processes: ps.stdout,
						slots: slots.stdout,
					});
				} catch (err: any) {
					return Response.json({ error: err.message }, { status: 500 });
				}
			}

			if (url.pathname === '/admin/kill-wal' && request.method === 'POST') {
				const auth = request.headers.get('Authorization') || '';
				const env = this.env as Env;
				if (!env.ADMIN_TOKEN || auth !== `Bearer ${env.ADMIN_TOKEN}`) {
					return new Response('Unauthorized', { status: 401 });
				}
				const killResult = await this.exec('pkill -x wal-agent 2>&1; echo done');
				await this.doState.storage.delete('wal_agent_proc_id');
				await new Promise(r => setTimeout(r, 2000));
				const check = await this.exec('pgrep -x wal-agent 2>/dev/null && echo STILL_RUNNING || echo ALL_DEAD');
				return Response.json({ kill: killResult.stdout, check: check.stdout });
			}

			if (url.pathname === '/rebuild' && request.method === 'POST') {
				const auth = request.headers.get('Authorization') || '';
				const env = this.env as Env;
				if (!env.ADMIN_TOKEN || auth !== `Bearer ${env.ADMIN_TOKEN}`) {
					return new Response('Unauthorized', { status: 401 });
				}
				return await this.handleRebuild();
			}

			if (url.pathname === '/wal-replay' && request.method === 'POST') {
				return await this.handleWalReplay(request);
			}

			if (url.pathname === '/debug/replicator' && request.method === 'GET') {
				const replicatorProcId = await this.doState.storage.get<string>('replicator_proc_id');
				let replicatorRunning = false;
				let processes: any[] = [];
				try {
					processes = await this.listProcesses();
					replicatorRunning = processes.some((p) => p.id === replicatorProcId);
				} catch { }
				let replicatorLog = '';
				try {
					const logRes = await this.exec('tail -20 /tmp/replicator.log 2>/dev/null || echo "no log"');
					replicatorLog = logRes.stdout || '';
				} catch { }
				return Response.json({
					replicaId: (await this.doState.storage.get<any>('provision_config'))?.replicaId,
					replicatorProcId,
					replicatorRunning,
					processCount: processes.length,
					processIds: processes.map((p) => p.id),
					replicatorLog,
				});
			}

			if (url.pathname === '/health') {
				const info = await this.doState.storage.get<any>('provision_result');
				const provisionConfig = await this.doState.storage.get<any>('provision_config');
				const isReplica = provisionConfig?.mode === 'replica';
				if (!info) return Response.json({ status: 'starting' });

				// Verify PG is actually read-write (not stuck in recovery)
				let pgStatus = 'healthy';
				let reason: string | undefined;
				try {
					const inRecovery = await this.exec(`su - postgres -c "pg_isready -h 127.0.0.1 -p ${PG_PORT} -q && echo ready || echo waiting"`);
					if (inRecovery.stdout.trim() !== 'ready') {
						pgStatus = 'degraded';
						reason = 'pg_not_ready';
					} else {
						const rwCheck = await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -tAc 'SELECT pg_is_in_recovery()' 2>/dev/null"`);
						if (!isReplica && rwCheck.stdout.trim() === 't') {
							pgStatus = 'degraded';
							reason = 'in_recovery';
						}
					}
				} catch { }

				const disk = await this.measureDiskUsage();
				const tierConfig = TIERS[this.tier as Tier] || TIERS.free;
				const diskPercent = tierConfig.diskMB > 0 ? Math.round((disk.usedMB / tierConfig.diskMB) * 100) : 0;

				if (diskPercent >= 95) {
					pgStatus = 'degraded';
					reason = reason || 'disk_critical';
				}

				return Response.json({
					status: pgStatus,
					reason,
					clientId: info.clientId,
					mode: provisionConfig?.mode || 'primary',
					disk: {
						usedMB: disk.usedMB,
						limitMB: tierConfig.diskMB,
						percent: diskPercent,
					},
				});
			}

			return await super.fetch(request);
		} catch (err: any) {
			return Response.json({ error: err.message }, { status: 500 });
		}
	}

	// ─── Queue delivery via push consumer — no polling needed ─────────

	async alarm(): Promise<void> {
		// No-op: push consumer delivers to Worker's queue() handler, which routes to DO via RPC
	}

	private async applyWalEventsFromQueue(commitLsn: string, events: Array<{
		schema: string;
		table: string;
		op: string;
		oldKey?: Array<{ name: string; type: string; value: any }>;
		newRow?: Array<{ name: string; type: string; value: any }>;
	}>): Promise<{ applied: number }> {
		const result = await this.doState.storage.get<any>('provision_result');
		if (!result) return { applied: 0 };

		const provisionConfig = await this.doState.storage.get<any>('provision_config');
		const clientId = result.clientId as string;
		const db = result.user || 'podgres';

		// Check D1 checkpoint — skip if already applied
		const env = this.env as Env;
		const dbInst = createDb(env.DB);
		const replicaId = provisionConfig?.replicaId || clientId;
		const stateRows = await dbInst.select().from(replicaState).where(eq(replicaState.replicaId, replicaId)).limit(1);
		if (stateRows.length > 0) {
			const storedLsn = stateRows[0].appliedLsn || '0/0';
			if (compareLsn(commitLsn, storedLsn) <= 0) {
				return { applied: 0 };
			}
		}

		// Check if replicator sidecar is running
		const replicatorProcId = await this.doState.storage.get<string>('replicator_proc_id');
		let replicatorRunning = false;
		if (replicatorProcId) {
			const processes = await this.listProcesses();
			replicatorRunning = processes.some((p) => p.id === replicatorProcId);
		}

		if (replicatorRunning) {
			try {
				const seq = Date.now();
				const batchFile = `/tmp/wal_queue/${seq}.json`;
				const resultFile = `/tmp/wal_queue/done/${seq}.json.result`;
				await this.writeFile(batchFile, JSON.stringify({ commitLsn, events }));

				for (let i = 0; i < 100; i++) {
					await new Promise((r) => setTimeout(r, 100));
					const check = await this.exec(`test -f ${resultFile} && echo ready || echo waiting`);
					if (check.stdout.trim() === 'ready') {
						const resultData = await this.exec(`cat ${resultFile}`);
						const parsed = JSON.parse(resultData.stdout.trim()) as { applied: number; error?: string };
						await this.exec(`rm -f ${resultFile}`);
						if (parsed.error) return { applied: 0 };
						return { applied: parsed.applied || 0 };
					}
				}
				console.error(`[queue-poll] replicator timeout for batch ${seq}`);
			} catch (err: any) {
				console.error(`[queue-poll] replicator file error: ${err.message}`);
			}
		}

		// Fallback to sql-bridge
		let applied = 0;
		for (const event of events) {
			try {
				const sql = this.buildReplaySQL(event);
				if (!sql) continue;
				await this.writeFile('/tmp/wal_replay.json', JSON.stringify({ sql, params: [] }));
				const res = await this.exec(`/usr/local/bin/sql-bridge -file /tmp/wal_replay.json -db ${db} -timeout 30`);
				if (res.exitCode === 0) applied++;
			} catch { }
		}
		return { applied };
	}

	private async updateLsnCheckpoint(commitLsn: string): Promise<void> {
		try {
			const provisionConfig = await this.doState.storage.get<any>('provision_config');
			const result = await this.doState.storage.get<any>('provision_result');
			const clientId = result?.clientId as string;
			const replicaId = provisionConfig?.replicaId || clientId;
			const env = this.env as Env;
			const dbInst = createDb(env.DB);
			const now = Math.floor(Date.now() / 1000);
			await dbInst.insert(replicaState).values({
				id: `rs_${replicaId}`,
				clientId,
				replicaId,
				appliedLsn: commitLsn,
				receivedLsn: commitLsn,
				primaryClientId: provisionConfig?.primaryClientId || clientId,
				lastHeartbeat: now,
				updatedAt: now,
			}).onConflictDoUpdate({
				target: replicaState.replicaId,
				set: { appliedLsn: commitLsn, receivedLsn: commitLsn, lastHeartbeat: now, updatedAt: now },
			});
		} catch (err: any) {
			console.error(`[queue-poll] checkpoint write error: ${err.message}`);
		}
	}

	private async createQueryUser(password: string): Promise<{ user: string; password: string }> {
		const user = 'podgres';
		const sql = `CREATE USER ${user} WITH SUPERUSER PASSWORD '${password}';\nCREATE DATABASE ${user} OWNER ${user};\nGRANT ALL PRIVILEGES ON DATABASE ${user} TO ${user};\nALTER USER ${user} SET search_path TO public, podgres_stats;\n`;
		await this.writeFile('/tmp/init.sql', sql);
		await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -f /tmp/init.sql"`);
		await this.writeFile('/etc/pgbouncer/userlist.txt', `"${user}" "${password}"`);
		return { user, password };
	}

	private async configurePgHba(): Promise<void> {
		const hba = '/var/lib/postgresql/data/pg_hba.conf';
		const rules = [
			'host replication podgres 127.0.0.1/32 scram-sha-256',
			'host podgres podgres 127.0.0.1/32 scram-sha-256',
		];
		for (const rule of rules) {
			await this.exec(`grep -qxF "${rule}" ${hba} || echo "${rule}" >> ${hba}`);
		}
		console.log('[PodgresSandbox] configured pg_hba.conf for replication + podgres TCP');
	}

	private async createPublication(): Promise<void> {
		try {
			await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -c 'CREATE PUBLICATION podgres_replica_pub FOR ALL TABLES;'"`);
			console.log('[PodgresSandbox] publication podgres_replica_pub ready (pgoutput)');
		} catch (err: any) {
			if (err.message?.includes('already exists')) {
				console.log('[PodgresSandbox] test_decoding + publication already exists');
			} else {
				console.error(`[PodgresSandbox] failed to create publication: ${err.message}`);
			}
		}
	}

	private async startWALAgent(clientId: string, workerUrl: string, apiKey: string, dbPassword: string): Promise<void> {
		// Fix A: dedup concurrent starts (fetch hook + provisioning). If a spawn is
		// already in flight on this instance, share its promise instead of spawning again.
		if (this.walAgentStartInFlight) {
			console.log(`[PodgresSandbox] wal-agent start already in flight, reusing (clientId=${clientId})`);
			return this.walAgentStartInFlight;
		}

		const run = (async () => {
			// Cross-instance dedup: storage marker set for the whole spawn window.
			const marker = await this.doState.storage.get<number>('wal_agent_starting');
			if (marker !== undefined && Date.now() - marker < PodgresSandboxBase.WAL_AGENT_STARTING_STALE_MS) {
				console.log(`[PodgresSandbox] wal-agent start marker active (clientId=${clientId}), skipping`);
				return;
			}
			await this.doState.storage.put('wal_agent_starting', Date.now());

			try {
				// Idempotent: skip if already tracked and running
				const existing = await this.doState.storage.get<string>('wal_agent_proc_id');
				if (existing) {
					const processes = await this.listProcesses();
					if (processes.some((p) => p.id === existing)) return;
					// Process is dead, clear stale tracking
					await this.doState.storage.delete('wal_agent_proc_id');
				}

				await this.exec('mkdir -p /etc/podgres');
				const envFile = `/etc/podgres/wal-agent-${clientId}.env`;
				const envContent = [
					`PODGRES_CLIENT_ID=${clientId}`,
					`PODGRES_WORKER_URL=${workerUrl}`,
					`PODGRES_WORKER_TOKEN=${apiKey}`,
					`PGHOST=127.0.0.1`,
					`PGPORT=${PG_PORT}`,
					`PGUSER=podgres`,
					`PGPASSWORD=${dbPassword}`,
					`PGDATABASE=podgres`,
					`WAL_PUBLICATION=podgres_replica_pub`,
				].join('\n');
				// Sanitize clientId for PG replication slot name (hyphens are invalid identifiers)
				const safeSlotId = clientId.replace(/-/g, '_');
				const envContentWithSlot = envContent + `\nPODGRES_REPLICA_ID=${safeSlotId}`;
				await this.writeFile(envFile, envContentWithSlot);

				const cmd = `/bin/sh -c 'set -a; . ${envFile}; exec /usr/local/bin/wal-agent >> /tmp/wal-agent.log 2>&1'`;
				const proc = await this.startProcess(cmd, { autoCleanup: true });
				await this.doState.storage.put('wal_agent_proc_id', proc.id);
				console.log(`[PodgresSandbox] wal-agent started for ${clientId} (proc=${proc.id})`);
			} finally {
				await this.doState.storage.delete('wal_agent_starting');
			}
		})();

		this.walAgentStartInFlight = run;
		try {
			await run;
		} finally {
			this.walAgentStartInFlight = null;
		}
	}

	private async startReplicator(clientId: string): Promise<void> {
		const existing = await this.doState.storage.get<string>('replicator_proc_id');
		if (existing) {
			const processes = await this.listProcesses();
			if (processes.some((p) => p.id === existing)) return;
			await this.doState.storage.delete('replicator_proc_id');
		}

		const result = await this.doState.storage.get<any>('provision_result');
		const dbPassword = result?.dbPassword || '';
		if (!dbPassword) {
			console.error(`[PodgresSandbox] startReplicator: no dbPassword in provision_result`);
			return;
		}

		await this.exec('mkdir -p /tmp/wal_queue/done');

		const envFile = `/etc/podgres/replicator-${clientId}.env`;
		const envContent = [
			`PGHOST=127.0.0.1`,
			`PGPORT=${PG_PORT}`,
			`PGUSER=podgres`,
			`PGPASSWORD=${dbPassword}`,
			`PGDATABASE=podgres`,
		].join('\n');
		await this.writeFile(envFile, envContent);

		const cmd = `/bin/sh -c 'set -a; . ${envFile}; exec /usr/local/bin/replicator >> /tmp/replicator.log 2>&1'`;
		const proc = await this.startProcess(cmd, { autoCleanup: true });
		await this.doState.storage.put('replicator_proc_id', proc.id);
		console.log(`[PodgresSandbox] replicator started for ${clientId} (proc=${proc.id})`);
	}

	private generateRandomPassword(): string {
		const bytes = new Uint8Array(24);
		crypto.getRandomValues(bytes);
		return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
	}

	private async setupPgBackRestConfig(clientId: string): Promise<void> {
		const env = this.env as Env;

		// Create required directories
		await this.exec('mkdir -p /etc/pgbackrest /var/lib/pgbackrest /var/log/pgbackrest /var/spool/pgbackrest');
		await this.exec('chown -R postgres:postgres /etc/pgbackrest /var/lib/pgbackrest /var/log/pgbackrest /var/spool/pgbackrest');

		// Write pgbackrest.conf
		const config = [
			'[global]',
			'repo1-type=s3',
			'repo1-s3-region=auto',
			`repo1-s3-endpoint=${env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com`,
			'repo1-s3-bucket=podgres-archive',
			`repo1-s3-key=${env.R2_ACCESS_KEY_ID}`,
			`repo1-s3-key-secret=${env.R2_SECRET_ACCESS_KEY}`,
			'repo1-s3-uri-style=path',
			`repo1-path=/clients/${clientId}`,
			'repo1-retention-full=2',
			'repo1-retention-diff=7',
			'compress-type=zst',
			'compress-level=3',
			'process-max=4',
			'start-fast=y',
			'delta=y',
			'repo1-bundle=y',
			'repo1-hardlink=y',
			'io-timeout=120',
			'protocol-timeout=600',
			'archive-push-queue-max=10GB',
			'lock-path=/var/spool/pgbackrest',
			'log-level-console=info',
			'log-level-file=off',
			'',
			'[podgres]',
			`pg1-path=${PGDATA}`,
			`pg1-port=${PG_PORT}`,
			'pg1-socket-path=/tmp',
			'pg1-user=postgres',
			'',
			'[global:archive-push]',
			'compress-level=3',
			'process-max=4',
			'archive-async=y',
			'spool-path=/var/spool/pgbackrest',
			'',
			'[global:archive-get]',
			'process-max=4',
			'archive-async=y',
			'spool-path=/var/spool/pgbackrest',
		].join('\n');

		await this.writeFile('/etc/pgbackrest/pgbackrest.conf', config);
		await this.exec('chown postgres:postgres /etc/pgbackrest/pgbackrest.conf && chmod 600 /etc/pgbackrest/pgbackrest.conf');
	}

	private async doProvision(clientId: string, region: Region): Promise<void> {
		const env = this.env as Env;

		try {
			const provisionConfig = (await this.doState.storage.get<{
				clientId: string;
				region: Region;
				tier: string;
				mode: 'primary' | 'replica';
				primaryClientId?: string;
				apiKeys?: Record<string, ApiKeyEntry>;
				dbPassword?: string;
				queueId?: string;
				queueName?: string;
				replicaId?: string;
			}>('provision_config')) || { clientId, region, tier: this.tier, mode: 'primary' };

			const isReplica = provisionConfig.mode === 'replica';
			const restoreClientId = isReplica ? provisionConfig.primaryClientId : clientId;

			console.log(`[PodgresSandbox] Provisioning client=${clientId} region=${region} tier=${this.tier} mode=${provisionConfig.mode}`);
			await this.doState.storage.put('compute_start_at', Date.now());

			const resources = await detectResources((cmd) => this.exec(cmd));
			const tierInfo = TIERS[this.tier as Tier] || TIERS.free;
			this.tuneConfig = calcConfig(resources.cpuCount, tierInfo.ramMB, this.tier);
			await this.doState.storage.put('tune_config', this.tuneConfig);
			console.log(`[PodgresSandbox] Auto-tuned: ${JSON.stringify({ cpu: resources.cpuCount, memMB: tierInfo.ramMB, ...this.tuneConfig })}`);

			// Store the client ID whose backups should be used for restore.
			// For primary this is its own clientId; for replica it's the primary's clientId.
			await this.doState.storage.put('restore_client_id', restoreClientId || clientId);

			await this.setupPgBackRestConfig(restoreClientId || clientId);

			// Check for existing backups
			let hasBackup = false;
			try {
				const backupInfo = await this.exec(`su postgres -c 'pgbackrest --stanza=podgres info --output=json'`);
				if (backupInfo.exitCode === 0) {
					const info = JSON.parse(backupInfo.stdout);
					hasBackup = info.length > 0 && info[0].backup && info[0].backup.length > 0;
				}
			} catch {
				// Ignore errors checking backup info
			}
			console.log(`[PodgresSandbox] client=${clientId} hasBackup=${hasBackup}`);

			if (isReplica && !hasBackup) {
				throw new Error(`Cannot provision replica: primary ${provisionConfig.primaryClientId} has no backups`);
			}

			if (hasBackup) {
				// pgBackRest restore with timeline-fork fallback (see restoreFromPgBackRest)
				await this.exec(`su - postgres -c "mkdir -p ${PGDATA}"`);
				await this.restoreFromPgBackRest(restoreClientId || clientId);
				await this.writeFile(`${PGDATA}/postgresql.conf`, generatePostgresConf(clientId, this.tuneConfig, { readOnly: false }));
				await this.exec(`chown -R postgres:postgres ${PGDATA}`);
				await this.configurePgHba();
				// recovery.signal is ONLY for replicas (they boot in recovery to replay
				// WAL before promote). A primary must never start in recovery — a stuck
				// hot-standby primary can't be backed up by pgBackRest ([056]) and
				// blocks every future replica rebuild.
				if (isReplica) {
					await this.exec(`touch ${PGDATA}/recovery.signal`);
				}
			} else {
				await this.exec(`su - postgres -c "initdb -D ${PGDATA}"`);
				await this.writeFile(`${PGDATA}/postgresql.conf`, generatePostgresConf(clientId, this.tuneConfig, { readOnly: isReplica }));
				await this.exec(`chown postgres:postgres ${PGDATA}/postgresql.conf`);
				await this.configurePgHba();
			}

			const pgStart = await this.exec(`su - postgres -c "pg_ctl -D ${PGDATA} -l /tmp/pg.log -o '-p ${PG_PORT} -k /tmp' start"`);
			if (pgStart.exitCode !== 0) {
				const pgLog = await this.exec('cat /tmp/pg.log');
				throw new Error(`pg_ctl failed: ${pgLog.stdout || pgStart.stderr}`);
			}
			for (let i = 0; i < 30; i++) {
				const ready = await this.exec(`su - postgres -c "pg_isready -h 127.0.0.1 -p ${PG_PORT} -q && echo ready || echo waiting"`);
				if (ready.stdout.trim() === 'ready') break;
				await new Promise((r) => setTimeout(r, 1000));
			}

			let backupError: string | null = null;

			const bytes = new Uint8Array(32);
			crypto.getRandomValues(bytes);
			const base64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
			const initialKey = `pod_v1_${base64}`;
			const dbPassword = (isReplica ? provisionConfig.dbPassword : this.generateRandomPassword()) || this.generateRandomPassword();

			if (!hasBackup) {
				await this.createQueryUser(dbPassword);
				await this.createPublication();
		await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -c 'CREATE SCHEMA IF NOT EXISTS podgres_stats; CREATE EXTENSION IF NOT EXISTS pg_stat_statements SCHEMA podgres_stats;'"`);

				// Create stanza (must be done before first backup)
				const stanzaResult = await this.exec(`su postgres -c 'pgbackrest --stanza=podgres stanza-create'`);
				if (stanzaResult.exitCode !== 0) {
					console.error(`[PodgresSandbox] stanza-create failed: ${stanzaResult.stderr || stanzaResult.stdout}`);
				} else {
					console.log(`[PodgresSandbox] stanza-create ok`);
				}

				const bp = await this.exec(`su postgres -c 'pgbackrest --stanza=podgres --type=full backup'`);
				if (bp.exitCode !== 0) {
					backupError = (bp.stderr || bp.stdout || 'unknown error').trim();
					console.error(`[PodgresSandbox] pgbackrest backup failed: ${backupError}`);
					// Dump PG log for debugging archive_command failures
					const pgLog = await this.exec('tail -30 /tmp/pg.log 2>/dev/null || echo "no pg log"');
					console.error(`[PodgresSandbox] pg.log: ${pgLog.stdout?.trim()}`);
				} else {
					console.log(`[PodgresSandbox] pgbackrest backup ok: ${bp.stdout?.slice(0, 200)}`);
					await this.doState.storage.put('has_backup', true);
					await this.doState.storage.put('last_backup_at', Date.now());
				}
			} else {
				for (let i = 0; i < 60; i++) {
					const ready = await this.exec(`su - postgres -c "pg_isready -h 127.0.0.1 -p ${PG_PORT} -q && echo ready || echo waiting"`);
					if (ready.stdout.trim() === 'ready') break;
					await new Promise((r) => setTimeout(r, 1000));
				}
			}

		await this.exec('id -u pgbouncer &>/dev/null || useradd -r -s /bin/false pgbouncer');
		await this.exec('rm -f /tmp/.s.PGSQL.5432 /tmp/.s.PGSQL.5432.lock /tmp/pgbouncer.pid');
		await this.exec('pkill -f "pgbouncer.*pgbouncer.ini" 2>/dev/null || true');
		await new Promise((r) => setTimeout(r, 200));
		const bd = await this.exec('pgbouncer -d /etc/pgbouncer/pgbouncer.ini 2>/tmp/bouncer.log');
		if (bd.exitCode !== 0) {
			const bLog = await this.exec('cat /tmp/bouncer.log');
			throw new Error(`pgbouncer failed (exit=${bd.exitCode}): ${bLog.stdout || bd.stderr}`);
		}
			for (let i = 0; i < 10; i++) {
				const ready = await this.exec('test -f /tmp/pgbouncer.pid && echo ready || echo waiting');
				if (ready.stdout.trim() === 'ready') break;
				await new Promise((r) => setTimeout(r, 1000));
			}

			// Start WAL agent sidecar on primaries to stream logical changes to the Worker.
			if (!isReplica) {
				const workerUrl = (env as any).WORKER_URL || 'podgres.lawalqozim.workers.dev';
				this.doState.waitUntil(
					this.startWALAgent(clientId, `https://${workerUrl}`, initialKey, dbPassword).catch((e) =>
						console.error(`[PodgresSandbox] wal-agent start failed: ${e.message}`),
					),
				);
			}

			const user = 'podgres';
			let storedKeys: Record<string, ApiKeyEntry>;
			if (isReplica && provisionConfig.apiKeys) {
				// Replica receives primary key hashes so primary-routed reads can authenticate later.
				storedKeys = { ...provisionConfig.apiKeys };
				// Also generate a replica-specific key for direct replica access.
				const initialKeyHash = await sha256Hex(initialKey);
				const initialKeyId = `k_${initialKeyHash.slice(0, 8)}`;
				storedKeys[initialKeyId] = { keyId: initialKeyId, keyHash: initialKeyHash, name: 'replica', createdAt: Date.now() };
			} else {
				const initialKeyHash = await sha256Hex(initialKey);
				const initialKeyId = `k_${initialKeyHash.slice(0, 8)}`;
				storedKeys = {};
				storedKeys[initialKeyId] = { keyId: initialKeyId, keyHash: initialKeyHash, name: 'default', createdAt: Date.now() };
			}
			await this.doState.storage.put('api_keys', storedKeys);

			// Construct connection string
			const workerUrl = (env as any).WORKER_URL || 'podgres.lawalqozim.workers.dev';
			const connectionString = `postgres://${user}:${initialKey}@${workerUrl}/${clientId}`;

			const result: Record<string, any> = {
				clientId,
				region,
				tier: this.tier,
				status: isReplica ? 'active_replica' : 'active',
				mode: provisionConfig.mode,
				...(provisionConfig.primaryClientId ? { primaryClientId: provisionConfig.primaryClientId } : {}),
				apiKey: isReplica ? undefined : initialKey,
				dbPassword,
				user,
				connectionString,
				hostname: workerUrl,
				type: 'http-query',
				note: isReplica ? 'Read-only replica. Use /query for SELECT statements.' : 'Save this API key — it will not be shown again.',
			};
			if (backupError) result.backupWarning = backupError;

			await this.doState.storage.put('provision_result', result);
			console.log(`[PodgresSandbox] Provisioned ${clientId} (tier=${this.tier} mode=${provisionConfig.mode})`);

			// Start replicator sidecar on replicas — must be AFTER provision_result is stored
			// so startReplicator can read dbPassword from storage
			if (isReplica) {
				this.doState.waitUntil(
					this.startReplicator(clientId).catch((e) =>
						console.error(`[PodgresSandbox] replicator start failed: ${e.message}`),
					),
				);
			// Push consumer handles queue delivery — no polling needed
			}

			this.doState.waitUntil(this.ensureWSBridge(clientId).catch((e) =>
				console.error(`[PodgresSandbox] ws bridge start failed: ${e.message}`),
			));

		// For replicas, mark has_backup so cold-start restore path knows a backup exists.
		if (isReplica) {
			await this.doState.storage.put('has_backup', true);
		}
		} catch (err: any) {
			console.error(`[PodgresSandbox] Provisioning failed for ${clientId}:`, err.message);
			await this.doState.storage.put('provision_result', { status: 'failed', error: err.message });
		}
	}

	private async restoreFromBackup(clientId: string): Promise<void> {
		const restoreClientId = (await this.doState.storage.get<string>('restore_client_id')) || clientId;

		// Try pgBackRest first
		try {
			await this.restoreFromPgBackRest(restoreClientId);
			return;
		} catch (e: any) {
			console.log(`[PodgresSandbox] pgBackRest restore failed: ${e.message}`);
		}

		// Fallback to WAL-G (legacy)
		const env = this.env as Env;
		const hasWalgBackup = (await env.ARCHIVE.list({
			prefix: `clients/${restoreClientId}/basebackups_005/`,
			limit: 1
		})).objects.length > 0;

		if (hasWalgBackup) {
			console.log(`[PodgresSandbox] Falling back to WAL-G for legacy backup`);
			// Write WAL-G config
			const walGEnv = [
				`export WALG_S3_PREFIX=s3://podgres-archive/clients/${restoreClientId}`,
				'export WALG_COMPRESSION_METHOD=lz4',
				`export AWS_ACCESS_KEY_ID='${env.R2_ACCESS_KEY_ID}'`,
				`export AWS_SECRET_ACCESS_KEY='${env.R2_SECRET_ACCESS_KEY}'`,
				`export AWS_ENDPOINT=https://${env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com`,
				'export AWS_REGION=auto',
			].join('\n');
			await this.writeFile('/etc/wal-g.env', walGEnv);

			const wrapper = `#!/bin/sh
. /etc/wal-g.env
exec /usr/local/bin/wal-g "$@"
`;
			await this.writeFile('/usr/local/bin/wal-g-wrapper.sh', wrapper);
			await this.exec('chmod +x /usr/local/bin/wal-g-wrapper.sh');

			// Restore using WAL-G
			await this.exec(`su - postgres -c "mkdir -p ${PGDATA}"`);
			await this.exec(`. /etc/wal-g.env && wal-g backup-fetch ${PGDATA} LATEST`);

			// Take pgBackRest backup for future restores
			console.log(`[PodgresSandbox] Taking pgBackRest backup for future restores`);
			await this.setupPgBackRestConfig(clientId);
			await this.exec(`su postgres -c 'pgbackrest --stanza=podgres stanza-create'`).catch(() => { });
			await this.exec(`su postgres -c 'pgbackrest --stanza=podgres --type=full backup'`).catch(() => { });

			return;
		}

		throw new Error('No backup available for restore');
	}

	/**
	 * Restores the latest pgBackRest backup for restoreClientId, falling back to
	 * progressively older backups when the newest one can never be restored.
	 *
	 * pgBackRest error [058] surfaces when the latest backup was taken on a forked
	 * timeline that branched BEFORE the backup's own start LSN — that backup is
	 * permanently unrestorable. Older backups (taken before the fork) restore fine
	 * because WAL replay crosses the fork forward. Only backups in the primary's
	 * repo are usable — replicas never back up their own data.
	 *
	 * @throws when no backups exist or all restore attempts fail.
	 */
	private async restoreFromPgBackRest(restoreClientId: string): Promise<void> {
		await this.setupPgBackRestConfig(restoreClientId);
		const pgbrInfo = await this.exec(`su postgres -c 'pgbackrest --stanza=podgres info --output=json'`);
		if (pgbrInfo.exitCode !== 0) {
			throw new Error(`pgbackrest info failed: ${pgbrInfo.stderr || pgbrInfo.stdout}`);
		}
		const info = JSON.parse(pgbrInfo.stdout);
		const backups = (info[0]?.backup || []).map((b: any) => b.label).filter(Boolean);
		if (backups.length === 0) {
			throw new Error('No pgBackRest backups available for restore');
		}

		const ordered = [...backups].reverse();
		let lastErr = '';
		for (const label of ordered) {
			console.log(`[PodgresSandbox] Restoring from pgBackRest backup ${label} (client=${restoreClientId})`);
			const restoreResult = await this.exec(`su postgres -c "pgbackrest --stanza=podgres --delta --force restore --set=${label}"`);
			if (restoreResult.exitCode === 0) {
				console.log(`[PodgresSandbox] pgBackRest restore ok from ${label} (client=${restoreClientId})`);
				return;
			}
			lastErr = restoreResult.stderr || restoreResult.stdout || `unknown (code ${restoreResult.exitCode})`;
			console.log(`[PodgresSandbox] restore attempt ${label} failed: ${lastErr}`);
			if (!lastErr.includes('058')) {
				break;
			}
		}
		throw new Error(`pgbackrest restore failed (all backups): ${lastErr}`);
	}

	/**
	 * Fix D (WAL_AGENT_RELIABILITY_SPEC): repair sequences that lag their owning table.
	 * pgBackRest restore replays table data but sequence last_value can be behind
	 * max(id) — next INSERT then collides with an existing PK (23505). Iterates every
	 * sequence owned by a table column and setval()s it to COALESCE(max(col), 1).
	 * Uses the writeFile + psql -f pattern (avoids shell-quoting issues).
	 */
	private async repairSequences(): Promise<void> {
		const sql = `DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT n.nspname AS sch, c.relname AS tbl, a.attname AS col, s.relname AS seq
    FROM pg_class s
    JOIN pg_depend d ON d.objid = s.oid AND d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
    JOIN pg_class c ON d.refobjid = c.oid
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.refobjsubid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE s.relkind = 'S' AND a.attnum > 0
  LOOP
    EXECUTE format('SELECT setval(%L, GREATEST(COALESCE((SELECT max(%I) FROM %I.%I), 1), 1), true)',
      r.sch || '.' || r.seq, r.col, r.sch, r.tbl);
  END LOOP;
END $$;`;
		await this.writeFile('/tmp/repair_seq.sql', sql);
		const res = await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -v ON_ERROR_STOP=1 -f /tmp/repair_seq.sql"`);
		if (res.exitCode !== 0) {
			throw new Error(`sequence repair failed: ${res.stderr || res.stdout}`);
		}
		console.log(`[PodgresSandbox] sequences repaired after restore`);
	}

	/**
	 * Ensures PostgreSQL is running and accepting read-write connections.
	 *
	 * COLD START FLOW:
	 * 1. Check pg_isready — if PG is running, proceed immediately (warm path)
	 * 2. If not running: verify has_backup flag in DO storage
	 * 3. restoreFromBackup(): pgBackRest --delta restore from R2
	 * 4. Write postgresql.conf (auto-tuned for tier)
	 * 5. Create recovery.signal (tells PG to start in recovery mode)
	 * 6. pg_ctl start — PG begins WAL replay
	 * 7. Ensure sql-bridge is running for HTTP query routing
	 *
	 * RECOVERY MONITORING:
	 * After restore, PG starts in recovery mode and replays WAL segments.
	 * We poll pg_isready + pg_is_in_recovery() every 500ms for up to 60s.
	 * If recovery doesn't complete within 60s, we force-promote via pg_promote().
	 *
	 * FORCE PROMOTE:
	 * pg_promote(wait := true, wait_seconds := 60) is called when:
	 * - PG is accepting connections (pg_isready = ready)
	 * - But still in recovery mode (pg_is_in_recovery() = true)
	 * - And 60s have elapsed since restore started
	 *
	 * This prevents databases from being stuck read-only after large WAL replays.
	 * The force promote was validated on test-prisma after 94 VMStopped crashes.
	 *
	 * PERFORMANCE:
	 * - Warm path (PG already running): < 1ms
	 * - Cold start (restore + recovery): ~9s HTTP, ~25s WebSocket (includes DO boot)
	 * - Force promote: adds ~60s if triggered (pg_promote waits for clean shutdown)
	 *
	 * @param clientId - Database identifier for pgBackRest restore
	 */
	private async ensurePostgres(clientId: string): Promise<void> {
		const provisionConfig = await this.doState.storage.get<any>('provision_config');
		const isReplica = provisionConfig?.mode === 'replica';

		const pgCheck = await this.exec(`su - postgres -c "pg_isready -h 127.0.0.1 -p ${PG_PORT} -q && echo ready || echo not_ready"`);
		let justRestored = false;

		if (pgCheck.stdout.trim() !== 'ready') {
			console.log(`[PodgresSandbox] Postgres not running, restoring from backup...`);
			justRestored = true;
			await this.doState.storage.put('compute_start_at', Date.now());
			const hasBackup = (await this.doState.storage.get<boolean>('has_backup')) ?? false;
			if (!hasBackup) throw new Error('No backup available for restore');

			const storedTuneConfig = await this.doState.storage.get<TunedConfig>('tune_config');
			const tuneCfg = storedTuneConfig || calcConfig(1, 4096, this.tier);

			await this.restoreFromBackup(clientId);
			await this.writeFile(`${PGDATA}/postgresql.conf`, generatePostgresConf(clientId, tuneCfg, { readOnly: false }));
			await this.exec(`chown -R postgres:postgres ${PGDATA}`);
			// recovery.signal = PITR: replays archived WAL (restore_command =
			// pgbackrest archive-get) up to the last pushed segment. Without it,
			// an unplanned eviction discards every commit after the last backup.
			// FAST-PITR: only create recovery.signal if backup is > 3 min old.
			// Fresh backups have minimal WAL to replay — skip recovery for speed.
			// /stop always runs backup first, so cold starts after explicit stop are fast.
			const lastBackupAt = (await this.doState.storage.get<number>('last_backup_at')) || 0;
			const backupAgeMs = Date.now() - lastBackupAt;
			const FAST_PITR_THRESHOLD_MS = 3 * 60 * 1000; // 3 minutes
			if (backupAgeMs > FAST_PITR_THRESHOLD_MS || lastBackupAt === 0) {
				console.log(`[PodgresSandbox] backup is ${Math.round(backupAgeMs / 1000)}s old — creating recovery.signal for PITR`);
				await this.exec(`touch ${PGDATA}/recovery.signal`);
			} else {
				console.log(`[PodgresSandbox] backup is ${Math.round(backupAgeMs / 1000)}s old — skipping recovery.signal for fast cold start`);
			}

			const pgStart = await this.exec(`su - postgres -c "pg_ctl -D ${PGDATA} -l /tmp/pg.log -o '-p ${PG_PORT} -k /tmp' start"`);
			if (pgStart.exitCode !== 0) {
				const pgLog = await this.exec('cat /tmp/pg.log 2>/dev/null || echo "no pg log"');
				throw new Error(`pg_ctl restore failed: ${pgLog.stdout?.trim() || pgStart.stderr}`);
			}

			await this.ensureWSBridge(clientId).catch((e) =>
				console.error(`[PodgresSandbox] ws bridge restore failed: ${e.message}`),
			);

			console.log(`[PodgresSandbox] Postgres restored from backup (tier=${this.tier} mode=${provisionConfig?.mode || 'primary'})`);
		}

		// Wait for PG to accept connections + recovery to complete
		// Industrial: wait up to 60s, then force promote if still stuck
		if (justRestored) {
			const MAX_RECOVERY_SECONDS = 60;
			const INTERVAL_MS = 500;
			const maxIter = Math.ceil((MAX_RECOVERY_SECONDS * 1000) / INTERVAL_MS);
			let recovered = false;

			for (let i = 0; i < maxIter; i++) {
				const ready = await this.exec(`su - postgres -c "pg_isready -h 127.0.0.1 -p ${PG_PORT} -q && echo ready || echo waiting"`);
				if (ready.stdout.trim() === 'ready') {
					const inRecovery = await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -tAc 'SELECT pg_is_in_recovery()' 2>/dev/null"`);
					if (inRecovery.stdout.trim() === 'f') {
						recovered = true;
						break;
					}
				}
				await new Promise((r) => setTimeout(r, INTERVAL_MS));
			}

			if (!recovered) {
				console.log(`[PodgresSandbox] PG still in recovery after ${MAX_RECOVERY_SECONDS}s — forcing pg_promote()`);
				await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -c 'SELECT pg_promote(wait := true, wait_seconds := 60);'"`);
				// Verify promotion succeeded
				const postPromote = await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -tAc 'SELECT pg_is_in_recovery()' 2>/dev/null"`);
				if (postPromote.stdout.trim() !== 'f') {
					console.error(`[PodgresSandbox] WARNING: pg_promote() did not resolve recovery mode`);
				} else {
					console.log(`[PodgresSandbox] pg_promote() succeeded — PG now read-write`);
				}
			}
		} else {
			// Not restored — just wait for PG to be ready
			for (let i = 0; i < 30; i++) {
				const ready = await this.exec(`su - postgres -c "pg_isready -h 127.0.0.1 -p ${PG_PORT} -q && echo ready || echo waiting"`);
				if (ready.stdout.trim() === 'ready') break;
				await new Promise((r) => setTimeout(r, 1000));
			}

			// Self-heal: a DO that was interrupted mid-cold-start (sandbox teardown,
			// VM stop) can leave PG running as a hot standby (in recovery). pg_isready
			// reports "ready" for a standby, so the restore path never re-runs and a
			// stuck standby can persist forever:
			//   - PRIMARY stuck in recovery → pgBackRest backup aborts ([056]) and
			//     rebuilds can never run.
			//   - REPLICA stuck in recovery → read-only PG: wal-replay INSERTs and the
			//     auto-create-DDL path fail with 25006, the queue stalls, and the
			//     replica silently diverges while still serving stale reads.
			// Detect pg_is_in_recovery() on the warm path and promote back.
			//
			// Replica guard: a JUST-restored replica is legitimately in recovery
			// while it replays WAL (the justRestored branch above owns the promote
			// for that window). Only warm-heal a replica whose cold start began
			// > STALE_RECOVERY_MS ago — i.e. the previous instance's restore+promote
			// died and nobody ever finished it.
			const inRecovery = await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -tAc 'SELECT pg_is_in_recovery()'"`);
			if (inRecovery.stdout.trim() === 't') {
				let shouldPromote = true;
				if (isReplica) {
					const STALE_RECOVERY_MS = 120_000;
					const computeStartAt = (await this.doState.storage.get<number>('compute_start_at')) || 0;
					shouldPromote = Date.now() - computeStartAt > STALE_RECOVERY_MS;
					if (!shouldPromote) {
						console.log('[PodgresSandbox] replica in recovery but cold start < 120s ago — replay in progress, skipping warm promote');
					}
				}
				if (shouldPromote) {
					console.log(`[PodgresSandbox] ${isReplica ? 'replica' : 'primary'} PG detected in recovery on warm path — promoting`);
					await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -c 'SELECT pg_promote(wait := true, wait_seconds := 60);'"`);
					const postPromote = await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -tAc 'SELECT pg_is_in_recovery()'"`);
					if (postPromote.stdout.trim() !== 'f') {
						console.error('[PodgresSandbox] WARNING: warm-path pg_promote() did not resolve recovery mode');
					} else {
						console.log('[PodgresSandbox] warm-path pg_promote() succeeded — PG now read-write');
					}
				}
			}
		}

		await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -c 'CREATE SCHEMA IF NOT EXISTS podgres_stats; CREATE EXTENSION IF NOT EXISTS pg_stat_statements SCHEMA podgres_stats;'"`);

		// Fix D (WAL_AGENT_RELIABILITY_SPEC): after every restore, sequences restored from
		// backup can lag max(id) of their owning table (e.g. users_id_seq.last_value <
		// max(users.id)) → next INSERT gets a duplicate PK (SQLSTATE 23505). Repair all
		// sequence-owned columns to COALESCE(max(col), 1). Best-effort — never blocks boot.
		if (justRestored) {
			try {
				await this.repairSequences();
			} catch (err: any) {
				console.error(`[PodgresSandbox] sequence repair failed: ${err.message}`);
			}
		}

		const result = await this.doState.storage.get<any>('provision_result');
		await this.writeFile('/etc/pgbouncer/userlist.txt', `"${result?.user || 'podgres'}" "${this.getDbPassword(result)}"`);

		await this.exec('id -u pgbouncer &>/dev/null || useradd -r -s /bin/false pgbouncer');
		// Concurrent cold starts (e.g. two wal-replay requests) can race this block:
		// one instance's rm/pkill interleaves with the other's socket bind, producing
		// "FATAL unix socket is in use". Skip the whole start when one is already up.
		const bouncerUp = await this.exec('pgrep -f "pgbouncer.*pgbouncer.ini" >/dev/null && echo up || echo down');
		if (bouncerUp.stdout.trim() === 'up') {
			console.log('[PodgresSandbox] pgbouncer already running, skipping start');
		} else {
			// Retry loop: a sandbox runtime teardown can leave a stale
			// /tmp/.s.PGSQL.5432 socket behind while killing the old pgbouncer
			// without cleanup — the next start then dies with "FATAL unix socket
			// is in use" and pgbouncer stays dead (blocking prepare-ws). Kill,
			// clean, start, VERIFY (pg_isready on 5432), retry up to 3x.
			let started = false;
			for (let attempt = 1; attempt <= 3 && !started; attempt++) {
				await this.exec('pkill -f "pgbouncer.*pgbouncer.ini" 2>/dev/null || true');
				await new Promise((r) => setTimeout(r, 300));
				await this.exec('rm -f /tmp/.s.PGSQL.5432 /tmp/.s.PGSQL.5432.lock /tmp/pgbouncer.pid');
				const bd = await this.exec('pgbouncer -d /etc/pgbouncer/pgbouncer.ini 2>/tmp/bouncer.log');
				const check = await this.exec(`su - postgres -c "pg_isready -h 127.0.0.1 -p 5432 -q && echo up || echo down"`);
				if (check.stdout.trim() === 'up') {
					started = true;
					console.log(`[PodgresSandbox] pgbouncer started (attempt ${attempt})`);
				} else {
					const bLog = await this.exec('cat /tmp/bouncer.log 2>/dev/null');
					console.error(`[PodgresSandbox] pgbouncer cold-start attempt ${attempt}/3 failed (exit=${bd.exitCode}): ${bLog.stdout || 'no log'}`);
				}
			}
			if (!started) {
				console.error('[PodgresSandbox] pgbouncer cold-start failed after 3 attempts');
			}
		}

		// Restart replicator sidecar for replicas after cold start
		if (isReplica) {
			this.doState.waitUntil(
				this.startReplicator(clientId).catch((e) =>
					console.error(`[PodgresSandbox] replicator cold-start failed: ${e.message}`),
				),
			);
			// Push consumer handles queue delivery — no polling needed
		}

		// Runtime is up — record liveness for status derivation (best-effort).
		await this.markRuntimeAlive();
	}

	/** Throttled liveness write — storage puts are cheap but not free. */
	private async markRuntimeAlive(): Promise<void> {
		try {
			const now = Date.now();
			const last = (await this.doState.storage.get<number>('last_seen_at')) ?? 0;
			if (now - last > 60_000) {
				await this.doState.storage.put('last_seen_at', now);
			}
			const state = await this.doState.storage.get<string>('runtime_state');
			if (state !== 'running') {
				await this.doState.storage.put('runtime_state', 'running');
				// Wake transition: reflect truth in D1 so the dashboard badge heals.
				const result = await this.doState.storage.get<any>('provision_result');
				const cid = (result?.clientId as string) ?? (this.doState.id as any)?.name;
				if (cid) {
					(this.env as Env).DB.prepare('UPDATE databases SET status = ? WHERE client_id = ?')
						.bind('active', cid)
						.run().catch(() => {});
				}
			}
		} catch {
			// best-effort
		}
	}

	private async validateRequestKey(request: Request): Promise<Response | null> {
		const storedKeys = await this.doState.storage.get<Record<string, ApiKeyEntry>>('api_keys');
		if (!storedKeys || Object.keys(storedKeys).length === 0) return null;

		const auth = request.headers.get('Authorization') || '';
		const key = auth.replace(/^Bearer\s+/i, '').trim();
		if (!key) return Response.json({ error: 'Authorization header required (Bearer pod_v1_...)' }, { status: 401 });

		const keyHash = await sha256Hex(key);
		const valid = Object.values(storedKeys).some((e) => e.keyHash === keyHash);
		if (!valid) return Response.json({ error: 'Invalid API key' }, { status: 401 });

		return null;
	}

	private async handleCreateApiKey(request: Request): Promise<Response> {
		const existingKeys = await this.doState.storage.get<Record<string, ApiKeyEntry>>('api_keys') || {};
		if (Object.keys(existingKeys).length > 0) {
			const authErr = await this.validateRequestKey(request);
			if (authErr) return authErr;
		}
		const { name } = (await request.json()) as { name?: string };
		const bytes = new Uint8Array(32);
		crypto.getRandomValues(bytes);
		const base64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
		const key = `pod_v1_${base64}`;
		const keyHash = await sha256Hex(key);
		const keyId = `k_${keyHash.slice(0, 8)}`;

		existingKeys[keyId] = { keyId, keyHash, name: name || 'default', createdAt: Date.now() };
		await this.doState.storage.put('api_keys', existingKeys);

		return Response.json({ key, keyId, name: name || 'default', createdAt: Date.now() });
	}

	private async handleListApiKeys(): Promise<Response> {
		const storedKeys = (await this.doState.storage.get<Record<string, ApiKeyEntry>>('api_keys')) || {};
		const list = Object.values(storedKeys).map((e) => ({ keyId: e.keyId, keyHash: e.keyHash, name: e.name, createdAt: e.createdAt }));
		return Response.json(list);
	}

	private async handleDeleteApiKey(request: Request, keyId: string): Promise<Response> {
		const storedKeys = (await this.doState.storage.get<Record<string, ApiKeyEntry>>('api_keys')) || {};
		if (Object.keys(storedKeys).length > 0) {
			const authErr = await this.validateRequestKey(request);
			if (authErr) return authErr;
		}
		if (!storedKeys[keyId]) return Response.json({ error: 'Key not found' }, { status: 404 });
		if (Object.keys(storedKeys).length <= 1) return Response.json({ error: 'Cannot delete last key' }, { status: 400 });
		delete storedKeys[keyId];
		await this.doState.storage.put('api_keys', storedKeys);
		return Response.json({ status: 'deleted', keyId });
	}

	/**
	 * Internal/infrastructure SQL fingerprints. These are DO probes, setup and
	 * maintenance statements — never user workload — so they must not pollute
	 * the customer-facing query statistics.
	 */
	private static readonly INTERNAL_QUERY_PATTERNS: readonly string[] = [
		'podgres_stats.pg_stat_statements',            // the collector itself
		'pg_is_in_recovery',                           // cold-start / rw probes
		'pg_promote',
		'pg_replication_slots',                        // wal-agent slot checks
		'pg_drop_replication_slot',
		'CREATE PUBLICATION',
		'DROP PUBLICATION',
		'ALTER PUBLICATION',
		'CREATE TABLE IF NOT EXISTS podgres_replica_state',
		'declare r record',                            // repairSequences DO blocks
		'setval(',                                     // sequence repair EXECUTE
		'CREATE SCHEMA IF NOT EXISTS podgres_stats',   // extension bootstrap
		'CREATE EXTENSION IF NOT EXISTS pg_stat_statements',
		'information_schema.tables WHERE table_schema', // table-count endpoint
		'pg_database_size(current_database())',
		'sum(numbackends) FROM pg_stat_database',       // usage probes
		'datname, numbackends FROM pg_stat_database',
		"current_setting('max_connections')",
		// pgBackRest / WAL infrastructure
		'pg_switch_wal()',                             // WAL archive switch
		'pg_backup_start',                             // pgBackRest backup lifecycle
		'pg_backup_stop',
		'pg_walfile_name',                             // WAL segment lookup
		'pg_catalog.pg_start_backup',
		'pg_catalog.pg_stop_backup',
		// Drizzle ORM / client library introspection
		'information_schema.columns',
		'information_schema.key_column_usage',
		'information_schema.table_constraints',
		'pg_catalog.pg_description',
		'pg_catalog.pg_proc',
		'pg_catalog.pg_cast',
		'pg_catalog.pg_transform',
		'pg_catalog.pg_namespace',
		'pg_catalog.pg_init_privs',
		'pg_catalog.pg_depend',
		// pg_stat_statements self-referential queries
		'FROM podgres_stats.pg_stat_statements',
		'pg_stat_statements_reset',
	];

	private isInternalQuery(sql: string): boolean {
		const lower = sql.toLowerCase();
		return PodgresSandboxBase.INTERNAL_QUERY_PATTERNS.some((p) => lower.includes(p.toLowerCase()));
	}

	private async refreshPgStatStatements(clientId: string, db: string): Promise<void> {
		try {
			const file = JSON.stringify({ sql: "SELECT queryid, query, calls, round(mean_exec_time::numeric, 2) AS mean_ms, round(total_exec_time::numeric, 2) AS total_ms, rows, round(shared_blks_hit::numeric / nullif(shared_blks_hit + shared_blks_read, 0) * 100, 1) AS cache_hit_pct, round(min_exec_time::numeric, 2) AS min_ms, round(max_exec_time::numeric, 2) AS max_ms FROM podgres_stats.pg_stat_statements ORDER BY mean_exec_time DESC LIMIT 100", params: [] });
			const path = '/tmp/pg_stat_metrics.json';
			await this.writeFile(path, file);
			const res = await this.exec(`/usr/local/bin/sql-bridge -file ${path} -db ${db} -timeout 10`);
			if (res.exitCode !== 0) {
				console.error(`[pg-stat-refresh] ${clientId} db=${db} exitCode=${res.exitCode} stdout=${res.stdout?.slice(0, 300)} stderr=${(res as any).stderr?.slice(0, 300) || 'n/a'}`);
				return;
			}
			const data = JSON.parse(res.stdout.trim());
			const allRows: any[] = data.rows ?? [];
			const lower = (r: any) => String(r.query ?? '').toLowerCase();
			const userRows = allRows.filter((r) =>
				!PodgresSandboxBase.INTERNAL_QUERY_PATTERNS.some((p) => lower(r).includes(p.toLowerCase()))
			);
			userRows.sort((a, b) => (b.total_ms ?? b.mean_ms ?? 0) - (a.total_ms ?? a.mean_ms ?? 0));
			const topRows = userRows.slice(0, 25);
			const env = this.env as Env;

			// ── Append-only history: diff vs cumulative baseline → hourly delta file ──
			try {
				const baseKey = `clients/${clientId}/pg_stat/base.json`;
				const baseObj = await env.ARCHIVE.get(baseKey);
				const base: any = baseObj ? await baseObj.json() : { stats: {}, texts: {} };
				const stats: Record<string, any> = base.stats ?? {};
				const texts: Record<string, string> = base.texts ?? {};

				const deltas: any[] = [];
				for (const r of topRows) {
					const qid = String(r.queryid);
					const prev = stats[qid] ?? { calls: 0, total_ms: 0, rows: 0 };
					const dCalls = Math.max((r.calls ?? 0) - (prev.calls ?? 0), 0);
					const dMs = Math.max(Math.round(((r.total_ms ?? 0) - (prev.total_ms ?? 0)) * 100) / 100, 0);
					const dRows = Math.max((r.rows ?? 0) - (prev.rows ?? 0), 0);
					stats[qid] = { calls: r.calls ?? 0, total_ms: r.total_ms ?? 0, rows: r.rows ?? 0 };
					if (!texts[qid] && r.query) texts[qid] = r.query;
					if (dCalls === 0 && dMs === 0) continue; // idle fingerprint this cycle
					deltas.push({ queryid: qid, query: texts[qid] ?? r.query ?? '', calls: dCalls, total_ms: dMs, rows: dRows });
				}

				const hourKey = new Date().toISOString().slice(0, 13); // "2026-08-23T04"
				const hKeyName = `clients/${clientId}/pg_stat/h/${hourKey}.json`;
				const hObj = await env.ARCHIVE.get(hKeyName);
				let merged = deltas;
				if (hObj) {
					const prior: any[] = await hObj.json();
					const byId = new Map<string, any>(prior.map((d) => [String(d.queryid), { ...d }]));
					for (const d of deltas) {
						const e = byId.get(String(d.queryid));
						if (e) {
							e.calls += d.calls;
							e.total_ms = Math.round((e.total_ms + d.total_ms) * 100) / 100;
							e.rows += d.rows;
							if (!e.query && d.query) e.query = d.query;
						} else {
							byId.set(String(d.queryid), { ...d });
						}
					}
					merged = [...byId.values()];
				}

				await Promise.all([
					env.ARCHIVE.put(hKeyName, JSON.stringify(merged)),
					env.ARCHIVE.put(baseKey, JSON.stringify({ stats, texts, collectedAt: Date.now() })),
				]);
			} catch (histErr: any) {
				console.error(`[pg-stat-history] ${clientId} append failed: ${histErr.message}`);
			}

			// Legacy flat cache — metrics endpoint fallback (cumulative snapshot)
			await env.ARCHIVE.put(`clients/${clientId}/pg_stat_cache.json`, JSON.stringify({ rows: topRows, collectedAt: Date.now() }));
			console.log(`[pg-stat-refresh] ${clientId} db=${db} cached ${topRows.length} user statements (${allRows.length - userRows.length} internal filtered of ${allRows.length})`);
		} catch (e: any) {
			console.error(`[pg-stat-refresh] ${clientId} error: ${e.message}`);
		}
	}

	/**
	 * List backups from BRANCHES R2 (pg_dump files). Read-only — no DO data
	 * processing needed, just object metadata.
	 */
	private async handleBackupList(): Promise<Response> {
		try {
			const provisionConfig = await this.doState.storage.get<any>('provision_config');
			const clientId = provisionConfig?.clientId;
			if (!clientId) return Response.json({ error: 'Not provisioned' }, { status: 400 });
			const isReplica = provisionConfig?.mode === 'replica';
			if (isReplica) return Response.json({ backups: [] });

			const env = this.env as Env;
			const prefix = `backups/${clientId}/`;
			const listed = await env.BRANCHES.list({ prefix, limit: 100 });
			const rows = (listed.objects ?? []).map((obj: any) => {
				const filename = obj.key.slice(prefix.length);
				const label = filename.replace(/\.tar$/, '');
				const sizeBytes = obj.size ?? 0;
				return {
					label,
					type: 'full' as const,
					startedAt: obj.uploaded ?? null,
					durationSec: null,
					sizeMB: Math.round((sizeBytes / (1024 * 1024)) * 10) / 10,
					r2Key: obj.key,
				};
			}).sort((a: any, b: any) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''));
			return Response.json({ backups: rows });
		} catch (e: any) {
			return Response.json({ backups: [] });
		}
	}

	private getDbPassword(result: any): string {
		return result.dbPassword || result.apiKey || '';
	}

	/**
	 * Download a backup directly from BRANCHES R2. No pgBackRest needed —
	 * the file is a plain pg_dump tar stored as a single R2 object.
	 */
	private async handleBackupDownload(url: URL): Promise<Response> {
		try {
			const provisionConfig = await this.doState.storage.get<any>('provision_config');
			const clientId = provisionConfig?.clientId;
			if (!clientId) return Response.json({ error: 'Not provisioned' }, { status: 400 });

			const label = url.searchParams.get('label');
			if (!label) return Response.json({ error: 'label query param required' }, { status: 400 });

			const env = this.env as Env;
			const r2Key = `backups/${clientId}/${label}.tar`;
			const obj = await env.BRANCHES.get(r2Key);
			if (!obj) return Response.json({ error: 'Backup not found' }, { status: 404 });

			return new Response(obj.body as any, {
				headers: {
					'Content-Type': 'application/octet-stream',
					'Content-Disposition': `attachment; filename="${label}.dump"`,
					'Content-Length': String(obj.size),
				},
			});
		} catch (e: any) {
			return Response.json({ error: e.message }, { status: 500 });
		}
	}

	private async handlePrepareWS(request: Request): Promise<Response> {
		const result = await this.doState.storage.get<any>('provision_result');
		if (!result) return Response.json({ error: 'Not provisioned' }, { status: 400 });

		const clientId = result.clientId as string;
		await this.ensurePostgres(clientId);

		// Ensure PgBouncer is running (it may not survive container sleep)
		const pgbCheck = await this.exec('test -f /tmp/pgbouncer.pid && kill -0 $(cat /tmp/pgbouncer.pid) 2>/dev/null && echo ready || echo not_ready');
		if (pgbCheck.stdout.trim() !== 'ready') {
			await this.writeFile('/etc/pgbouncer/userlist.txt', `"${result.user || 'podgres'}" "${this.getDbPassword(result)}"`);
			await this.exec('id -u pgbouncer &>/dev/null || useradd -r -s /bin/false pgbouncer');
			await this.exec('rm -f /tmp/.s.PGSQL.5432 /tmp/.s.PGSQL.5432.lock /tmp/pgbouncer.pid');
			await this.exec('pkill -f "pgbouncer.*pgbouncer.ini" 2>/dev/null || true');
			await new Promise((r) => setTimeout(r, 200));
			const bd = await this.exec('pgbouncer -d /etc/pgbouncer/pgbouncer.ini 2>/tmp/bouncer.log');
			if (bd.exitCode !== 0) {
				const bLog = await this.exec('cat /tmp/bouncer.log');
				throw new Error(`pgbouncer restart failed (exit=${bd.exitCode}): ${bLog.stdout || bd.stderr}`);
			}
		}

		await this.ensureWSBridge(clientId);

		return Response.json({ ok: true });
	}

	private async ensureWSBridge(clientId: string): Promise<void> {
		const bridgeProcId = await this.doState.storage.get<string>('ws_bridge_proc_id');
		if (bridgeProcId) {
			const processes = await this.listProcesses();
			const alive = processes.some((p) => p.id === bridgeProcId);
			if (alive) return;
		}

		const result = await this.doState.storage.get<any>('provision_result');
		const apiKey = result?.apiKey || result?.provisionPass || '';

		const dbPass = this.getDbPassword(result);
		const proc = await this.startProcess(
			`/usr/local/bin/sql-bridge --ws --ws-port ${WS_BRIDGE_PORT} --host 127.0.0.1 --port 5433 --user podgres --db podgres --pass '${dbPass}' --api-key '${apiKey}' --idle-timeout 300`,
			{
				autoCleanup: true,
			},
		);

		await proc.waitForPort(WS_BRIDGE_PORT, { mode: 'tcp', timeout: 10000 });
		await this.doState.storage.put('ws_bridge_proc_id', proc.id);
	}

	private async handleReplicaCacheGet(): Promise<Response> {
		const entries = [...this.replicaCache.entries()].map(([replicaId, info]) => ({
			replicaId,
			...info,
		}));
		return Response.json(entries);
	}

	private async handleReplicaCacheAdd(request: Request): Promise<Response> {
		const { replicaId, queueId, queueName, tier } = await request.json() as {
			replicaId: string;
			queueId: string | null;
			queueName: string | null;
			tier: string;
		};
		if (!replicaId) return Response.json({ error: 'replicaId required' }, { status: 400 });

		this.replicaCache.set(replicaId, { queueId, queueName, tier });
		this.doState.waitUntil(this.persistReplicaCache());
		console.log(`[replica-cache] added ${replicaId} (${tier})`);
		return Response.json({ ok: true });
	}

	private async handleReplicaCacheRemove(request: Request): Promise<Response> {
		const { replicaId } = await request.json() as { replicaId: string };
		if (!replicaId) return Response.json({ error: 'replicaId required' }, { status: 400 });

		this.replicaCache.delete(replicaId);
		this.doState.waitUntil(this.persistReplicaCache());
		console.log(`[replica-cache] removed ${replicaId}`);
		return Response.json({ ok: true });
	}

	/**
	 * Executes a SQL query against the embedded PostgreSQL instance and handles
	 * DDL/DCL replication to read replicas.
	 *
	 * LIFECYCLE:
	 *   1. Check provisioning state, billing balance, and disk guard
	 *   2. Classify query as read/write/multi; block writes on replicas
	 *   3. Execute via sql-bridge subprocess (timeout: 30s)
	 *   4. Record usage metrics and storage deltas
	 *   5. If DDL/DCL, push schema changes to all active replicas:
	 *        - Replicas with per-replica queues: via sendQueueMessage() (direct)
	 *        - Replicas without per-replica queues: via WAL_EVENTS_QUEUE (shared fallback)
	 *   6. Return query result with disk headers
	 *
	 * DDL REPLICATION ARCHITECTURE:
	 *   handleQuery() sends DDL directly to per-replica queues to avoid the shared
	 *   queue bottleneck. The per-replica queue's push consumer routes to the
	 *   target DO's /wal-ddl endpoint. The shared queue handler is filtered to
	 *   legacy-only replicas (no per-replica queue), preventing double-delivery.
	 *
	 * @returns JSON response with query results or error
	 */
	private async handleQuery(request: Request): Promise<Response> {
		const result = await this.doState.storage.get<any>('provision_result');
		if (!result) return Response.json({ error: 'Not provisioned' }, { status: 400 });

		const provisionConfig = await this.doState.storage.get<any>('provision_config');
		const isReplica = provisionConfig?.mode === 'replica';
		const billingClientId = provisionConfig?.primaryClientId || (result.clientId as string);

		const clientId = result.clientId as string;
		await this.ensurePostgres(clientId);

		try {
			const check = await canRunQuery((this.env as Env).DB, billingClientId, this.tier);
			if (!check.allowed) {
				return Response.json({ error: check.reason || 'Insufficient balance' }, { status: 402 });
			}
		} catch (e: any) {
			console.error(`[PodgresSandbox] balance check failed: ${e.message}`);
		}

		const { sql, params } = await request.json() as { sql: string; params?: any[] };
		if (!sql) return Response.json({ error: 'sql is required' }, { status: 400 });

		const db = result.user || 'podgres';
		const queryType = classifyQuery(sql);
		const isInternal = this.isInternalQuery(sql);

		if (isReplica && (queryType === 'write' || queryType === 'multi')) {
			return Response.json({ error: 'Read-only replica: write queries are not allowed' }, { status: 403 });
		}

		let diskInfo: { usedMB: number; totalMB: number; percent: number; limitMB: number } | undefined;
		try {
			const diskCheck = await this.checkDiskGuard(clientId, queryType);
			diskInfo = diskCheck.diskInfo;
			if (!diskCheck.allowed) {
				return Response.json({ error: diskCheck.reason }, {
					status: 507,
					headers: diskInfo ? { 'X-Disk-Used-MB': String(diskInfo.usedMB), 'X-Disk-Limit-MB': String(diskInfo.limitMB), 'X-Disk-Percent': String(diskInfo.percent) } : {},
				});
			}
		} catch {
		}

		let bridgeStart = 0;
		try {
			const queryFile = JSON.stringify({ sql, params: params ?? [] });
			await this.writeFile('/tmp/podgres_query.json', queryFile);

			bridgeStart = performance.now();
			const res = await this.exec(`/usr/local/bin/sql-bridge -file /tmp/podgres_query.json -db ${db} -timeout 30`);
			const durationMs = Math.round(performance.now() - bridgeStart);

			if (res.exitCode !== 0) {
				if (!isInternal) {
					writeQueryMetric(this.env as any, clientId, this.tier, 'error', durationMs, 0, sql);
				}
				this.doState.waitUntil(
					recordUsageDirect((this.env as Env).DB, billingClientId, this.tier, durationMs, 'error', 0)
				);
				return Response.json({ error: res.stderr || 'Query failed' }, { status: 400 });
			}

			const parsed = JSON.parse(res.stdout.trim());
			const rowCount = parsed.rowCount ?? parsed.rows?.length ?? 0;
			if (!isInternal) {
				writeQueryMetric(this.env as any, clientId, this.tier, queryType, durationMs, rowCount, sql);
			}
			this.doState.waitUntil(
				recordUsageDirect((this.env as Env).DB, billingClientId, this.tier, durationMs, queryType, rowCount)
			);

			if (queryType === 'write' || queryType === 'multi') {
				this.measureAndRecordStorage(billingClientId, db);
			}

			if (!isReplica && /^\s*(CREATE|ALTER|DROP|TRUNCATE|COMMENT|GRANT|REVOKE)\b/i.test(sql.trim())) {
				try {
					const env = this.env as Env;

					if (this.replicaCache.size === 0) {
						const db = createDb(env.DB);
						const rows = await db.select().from(replicas)
							.where(and(eq(replicas.clientId, clientId), eq(replicas.status, 'active')));
						for (const r of rows) {
							this.replicaCache.set(r.replicaId, { queueId: r.queueId, queueName: r.queueName, tier: r.tier });
						}
						if (rows.length > 0) this.doState.waitUntil(this.persistReplicaCache());
					}

					const refs = [...this.replicaCache.entries()].map(([replicaId, info]) => ({
						replicaId,
						queueId: info.queueId,
						queueName: info.queueName,
					}));
					await sendDdlToReplicas(env, clientId, sql, refs);
					this.doState.waitUntil(this.captureSchema(clientId, db).catch(() => {}));
				} catch (err: any) {
					console.error(`[ddl-replicate] failed: ${err.message}`);
				}
			}

			this.doState.waitUntil(
				(isInternal ? Promise.resolve() : (this.env as Env).PG_STAT_QUEUE.send({ clientId, db, tier: this.tier }))
			);
			this.doState.waitUntil(this.markRuntimeAlive());

			return Response.json(parsed, {
				headers: diskInfo ? {
					'X-Disk-Used-MB': String(diskInfo.usedMB),
					'X-Disk-Limit-MB': String(diskInfo.limitMB),
					'X-Disk-Percent': String(diskInfo.percent),
				} : {},
			});
		} catch (err: any) {
			const durationMs = Math.round(performance.now() - bridgeStart);
			if (!isInternal) {
				writeQueryMetric(this.env as any, clientId, this.tier, 'error', durationMs, 0, sql);
			}
			this.doState.waitUntil(
				recordUsageDirect((this.env as Env).DB, billingClientId, this.tier, durationMs, 'error', 0)
			);
			return Response.json({ error: err.message }, { status: 500 });
		}
	}

	// ─── Schema Snapshot (R2) ───────────────────────────────────────

	private schemaR2Key(clientId: string): string {
		return `clients/${clientId}/schema.json`;
	}

	private async handleGetSchema(): Promise<Response> {
		try {
			const result = await this.doState.storage.get<any>('provision_result');
			if (!result) return Response.json({ tables: [], capturedAt: null });
			const clientId = result.clientId as string;
			const env = this.env as Env;
			const obj = await env.ARCHIVE.get(this.schemaR2Key(clientId));
			if (!obj) return Response.json({ tables: [], capturedAt: null });
			const schema = await obj.json();
			return Response.json(schema);
		} catch {
			return Response.json({ tables: [], capturedAt: null });
		}
	}

	private async handleRefreshSchema(): Promise<Response> {
		try {
			const result = await this.doState.storage.get<any>('provision_result');
			if (!result) return Response.json({ error: 'Not provisioned' }, { status: 400 });
			const clientId = result.clientId as string;
			const db = result.user || 'podgres';
			const schema = await this.captureSchema(clientId, db);
			return Response.json(schema);
		} catch (err: any) {
			return Response.json({ error: err.message }, { status: 500 });
		}
	}

	private async captureSchema(clientId: string, db: string): Promise<any> {
		const tablesSql = `
			SELECT c.relname, GREATEST(c.reltuples, 0)::bigint AS est_rows
			FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE c.relkind = 'r' AND n.nspname = 'public'
			ORDER BY relname
		`;
		const tablesRes = await this.execSqlBridge(tablesSql, db);
		const tableRows: any[] = tablesRes?.rows ?? [];

		const tables = [];
		for (const t of tableRows) {
			const metaSql = `
				SELECT
					c.column_name, c.data_type, c.is_nullable, c.column_default,
					CASE WHEN k.column_name IS NOT NULL THEN true ELSE false END AS is_pk
				FROM information_schema.columns c
				LEFT JOIN information_schema.key_column_usage k
					ON k.table_schema = c.table_schema AND k.table_name = c.table_name AND k.column_name = c.column_name
					AND k.constraint_name IN (
						SELECT constraint_name FROM information_schema.table_constraints
						WHERE table_schema = 'public' AND table_name = '${t.relname.replace(/'/g, "''")}' AND constraint_type = 'PRIMARY KEY'
					)
				WHERE c.table_schema = 'public' AND c.table_name = '${t.relname.replace(/'/g, "''")}'
				ORDER BY c.ordinal_position
			`;
			const metaRes = await this.execSqlBridge(metaSql, db);
			const cols: any[] = metaRes?.rows ?? [];
			tables.push({
				name: t.relname,
				estimatedRows: Number(t.est_rows),
				columns: cols.map(({ is_pk, ...rest }) => ({ ...rest, isPk: is_pk === true || is_pk === 'true' })),
			});
		}

		const schema = { tables, capturedAt: new Date().toISOString() };
		const env = this.env as Env;
		await env.ARCHIVE.put(this.schemaR2Key(clientId), JSON.stringify(schema), {
			httpMetadata: { contentType: 'application/json' },
		});
		return schema;
	}

	private async execSqlBridge(sql: string, db: string): Promise<any> {
		const file = JSON.stringify({ sql, params: [] });
		await this.writeFile('/tmp/schema_query.json', file);
		const res = await this.exec(`/usr/local/bin/sql-bridge -file /tmp/schema_query.json -db ${db} -timeout 15`);
		if (res.exitCode !== 0) return null;
		return JSON.parse(res.stdout.trim());
	}

	/**
	 * Replays a batch of WAL transaction events on a read replica.
	 *
	 * INVOCATION:
	 *   Called by the queue push consumer (per-replica or shared) via the
	 *   /wal-replay DO endpoint. The caller passes commitLsn + events array.
	 *
	 * COLD START HANDLING:
	 *   If PG isn't running yet (e.g., events arrive before pgBackRest restore
	 *   completes), ensurePostgres() blocks until ready. If the subprocess
	 *   launch fails, returns 503 to signal the queue to retry.
	 *
	 * REPLAY LOGIC:
	 *   1. D1 checkpoint check — skip batch if appliedLsn >= incoming commitLsn
	 *   2. Determine replay engine:
	 *        a) Replicator sidecar (preferred): uses a running replicator process
	 *           for efficient row-level replay with schema cache
	 *        b) Direct sql-bridge fallback: per-event SQL generation for cases
	 *           where the replicator hasn't started or is reloading
	 *   3. Track missing tables and commit the batch
	 *   4. Return applied count so the queue handler updates D1 checkpoint
	 *
	 * @returns { applied, missingTables } — caller updates replicaState.appliedLsn
	 */
	private async handleWalReplay(request: Request): Promise<Response> {
		const result = await this.doState.storage.get<any>('provision_result');
		if (!result) return Response.json({ error: 'Not provisioned' }, { status: 400 });

		const provisionConfig = await this.doState.storage.get<any>('provision_config');
		if (provisionConfig?.mode !== 'replica') {
			return Response.json({ error: 'WAL replay only accepted on replicas' }, { status: 403 });
		}

		try {
			await this.ensurePostgres(result.clientId as string);
		} catch (err: any) {
			console.error(`[wal-replay] ensurePostgres failed: ${err.message}`);
			return Response.json({ error: `PG not ready: ${err.message}` }, { status: 503 });
		}

		const { commitLsn, events } = await request.json() as {
			commitLsn: string;
			events: Array<{
				schema: string;
				table: string;
				op: string;
				oldKey?: Array<{ name: string; type: string; value: any }>;
				newRow?: Array<{ name: string; type: string; value: any }>;
			}>;
		};

		if (!commitLsn || !events?.length) {
			return Response.json({ error: 'commitLsn and events required' }, { status: 400 });
		}

		const clientId = result.clientId as string;
		const db = result.user || 'podgres';

		try {
			const env = this.env as Env;
			const dbInst = createDb(env.DB);
			const replicaId = provisionConfig?.replicaId || clientId;
			const stateRows = await dbInst.select().from(replicaState).where(eq(replicaState.replicaId, replicaId)).limit(1);
			if (stateRows.length > 0) {
				const storedLsn = stateRows[0].appliedLsn || '0/0';
				const incomingLsn = commitLsn || '0/0';
				if (compareLsn(incomingLsn, storedLsn) <= 0) {
					console.log(`[wal-replay] skipping already-applied batch: incoming=${incomingLsn} stored=${storedLsn}`);
					return Response.json({ ok: true, applied: 0, total: events.length, commitLsn, missingTables: [], skipped: true });
				}
			}
		} catch (err: any) {
			console.error(`[wal-replay] checkpoint read error: ${err.message}`);
		}

		const replay = async (evts: typeof events): Promise<{ applied: number; missingTables: string[] }> => {
			// Check if replicator sidecar is running
			const replicatorProcId = await this.doState.storage.get<string>('replicator_proc_id');
			let replicatorRunning = false;
			if (replicatorProcId) {
				const processes = await this.listProcesses();
				replicatorRunning = processes.some((p) => p.id === replicatorProcId);
			}
			console.log(`[wal-replay] lsn=${commitLsn} events=${evts.length} replicatorProcId=${replicatorProcId || 'none'} replicatorRunning=${replicatorRunning}`);

			if (replicatorRunning) {
				try {
					const seq = Date.now();
					const batchFile = `/tmp/wal_queue/${seq}.json`;
					const resultFile = `/tmp/wal_queue/done/${seq}.json.result`;
					const batchData = JSON.stringify({ commitLsn, events: evts });
					await this.writeFile(batchFile, batchData);

					// Wait for replicator to process (max 10s)
					let parsed: { applied: number; commitLsn: string; error?: string } | null = null;
					for (let i = 0; i < 100; i++) {
						await new Promise((r) => setTimeout(r, 100));
						try {
							const check = await this.exec(`test -f ${resultFile} && echo ready || echo waiting`);
							if (check.stdout.trim() === 'ready') {
								const resultData = await this.exec(`cat ${resultFile}`);
								parsed = JSON.parse(resultData.stdout.trim()) as { applied: number; commitLsn: string; error?: string };
								await this.exec(`rm -f ${resultFile}`);
								break;
							}
						} catch {
							// File read not ready yet
						}
					}
					if (!parsed) {
						console.error(`[wal-replay] replicator timeout after 10s for batch ${seq}`);
						// Fall through to sql-bridge fallback
					} else if (parsed.error) {
						console.error(`[wal-replay] replicator error: ${parsed.error}`);
						return { applied: 0, missingTables: [] };
					} else {
						return { applied: parsed.applied || 0, missingTables: [] };
					}
				} catch (err: any) {
					console.error(`[wal-replay] replicator file error: ${err.message}`);
				}
			}

			// Fallback to sql-bridge (per-event, no transaction atomicity)
			let applied = 0;
			const missing = new Set<string>();
			for (const event of evts) {
				try {
					const sql = this.buildReplaySQL(event);
					if (!sql) continue;
					const queryFile = JSON.stringify({ sql, params: [] });
					await this.writeFile('/tmp/wal_replay.json', queryFile);
					const res = await this.exec(`/usr/local/bin/sql-bridge -file /tmp/wal_replay.json -db ${db} -timeout 30`);
					if (res.exitCode === 0) {
						applied++;
					} else {
						const stderr = res.stderr || '';
						console.error(`[wal-replay] sql-bridge exec failed: ${stderr} sql=${sql}`);
						if (stderr.includes('does not exist') && stderr.includes('SQLSTATE 42P01')) {
							missing.add(`${event.schema}.${event.table}`);
						}
					}
				} catch (err: any) {
					console.error(`[wal-replay] event error: ${err.message}`);
				}
			}
			return { applied, missingTables: [...missing] };
		};

		let result2 = await replay(events);

		if (result2.missingTables.length > 0) {
			console.log(`[wal-replay] missing tables: ${result2.missingTables.join(', ')} — auto-creating from primary`);
			const primaryClientId = provisionConfig?.primaryClientId;
			if (primaryClientId) {
				const env = this.env as Env;
				const dbInst = createDb(env.DB);
				const primaryRow = await dbInst.select().from(databases).where(eq(databases.clientId, primaryClientId)).limit(1);
				if (primaryRow.length > 0) {
					const primaryNs = getSandboxNamespace(env, primaryRow[0].tier || 'free');
					const primaryStub = primaryNs.get(primaryNs.idFromName(primaryClientId)) as any;
					for (const missingTable of result2.missingTables) {
						const [schema, table] = missingTable.split('.');
						try {
							const schemaResp = await primaryStub.fetch('http://do/internal/schema', {
								method: 'POST',
								headers: { 'Content-Type': 'application/json' },
								body: JSON.stringify({ table, schema }),
							});
							if (schemaResp.ok) {
								const { ddl } = await schemaResp.json() as { ddl: string };
								console.log(`[wal-replay] creating ${missingTable}: ${ddl}`);
								const queryFile = JSON.stringify({ sql: ddl, params: [] });
								await this.writeFile('/tmp/wal_replay.json', queryFile);
								const ddlRes = await this.exec(`/usr/local/bin/sql-bridge -file /tmp/wal_replay.json -db ${db} -timeout 15`);
								if (ddlRes.exitCode !== 0) {
									console.error(`[wal-replay] DDL exec failed for ${missingTable}: ${ddlRes.stderr}`);
								} else {
									const riSql = JSON.stringify({ sql: `ALTER TABLE ${missingTable} REPLICA IDENTITY FULL`, params: [] });
									await this.writeFile('/tmp/wal_replay.json', riSql);
									await this.exec(`/usr/local/bin/sql-bridge -file /tmp/wal_replay.json -db ${db} -timeout 10`);
								}
							} else {
								const body = await schemaResp.text();
								console.error(`[wal-replay] schema fetch failed for ${missingTable}: ${schemaResp.status} ${body}`);
							}
						} catch (err: any) {
							console.error(`[wal-replay] auto-create error for ${missingTable}: ${err.message}`);
						}
					}
					result2 = await replay(events);
				}
			}
		}

		// Persist LSN checkpoint to D1 only when events were actually applied
		if (result2.applied > 0) {
			try {
				const env = this.env as Env;
				const dbInst = createDb(env.DB);
				const replicaId = provisionConfig?.replicaId || clientId;
				const now = Math.floor(Date.now() / 1000);
				await dbInst.insert(replicaState).values({
					id: `rs_${replicaId}`,
					clientId,
					replicaId,
					appliedLsn: commitLsn,
					receivedLsn: commitLsn,
					primaryClientId: provisionConfig?.primaryClientId || clientId,
					lastHeartbeat: now,
					updatedAt: now,
				}).onConflictDoUpdate({
					target: replicaState.replicaId,
					set: { appliedLsn: commitLsn, receivedLsn: commitLsn, lastHeartbeat: now, updatedAt: now },
				});
			} catch (err: any) {
				console.error(`[wal-replay] checkpoint write error: ${err.message}`);
			}
		}

		return Response.json({ ok: true, applied: result2.applied, total: events.length, commitLsn, missingTables: result2.missingTables });
	}

	private buildReplaySQL(event: { schema: string; table: string; op: string; oldKey?: any[]; newRow?: any[] }): string | null {
		const table = `${event.schema}.${event.table}`;
		const esc = (v: any) => v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''").replace(/\\/g, "\\\\")}'`;
		const whereClause = (cols: any[]) => cols
			.filter(c => !c.unchanged)
			.map(c => c.value === null ? `"${c.name}" IS NULL` : `"${c.name}" = ${esc(c.value)}`)
			.join(' AND ');

		switch (event.op) {
			case 'INSERT': {
				if (!event.newRow?.length) return null;
				const cols = event.newRow.map(c => `"${c.name}"`).join(', ');
				const vals = event.newRow.map(c => esc(c.value)).join(', ');
				return `INSERT INTO ${table} (${cols}) VALUES (${vals}) ON CONFLICT DO NOTHING;`;
			}
			case 'UPDATE': {
				if (!event.newRow?.length || !event.oldKey?.length) return null;
				const setClauses = event.newRow.map(c => `"${c.name}" = ${esc(c.value)}`).join(', ');
				return `UPDATE ${table} SET ${setClauses} WHERE ${whereClause(event.oldKey)};`;
			}
			case 'DELETE': {
				if (!event.oldKey?.length) return null;
				return `DELETE FROM ${table} WHERE ${whereClause(event.oldKey)};`;
			}
			case 'TRUNCATE': {
				return `TRUNCATE TABLE ${table};`;
			}
			default:
				return null;
		}
	}

	private async handleInternalSchema(request: Request): Promise<Response> {
		const { table, schema } = await request.json() as { table: string; schema?: string };
		const db = 'podgres';
		const schemaname = schema || 'public';

		const ddlSql = `SELECT 'CREATE TABLE ' || quote_ident(c.table_schema) || '.' || quote_ident(c.table_name) || ' (' ||
			string_agg(
				quote_ident(c.column_name) || ' ' || c.data_type ||
				CASE WHEN c.character_maximum_length IS NOT NULL THEN '(' || c.character_maximum_length || ')' ELSE '' END ||
				CASE WHEN c.is_nullable = 'NO' THEN ' NOT NULL' ELSE '' END,
				', ' ORDER BY c.ordinal_position
			) || ');' AS ddl
			FROM information_schema.columns c
			WHERE c.table_schema = '${schemaname}' AND c.table_name = '${table}'
			GROUP BY c.table_schema, c.table_name;`;

		console.log(`[internal-schema] fetching DDL for ${schemaname}.${table}`);
		await this.writeFile('/tmp/internal_schema.sql', ddlSql);
		const res = await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U ${db} -d ${db} -tA -f /tmp/internal_schema.sql"`);
		console.log(`[internal-schema] psql exit=${res.exitCode} stdout=${JSON.stringify(res.stdout?.substring(0, 1000))} stderr=${JSON.stringify(res.stderr?.substring(0, 500))}`);
		if (res.exitCode !== 0) {
			return Response.json({ error: res.stderr || 'schema query failed' }, { status: 500 });
		}
		const ddl = res.stdout?.trim();
		if (!ddl || ddl === '(0 rows)') {
			return Response.json({ error: `table ${schemaname}.${table} not found` }, { status: 404 });
		}
		return Response.json({ ddl });
	}

	private async handleWalDdl(request: Request): Promise<Response> {
		const { sql, ddl } = await request.json() as { sql?: string; ddl?: string };
		const ddlSql = sql || ddl;
		if (!ddlSql) return Response.json({ error: 'sql required' }, { status: 400 });

		// Ensure PG is running — handles cold-start where DDL arrives before restore completes
		try {
			const result = await this.doState.storage.get<any>('provision_result');
			if (result?.clientId) {
				await this.ensurePostgres(result.clientId);
			}
		} catch (err: any) {
			console.error(`[wal-ddl] ensurePostgres failed: ${err.message}`);
			return Response.json({ error: `PG not ready: ${err.message}` }, { status: 503 });
		}
		const db = 'podgres';
		const queryFile = JSON.stringify({ sql: ddlSql, params: [] });
		await this.writeFile('/tmp/wal_ddl.json', queryFile);
		const res = await this.exec(`/usr/local/bin/sql-bridge -file /tmp/wal_ddl.json -db ${db} -timeout 15`);
		if (res.exitCode !== 0) {
			const err = res.stderr || '';
			if (/^\s*CREATE\s+TABLE\b/i.test(ddlSql) && err.includes('already exists')) {
				return Response.json({ ok: true, note: 'table already exists' });
			}
			if (/^\s*DROP\s+TABLE\b/i.test(ddlSql) && err.includes('does not exist')) {
				return Response.json({ ok: true, note: 'table already dropped' });
			}
			console.error(`[wal-ddl] exec failed: ${err} sql=${ddlSql}`);
			return Response.json({ error: err }, { status: 500 });
		}
		if (/^\s*CREATE\s+TABLE\b/i.test(ddlSql)) {
			const match = ddlSql.match(/CREATE\s+TABLE\s+(?:(\w+)\.)?(\w+)/i);
			if (match) {
				const tableName = match[2];
				const riFile = JSON.stringify({ sql: `ALTER TABLE ${tableName} REPLICA IDENTITY FULL`, params: [] });
				await this.writeFile('/tmp/wal_ddl.json', riFile);
				await this.exec(`/usr/local/bin/sql-bridge -file /tmp/wal_ddl.json -db ${db} -timeout 10`);
			}
		}
		return Response.json({ ok: true });
	}

	private async handleMetrics(): Promise<Response> {
		const result = await this.doState.storage.get<any>('provision_result');
		if (!result) return Response.json({ error: 'Not provisioned' }, { status: 400 });

		const pgStatCache = await this.doState.storage.get<any>('pg_stat_cache');
		return Response.json({
			slowestQueries: pgStatCache?.rows ?? [],
			collectedAt: pgStatCache?.collectedAt ?? null,
		});
	}

	private async measureAndRecordStorage(clientId: string, dbUser: string): Promise<void> {
		try {
			// Whole-database size — includes catalogs/indexes; represents what the
			// database actually occupies on disk for this sandbox.
			const res = await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d ${dbUser} -tAc 'SELECT pg_database_size(current_database());'"`);
			const bytes = parseInt(res.stdout.trim(), 10);
			if (!isNaN(bytes) && bytes > 0) {
				this.doState.waitUntil(
					recordStorageUsage((this.env as Env).DB, clientId, this.tier, bytes)
				);
			}
		} catch {
			// best-effort
		}
	}

	/**
	 * Measures physical disk usage via df command.
	 *
	 * PHYSICAL vs LOGICAL DISK:
	 * This returns physical disk usage (PGDATA + WAL + pgBackRest archives + temp files),
	 * NOT logical database size (pg_database_size()). A 200MB logical database can consume
	 * 1-2GB physical disk with heavy write activity due to WAL accumulation and index overhead.
	 *
	 * ACCURACY: df reports real-time filesystem usage. On container start, this reflects
	 * the state after pgBackRest restore. During operation, WAL growth increases this number.
	 *
	 * FALLBACK: Returns {usedMB: 0, totalMB: 0, percent: 0} on error to prevent disk check
	 * failures from blocking query execution (best-effort approach).
	 *
	 * @returns Physical disk usage in MB and percentage
	 */
	private async measureDiskUsage(): Promise<{ usedMB: number; totalMB: number; percent: number }> {
		try {
			const res = await this.exec(`df -BM /var/lib/postgresql/data | tail -1 | awk '{print $3, $2}'`);
			const [usedStr, totalStr] = res.stdout.trim().split(/\s+/);
			const usedMB = parseInt(usedStr.replace('M', ''), 10);
			const totalMB = parseInt(totalStr.replace('M', ''), 10);
			if (!isNaN(usedMB) && !isNaN(totalMB) && totalMB > 0) {
				return { usedMB, totalMB, percent: Math.round((usedMB / totalMB) * 100) };
			}
		} catch { }
		return { usedMB: 0, totalMB: 0, percent: 0 };
	}

	/**
	 * Enforces tier-based disk usage limits with graduated response.
	 *
	 * DISK GUARD ARCHITECTURE:
	 * Physical disk usage is compared against TIERS[tier].diskMB (NOT physical disk total).
	 * This ensures users get their full tier allocation before enforcement kicks in,
	 * regardless of underlying VM disk size.
	 *
	 * ENFORCEMENT LEVELS:
	 * - < 80%:  Normal operation — all queries allowed
	 * - 80-94%: SOFT BLOCK — writes paused (INSERT/UPDATE/DELETE/DDL rejected with HTTP 507),
	 *            reads still allowed. Users see "Upgrade tier or delete data" message.
	 * - ≥ 95%:  HARD BLOCK — all queries rejected. Database is critically low on space.
	 *
	 * WHY TWO THRESHOLDS:
	 * The 80% soft block provides early warning before hitting the 95% hard block.
	 * This gives users time to upgrade or clean up data without service interruption.
	 * Reads continue working so users can still access existing data for export/migration.
	 *
	 * RESPONSE HEADERS:
	 * Every query response includes X-Disk-Used-MB, X-Disk-Limit-MB, X-Disk-Percent
	 * for client-side monitoring and alerting.
	 *
	 * TESTED: Verified on test-prisma (90% disk → writes blocked, reads allowed).
	 * TESTED: Verified on test-seed (47% disk → all operations allowed).
	 *
	 * @param clientId - Database identifier (unused in current implementation, reserved for per-db limits)
	 * @param queryType - Classified query type ('read', 'write', 'multi', 'error')
	 * @returns Permission check with disk info for response headers
	 */
	private async checkDiskGuard(clientId: string, queryType: string): Promise<{ allowed: boolean; reason?: string; diskInfo?: { usedMB: number; totalMB: number; percent: number; limitMB: number } }> {
		const tierConfig = TIERS[this.tier as Tier] || TIERS.free;
		const diskInfo = await this.measureDiskUsage();
		const limitMB = tierConfig.diskMB;
		const percent = limitMB > 0 ? Math.round((diskInfo.usedMB / limitMB) * 100) : 0;

		const info = { ...diskInfo, limitMB };

		// Hard block at 95% — reject all writes
		if (percent >= 95) {
			return {
				allowed: false,
				reason: `Disk usage at ${percent}% (${diskInfo.usedMB}MB / ${limitMB}MB). Upgrade your tier or delete data to free space.`,
				diskInfo: info,
			};
		}

		// Soft block at 80% — reject writes only (reads still allowed)
		if (percent >= 80 && queryType !== 'read') {
			return {
				allowed: false,
				reason: `Disk usage at ${percent}% (${diskInfo.usedMB}MB / ${limitMB}MB). Writes paused. Upgrade tier or delete data.`,
				diskInfo: info,
			};
		}

		return { allowed: true, diskInfo: info };
	}

	private async handleUsage(request: Request): Promise<Response> {
		const result = await this.doState.storage.get<any>('provision_result');
		if (!result) return Response.json({ error: 'Not provisioned' }, { status: 400 });

		const url = new URL(request.url);
		const hours = parseInt(url.searchParams.get('hours') || '24');

		const db = (this.env as Env).DB;
		const summary: any = await getUsageSummary(db, result.clientId);
		summary.uptime = await getUptimeSummary(db, result.clientId);

		const tierConfig = TIERS[this.tier as Tier] || TIERS.free;
		const disk = await this.measureDiskUsage();
		const diskPercent = tierConfig.diskMB > 0 ? Math.round((disk.usedMB / tierConfig.diskMB) * 100) : 0;
		summary.disk = {
			usedMB: disk.usedMB,
			totalMB: disk.totalMB,
			percent: diskPercent,
			limitMB: tierConfig.diskMB,
			warning: diskPercent >= 80 ? `Disk usage at ${diskPercent}% — writes may be paused at 95%` : null,
		};

		// Table count via direct sql-bridge (NOT /query path — never billed, no extra wake:
		// this handler only runs when the DO is already awake for the usage read itself).
		try {
			const dbName = result.user || 'podgres';
			const file = JSON.stringify({ sql: "SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'", params: [] });
			await this.writeFile('/tmp/table_count.json', file);
			const res = await this.exec(`/usr/local/bin/sql-bridge -file /tmp/table_count.json -db ${dbName} -timeout 5`);
			if (res.exitCode === 0) {
				const parsed = JSON.parse(res.stdout.trim());
				summary.tableCount = parsed?.rows?.[0]?.count ?? 0;
			}
		} catch {
			summary.tableCount = null;
		}

		return Response.json(summary);
	}

	private async handleBranch(request: Request): Promise<Response> {
		const result = await this.doState.storage.get<any>('provision_result');
		if (!result) return Response.json({ error: 'Not provisioned' }, { status: 400 });

		const clientId = result.clientId as string;
		await this.ensurePostgres(clientId);

		const { name, mask } = await request.json() as { name: string; mask?: { table: string; columns: string[] }[] };
		if (!name) return Response.json({ error: 'branch name is required' }, { status: 400 });

		// Apply PII masking first if requested
		if (mask && mask.length > 0) {
			const db = result.user || 'podgres';
			for (const m of mask) {
				const setClauses = m.columns.map((col) => `${col} = 'REDACTED'`).join(', ');
				await this.exec(
					`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U ${db} -d ${db} -c 'UPDATE ${m.table} SET ${setClauses}'"`,
				).catch(() => { });
			}
		}

		// pg_dump writes tar directly to file, then stream file to R2
		const db = result.user || 'podgres';
		const r2Key = `${clientId}/${name}.tar`;
		const tmpPath = `/tmp/branch_${name.replace(/[^a-z0-9_-]/gi, '_')}.tar`;

		const dump = await this.exec(
			`su - postgres -c "pg_dump -h 127.0.0.1 -p ${PG_PORT} -U ${db} -d ${db} --inserts --no-owner --no-privileges -f '${tmpPath}'"`,
		);
		if (dump.exitCode !== 0) {
			return Response.json({ error: `pg_dump failed: ${dump.stderr || dump.stdout}` }, { status: 500 });
		}

		const sizeResult = await this.exec(`stat -c%s '${tmpPath}'`);
		const sizeBytes = parseInt(sizeResult.stdout.trim(), 10) || 0;
		const sizeMB = Math.round((sizeBytes / (1024 * 1024)) * 10) / 10;

		// Read file as binary stream, collect into buffer for R2
		const fileResult = await this.readFile(tmpPath, { encoding: 'none' });
		const reader = fileResult.content.getReader();
		const chunks: Uint8Array[] = [];
		let totalLen = 0;
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value);
			totalLen += value.length;
		}
		const buf = new Uint8Array(totalLen);
		let offset = 0;
		for (const chunk of chunks) {
			buf.set(chunk, offset);
			offset += chunk.length;
		}

		const env = this.env as Env;
		await env.BRANCHES.put(r2Key, buf as any, {
			httpMetadata: { contentType: 'text/plain' },
		});

		await this.exec(`rm -f '${tmpPath}'`).catch(() => { });

		return Response.json({
			name,
			sizeMB,
			r2Key,
			masked: mask?.map((m) => `${m.table}(${m.columns.join(',')})`) || [],
		});
	}

	/**
	 * PITR Branch — Restore database to a specific point in time.
	 *
	 * Flow:
	 * 1. Validate timestamp format (ISO 8601)
	 * 2. pgBackRest restore to temporary data directory at target timestamp
	 * 3. Start temporary PG instance on different port
	 * 4. pg_dump the restored database
	 * 5. Store dump in R2
	 * 6. Clean up temporary files
	 *
	 * @param request - POST body: { name: string, timestamp: string }
	 * @returns { name, sizeMB, r2Key, timestamp } on success
	 */
	private async handlePitrBranch(request: Request): Promise<Response> {
		const provisionConfig = await this.doState.storage.get<any>('provision_config');
		const clientId = provisionConfig?.clientId;
		if (!clientId) return Response.json({ error: 'Not provisioned' }, { status: 400 });

		const { name, timestamp } = await request.json() as { name: string; timestamp: string };
		if (!name || !timestamp) {
			return Response.json({ error: 'name and timestamp are required' }, { status: 400 });
		}

		// Validate timestamp format (ISO 8601 or PostgreSQL format)
		const tsDate = new Date(timestamp);
		if (isNaN(tsDate.getTime())) {
			return Response.json({ error: 'Invalid timestamp format. Use ISO 8601 (e.g., 2026-08-06T18:57:00Z)' }, { status: 400 });
		}

		// Convert to PostgreSQL timestamp format
		const pgTimestamp = tsDate.toISOString().replace('T', ' ').replace('Z', '');

		console.log(`[pitr] Starting PITR restore for ${clientId} to ${pgTimestamp}`);

		const PITR_TEMP_DIR = `/tmp/pitr_${Date.now()}`;
		const PITR_PGDATA = `${PITR_TEMP_DIR}/PGDATA`;
		const PITR_PORT = 5499; // Use different port to avoid conflicts
		const tmpPath = `/tmp/branch_${name.replace(/[^a-z0-9_-]/gi, '_')}.tar`;

		try {
			// 1. Setup pgBackRest config
			await this.setupPgBackRestConfig(clientId);

			// 2. Create temporary directory owned by postgres
			await this.exec(`mkdir -p ${PITR_PGDATA}`);
			await this.exec(`chown -R postgres:postgres ${PITR_TEMP_DIR}`);

			// 3. pgBackRest restore to timestamp
			console.log(`[pitr] Restoring pgBackRest to timestamp ${pgTimestamp}`);
			const restoreResult = await this.exec(
				`su postgres -c "pgbackrest --stanza=podgres --delta --force --type=time --target='${pgTimestamp}' --target-action=promote --pg1-path=${PITR_PGDATA} restore"`
			);
			if (restoreResult.exitCode !== 0) {
				const err = restoreResult.stderr || restoreResult.stdout || 'unknown error';
				console.error(`[pitr] pgBackRest restore failed: ${err}`);
				return Response.json({ error: `PITR restore failed: ${err}` }, { status: 500 });
			}
			console.log(`[pitr] pgBackRest restore ok`);

			// 4. Patch postgresql.conf for temp instance (restore writes data_directory=
			//    pointing at original PGDATA — we override via pg_ctl -D, so strip it)
			const existingConf = await this.exec(`cat ${PITR_PGDATA}/postgresql.conf`).then(r => r.stdout || '');
			const updatedConf = existingConf
				.replace(/^data_directory\s*=.*/m, `#data_directory = '${PITR_PGDATA}'`)
				.replace(/^port\s*=.*/m, `port = ${PITR_PORT}`)
				.replace(/^listen_addresses\s*=.*/m, `listen_addresses = '127.0.0.1'`)
				.replace(/^unix_socket_directories\s*=.*/m, `unix_socket_directories = '/tmp'`);
			await this.writeFile(`${PITR_PGDATA}/postgresql.conf`, updatedConf);

			// 5. Start temporary PG instance
			console.log(`[pitr] Starting temporary PG on port ${PITR_PORT}`);
			const pgStart = await this.exec(
				`su - postgres -c "pg_ctl -D ${PITR_PGDATA} -l /tmp/pitr_pg.log -o '-p ${PITR_PORT} -k /tmp' start"`
			);
			if (pgStart.exitCode !== 0) {
				const pgLog = await this.exec('cat /tmp/pitr_pg.log 2>/dev/null || echo "no pg log"');
				return Response.json({ error: `Failed to start temp PG: ${pgLog.stdout?.trim() || pgStart.stderr}` }, { status: 500 });
			}

			// 6. Wait for PG to be ready
			for (let i = 0; i < 30; i++) {
				const ready = await this.exec(`su - postgres -c "pg_isready -h 127.0.0.1 -p ${PITR_PORT} -q && echo ready || echo waiting"`);
				if (ready.stdout.trim() === 'ready') break;
				await new Promise(r => setTimeout(r, 1000));
			}

			// 7. Repair sequences (same as normal restore)
			await this.repairSequencesForPitr(PITR_PORT);

			// 8. pg_dump the restored database
			const db = provisionConfig?.database || 'podgres';
			console.log(`[pitr] Dumping database ${db}`);
			const dump = await this.exec(
				`su - postgres -c "pg_dump -h 127.0.0.1 -p ${PITR_PORT} -U postgres -d ${db} --inserts --no-owner --no-privileges -f '${tmpPath}'"`
			);
			if (dump.exitCode !== 0) {
				return Response.json({ error: `pg_dump failed: ${dump.stderr || dump.stdout}` }, { status: 500 });
			}

			// 9. Get file size
			const sizeResult = await this.exec(`stat -c%s '${tmpPath}'`);
			const sizeBytes = parseInt(sizeResult.stdout.trim(), 10) || 0;
			const sizeMB = Math.round((sizeBytes / (1024 * 1024)) * 10) / 10;

			// 10. Read and store in R2
			const fileResult = await this.readFile(tmpPath, { encoding: 'none' });
			const reader = fileResult.content.getReader();
			const chunks: Uint8Array[] = [];
			let totalLen = 0;
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				chunks.push(value);
				totalLen += value.length;
			}
			const buf = new Uint8Array(totalLen);
			let offset = 0;
			for (const chunk of chunks) {
				buf.set(chunk, offset);
				offset += chunk.length;
			}

			const env = this.env as Env;
			const r2Key = `${clientId}/${name}.tar`;
			await env.BRANCHES.put(r2Key, buf as any, {
				httpMetadata: { contentType: 'text/plain' },
			});

			console.log(`[pitr] PITR branch '${name}' ready (${sizeMB}MB) at ${pgTimestamp}`);

			return Response.json({
				name,
				sizeMB,
				r2Key,
				timestamp: pgTimestamp,
				message: `Database restored to ${pgTimestamp}`,
			});

		} catch (err: any) {
			console.error(`[pitr] Error: ${err.message}`);
			return Response.json({ error: `PITR failed: ${err.message}` }, { status: 500 });
		} finally {
			// 11. Cleanup: stop temp PG, remove temp files
			await this.exec(`su - postgres -c "pg_ctl -D ${PITR_PGDATA} -m fast stop" 2>/dev/null`).catch(() => {});
			await this.exec(`rm -rf ${PITR_TEMP_DIR} '${tmpPath}' 2>/dev/null`).catch(() => {});
			console.log(`[pitr] Cleanup done`);
		}
	}

	private async handlePitrRestore(request: Request): Promise<Response> {
		const provisionConfig = await this.doState.storage.get<any>('provision_config');
		const clientId = provisionConfig?.clientId;
		if (!clientId) return Response.json({ error: 'Not provisioned' }, { status: 400 });

		const { timestamp } = await request.json() as { timestamp: string };
		if (!timestamp) return Response.json({ error: 'timestamp is required' }, { status: 400 });

		const tsDate = new Date(timestamp);
		if (isNaN(tsDate.getTime())) {
			return Response.json({ error: 'Invalid timestamp format. Use ISO 8601' }, { status: 400 });
		}
		const pgTimestamp = tsDate.toISOString().replace('T', ' ').replace('Z', '');

		console.log(`[pitr-restore] Restoring database ${clientId} to ${pgTimestamp}`);

		try {
			await this.ensurePostgres(clientId);
			await this.setupPgBackRestConfig(clientId);

			// 1. Stop PG gracefully
			console.log(`[pitr-restore] Stopping PostgreSQL`);
			await this.exec(`su - postgres -c "pg_ctl -D ${PGDATA} -m fast stop"`);
			await new Promise(r => setTimeout(r, 2000));

			// 2. pgBackRest restore to timestamp on main PGDATA
			console.log(`[pitr-restore] Restoring pgBackRest to ${pgTimestamp}`);
			const restoreResult = await this.exec(
				`su postgres -c "pgbackrest --stanza=podgres --delta --force --type=time --target='${pgTimestamp}' --target-action=promote --pg1-path=${PGDATA} restore"`
			);
			if (restoreResult.exitCode !== 0) {
				const err = restoreResult.stderr || restoreResult.stdout || 'unknown';
				console.error(`[pitr-restore] pgBackRest restore failed: ${err}`);
				// Try to start PG with old data anyway
				await this.exec(`su - postgres -c "pg_ctl -D ${PGDATA} -l /tmp/pg.log start"`);
				return Response.json({ error: `Restore failed: ${err}` }, { status: 500 });
			}
			console.log(`[pitr-restore] pgBackRest restore ok`);

			// 3. Patch postgresql.conf (restore may overwrite settings)
			await this.writeFile(`${PGDATA}/postgresql.conf`, generatePostgresConf(clientId, this.tuneConfig, { readOnly: false }));
			await this.exec(`chown postgres:postgres ${PGDATA}/postgresql.conf`);

			// 4. Restart PG
			console.log(`[pitr-restore] Starting PostgreSQL`);
			await this.exec(`su - postgres -c "pg_ctl -D ${PGDATA} -l /tmp/pg.log start"`);

			// 5. Wait for PG to be ready
			for (let i = 0; i < 30; i++) {
				const ready = await this.exec(`su - postgres -c "pg_isready -h 127.0.0.1 -p ${PG_PORT} -q && echo ready || echo waiting"`);
				if (ready.stdout.trim() === 'ready') break;
				await new Promise(r => setTimeout(r, 1000));
			}

			// 6. Repair sequences
			await this.repairSequences();

			console.log(`[pitr-restore] Database restored to ${pgTimestamp}`);
			return Response.json({ status: 'restored', timestamp: pgTimestamp });
		} catch (err: any) {
			console.error(`[pitr-restore] Error: ${err.message}`);
			// Try to start PG anyway
			await this.exec(`su - postgres -c "pg_ctl -D ${PGDATA} -l /tmp/pg.log start"`).catch(() => {});
			return Response.json({ error: err.message }, { status: 500 });
		}
	}

	/**
	 * Repair sequences for PITR restore (same as repairSequences but on a different port).
	 */
	private async repairSequencesForPitr(port: number): Promise<void> {
		const sql = `DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT n.nspname AS sch, c.relname AS tbl, a.attname AS col, s.relname AS seq
    FROM pg_class s
    JOIN pg_depend d ON d.objid = s.oid AND d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
    JOIN pg_class c ON d.refobjid = c.oid
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.refobjsubid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE s.relkind = 'S' AND a.attnum > 0
  LOOP
    EXECUTE format('SELECT setval(%L, GREATEST(COALESCE((SELECT max(%I) FROM %I.%I), 1), 1), true)',
      r.sch || '.' || r.seq, r.col, r.sch, r.tbl);
  END LOOP;
END $$;`;
		await this.writeFile('/tmp/repair_seq_pitr.sql', sql);
		const res = await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${port} -U postgres -d podgres -v ON_ERROR_STOP=1 -f /tmp/repair_seq_pitr.sql"`);
		if (res.exitCode !== 0) {
			console.error(`[pitr] Sequence repair failed: ${res.stderr || res.stdout}`);
		}
	}

	private async handleRebuild(): Promise<Response> {
		const provisionConfig = await this.doState.storage.get<any>('provision_config');
		const isReplica = provisionConfig?.mode === 'replica';
		if (!isReplica) {
			return Response.json({ error: 'Rebuild only supported on replicas' }, { status: 400 });
		}

		const clientId = provisionConfig.clientId;
		const replicaId = provisionConfig.replicaId || clientId;
		console.log(`[rebuild] starting rebuild of replica ${replicaId} (client=${clientId})`);

		// Single-flight: DO events are serialized per instance, so check-then-set is
		// atomic — a concurrent /rebuild (double-claimed race) bails out here.
		if (await this.doState.storage.get<string>(PodgresSandboxBase.REBUILD_STATE_KEY) === 'rebuilding') {
			console.log(`[rebuild] ${replicaId} rebuild already in progress, skipping`);
			return Response.json({ ok: false, error: 'Rebuild already in progress' }, { status: 409 });
		}

		try {
			await this.doState.storage.put(PodgresSandboxBase.REBUILD_STATE_KEY, 'rebuilding');

			// 1. Stop the replicator sidecar (it may be applying stale state).
			try {
				await this.exec('pkill -f replicator 2>/dev/null || true');
			} catch { }
			await this.doState.storage.delete('replicator_proc_id');

			// 2. Stop PG so ensurePostgres takes the full restore path.
			const pgStop = await this.exec(`su - postgres -c "pg_ctl -D ${PGDATA} -m fast stop" 2>&1`).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
			console.log(`[rebuild] pg_ctl stop exit=${pgStop.exitCode} ${pgStop.stdout || pgStop.stderr || ''}`);

			// 3. Full restore path (restoreFromBackup → start → promote → replicator restart).
			// Replicas have no backup repo of their own — restore must read the PRIMARY's
			// backups, so pin restore_client_id (it may be stale/missing on old replicas).
			await this.doState.storage.put('restore_client_id', provisionConfig.primaryClientId || clientId);
			await this.ensurePostgres(clientId);

			// 4. Re-arm the D1 checkpoint to the RESTORED cluster's WAL position — NOT 0/0.
			// The fresh backup (taken just before rebuild) already contains every event up
			// to this LSN, so replaying queued events ≤ it would duplicate rows. Setting the
			// checkpoint here makes dedup skip what's already in the data and apply only
			// events newer than the restore point.
			try {
				const env = this.env as Env;
				const dbInst = createDb(env.DB);
				const lsnRow = await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -tAc 'SELECT pg_current_wal_lsn()'"`);
				const restoredLsn = (lsnRow.stdout || '').trim();
				if (restoredLsn) {
					await dbInst.update(replicaState)
						.set({ appliedLsn: restoredLsn, receivedLsn: restoredLsn, updatedAt: Math.floor(Date.now() / 1000) })
						.where(eq(replicaState.replicaId, replicaId));
					console.log(`[rebuild] D1 checkpoint armed to restored LSN ${restoredLsn} for ${replicaId}`);
				} else {
					console.error(`[rebuild] could not read restored LSN (stdout=${lsnRow.stdout})`);
				}
			} catch (err: any) {
				console.error(`[rebuild] D1 checkpoint re-arm failed (continuing): ${err.message}`);
			}

			// 4b. Hard invariant: NEVER mark a replica 'active' while its PG is still
			// in recovery (read-only). A read-only replica cannot apply wal-replay
			// INSERTs or the auto-create-DDL path (25006), so the queue stalls and
			// the replica silently diverges — while still serving stale reads. If the
			// restore+promote did not land, the rebuild FAILS loudly instead of
			// "healing" into read-only.
			const recoveryCheck = await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -tAc 'SELECT pg_is_in_recovery()'"`);
			if (recoveryCheck.stdout.trim() !== 'f') {
				throw new Error(`replica PG still in recovery after rebuild (pg_is_in_recovery=${recoveryCheck.stdout.trim()})`);
			}
			console.log('[rebuild] replica PG verified read-write (pg_is_in_recovery=f)');

			// 5. Terminal state — the DO (the only code that knows the outcome) writes
			// its own D1 status. The orchestrator may die at any point after this; the
			// row can no longer be stranded because the write already happened here.
			await this.markReplicaD1Status('active', replicaId);
			await this.doState.storage.put(PodgresSandboxBase.REBUILD_STATE_KEY, 'ok');

			console.log(`[rebuild] replica ${replicaId} rebuilt successfully`);
			return Response.json({ ok: true, replicaId, status: 'catchup' });
		} catch (err: any) {
			console.error(`[rebuild] failed for ${replicaId}: ${err.message}`);
			// Failure is retryable: D1 → 'broken', clear the marker so the next trigger
			// re-claims and re-fires (restore is idempotent).
			await this.markReplicaD1Status('broken', replicaId);
			await this.doState.storage.delete(PodgresSandboxBase.REBUILD_STATE_KEY);
			return Response.json({ ok: false, error: err.message }, { status: 500 });
		}
	}

	/**
	 * Terminal D1 status write for this replica — the DO owns its own state machine
	 * transitions (see REBUILD_STATE_KEY). Best-effort: if the write fails, the
	 * marker/boot-reconcile and re-claim paths are the backstops.
	 */
	private async markReplicaD1Status(status: 'active' | 'broken', replicaId: string): Promise<void> {
		try {
			const env = this.env as Env;
			const dbInst = createDb(env.DB);
			await dbInst.update(replicas)
				.set({ status, updatedAt: Math.floor(Date.now() / 1000) })
				.where(eq(replicas.replicaId, replicaId));
			console.log(`[rebuild] replica ${replicaId} D1 status -> ${status}`);
		} catch (err: any) {
			console.error(`[rebuild] D1 status write failed for ${replicaId} (${status}): ${err.message}`);
		}
	}

	/**
	 * Event-driven repair of stale rebuild state, run once per DO instance on the
	 * next interaction (no scheduler, no polling). Uses `rebuild_state`, which
	 * survives DO eviction, as the source of truth:
	 *
	 *   - marker 'rebuilding' → the previous rebuild died mid-flight; the replica
	 *     cannot be trusted, mark D1 'broken' (retryable by the next trigger).
	 *   - marker 'ok' + D1 row 'rebuilding' → rebuild completed but the terminal
	 *     D1 write was lost; re-apply 'active'.
	 *   - marker absent + D1 row 'rebuilding' → claim died before /rebuild ran;
	 *     deliberately untouched — this DO never rebuilt, so 'active' would be a
	 *     lie. The re-claim path re-fires a real rebuild.
	 */
	private async reconcileRebuildState(): Promise<void> {
		if (this.rebuildStateReconciled) return;
		this.rebuildStateReconciled = true;
		try {
			const provisionConfig = await this.doState.storage.get<any>('provision_config');
			if (provisionConfig?.mode !== 'replica') return;
			const replicaId = provisionConfig.replicaId || provisionConfig.clientId;
			if (!replicaId) return;

			const marker = await this.doState.storage.get<string>(PodgresSandboxBase.REBUILD_STATE_KEY);
			if (!marker) return;

			const env = this.env as Env;
			const dbInst = createDb(env.DB);
			const now = Math.floor(Date.now() / 1000);
			const row = await dbInst.select({ status: replicas.status })
				.from(replicas)
				.where(eq(replicas.replicaId, replicaId))
				.limit(1);

			if (marker === 'rebuilding') {
				await dbInst.update(replicas)
					.set({ status: 'broken', updatedAt: now })
					.where(eq(replicas.replicaId, replicaId));
				await this.doState.storage.delete(PodgresSandboxBase.REBUILD_STATE_KEY);
				console.log(`[rebuild] boot reconcile: ${replicaId} died mid-rebuild -> broken (retryable)`);
			} else if (marker === 'ok' && row[0]?.status === 'rebuilding') {
				await dbInst.update(replicas)
					.set({ status: 'active', updatedAt: now })
					.where(eq(replicas.replicaId, replicaId));
				console.log(`[rebuild] boot reconcile: ${replicaId} completed rebuild, D1 -> active`);
			}
		} catch (err: any) {
			console.error(`[rebuild] boot reconcile failed: ${err.message}`);
		}
	}

	private async handleDestroy(): Promise<Response> {
		try {
			const provisionConfig = await this.doState.storage.get<any>('provision_config');
			const clientId = provisionConfig?.clientId;
			const isReplica = provisionConfig?.mode === 'replica';
			if (clientId && !isReplica) {
				await this.setupPgBackRestConfig(clientId);
				const bp = await this.exec(`su postgres -c 'pgbackrest --stanza=podgres --type=full backup'`);
				if (bp.exitCode !== 0) {
					console.error(`[PodgresSandbox] destroy pgbackrest failed: ${bp.stderr || bp.stdout}`);
				}
			}
			await this.exec(`su - postgres -c "pg_ctl -D ${PGDATA} stop -m fast"`);
			await this.exec('pkill -f pgbouncer 2>/dev/null || true');
			await this.exec('pkill -f sql-bridge 2>/dev/null || true');
			await this.exec('pkill -f replicator 2>/dev/null || true');
		} catch {
			// Best-effort
		}

		// Record compute session before destroying
		const computeStartAt = await this.doState.storage.get<number>('compute_start_at');
		const result = await this.doState.storage.get<any>('provision_result');
		if (computeStartAt && result?.clientId) {
			try {
				await recordComputeSession(
					(this.env as Env).DB,
					result.clientId,
					this.tier,
					computeStartAt,
					Date.now(),
				);
			} catch (e: any) {
				console.error(`[PodgresSandbox] recordComputeSession failed: ${e.message}`);
			}
		}

		await this.doState.storage.deleteAlarm();
		await this.destroy();
		return Response.json({ status: 'destroyed' });
	}
}

// Tier stubs — each maps to a different container instance_type + DO namespace
export class PodgresSandboxFree extends PodgresSandboxBase {
	protected tier = 'free';
	sleepAfter = '30m';
}

export class PodgresSandboxStarter extends PodgresSandboxBase {
	protected tier = 'starter';
	sleepAfter = '30m';
}

export class PodgresSandboxPro extends PodgresSandboxBase {
	protected tier = 'pro';
	sleepAfter = '2h';
}

export class PodgresSandboxBusiness extends PodgresSandboxBase {
	protected tier = 'business';
	sleepAfter = '24h';
}

export class PodgresSandboxEnterprise extends PodgresSandboxBase {
	protected tier = 'enterprise';
	sleepAfter = 'never';
}
