import { Sandbox } from '@cloudflare/sandbox';
import type { DurableObjectState } from '@cloudflare/workers-types';
import type { Env, Region, Tier } from '../types';
import { TIERS } from '../types';
import { classifyQuery, writeQueryMetric } from '../metrics';
import { recordUsageDirect, getUsageSummary, recordComputeSession, canRunQuery, recordStorageUsage } from '../billing';

const WS_BRIDGE_PORT = 5434;

const PGDATA = '/var/lib/postgresql/data';
const PG_PORT = 5433;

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

function generatePostgresConf(clientId: string, cfg: TunedConfig): string {
	return [
		`data_directory = '${PGDATA}'`,
		`port = ${PG_PORT}`,
		'wal_level = replica',
		'archive_mode = on',
		"archive_command = 'pgbackrest --stanza=podgres archive-push %p'",
		'archive_timeout = 60',
		"restore_command = 'pgbackrest --stanza=podgres archive-get %f %p'",
		'max_wal_senders = 10',
		'wal_keep_size = 1024',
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

	constructor(state: DurableObjectState, env: Env) {
		super(state as any, env);
		this.doState = state;
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		try {
			if (url.pathname === '/provision' && request.method === 'POST') {
				const { clientId, region } = (await request.json()) as { clientId: string; region: Region };
				await this.doState.storage.put('provision_config', { clientId, region, tier: this.tier });
				this.doState.waitUntil(this.doProvision(clientId, region));
				return Response.json({ status: 'provisioning' });
			}

			if (url.pathname === '/status') {
				const info = await this.doState.storage.get<any>('provision_result');
				if (info) return Response.json(info);
				const config = await this.doState.storage.get<any>('provision_config');
				if (config) return Response.json({ status: 'provisioning', clientId: config.clientId });
				return Response.json({ status: 'unknown' });
			}

			if (url.pathname === '/stop' && request.method === 'POST') {
				const clientId = (await this.doState.storage.get<any>('provision_config'))?.clientId;
				if (clientId) await this.setupPgBackRestConfig(clientId);
				await this.exec(`pgbackrest --stanza=podgres --type=diff backup`).catch(() => { });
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

		if (url.pathname === '/auth' && request.method === 'GET') {
			const authErr = await this.validateRequestKey(request);
			if (authErr) return authErr;
			return Response.json({ ok: true });
		}

		if (url.pathname === '/health') {
			const info = await this.doState.storage.get<any>('provision_result');
			if (!info) return Response.json({ status: 'starting' });

			// Verify PG is actually read-write (not stuck in recovery)
			try {
				const inRecovery = await this.exec(`su - postgres -c "pg_isready -h 127.0.0.1 -p ${PG_PORT} -q && echo ready || echo waiting"`);
				if (inRecovery.stdout.trim() !== 'ready') {
					return Response.json({ status: 'degraded', reason: 'pg_not_ready', clientId: info.clientId });
				}
				const rwCheck = await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -tAc 'SELECT pg_is_in_recovery()' 2>/dev/null"`);
				if (rwCheck.stdout.trim() === 't') {
					return Response.json({ status: 'degraded', reason: 'in_recovery', clientId: info.clientId });
				}
			} catch {
				// If we can't check, return healthy based on storage
			}
			return Response.json({ status: 'healthy', clientId: info.clientId });
		}

		return await super.fetch(request);
		} catch (err: any) {
			return Response.json({ error: err.message }, { status: 500 });
		}
	}

	private async createQueryUser(password: string): Promise<{ user: string; password: string }> {
		const user = 'podgres';
		const sql = `CREATE USER ${user} WITH SUPERUSER PASSWORD '${password}';\nCREATE DATABASE ${user} OWNER ${user};\nGRANT ALL PRIVILEGES ON DATABASE ${user} TO ${user};\nALTER USER ${user} SET search_path TO public, pg_stat_statements_schema;\n`;
		await this.writeFile('/tmp/init.sql', sql);
		await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -f /tmp/init.sql"`);
		await this.writeFile('/etc/pgbouncer/userlist.txt', `"${user}" "${password}"`);
		return { user, password };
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
			'process-max=2',
			'start-fast=y',
			'delta=y',
			'repo1-bundle=y',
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
			'process-max=2',
			'archive-async=y',
			'spool-path=/var/spool/pgbackrest',
			'',
			'[global:archive-get]',
			'process-max=2',
			'archive-async=y',
			'spool-path=/var/spool/pgbackrest',
		].join('\n');

		await this.writeFile('/etc/pgbackrest/pgbackrest.conf', config);
		await this.exec('chown postgres:postgres /etc/pgbackrest/pgbackrest.conf && chmod 600 /etc/pgbackrest/pgbackrest.conf');
	}

	private async doProvision(clientId: string, region: Region): Promise<void> {
		const env = this.env as Env;

		try {
			console.log(`[PodgresSandbox] Provisioning client=${clientId} region=${region} tier=${this.tier}`);
			await this.doState.storage.put('compute_start_at', Date.now());

			const resources = await detectResources((cmd) => this.exec(cmd));
			const tierInfo = TIERS[this.tier as Tier] || TIERS.free;
			this.tuneConfig = calcConfig(resources.cpuCount, tierInfo.ramMB, this.tier);
			await this.doState.storage.put('tune_config', this.tuneConfig);
			console.log(`[PodgresSandbox] Auto-tuned: ${JSON.stringify({ cpu: resources.cpuCount, memMB: tierInfo.ramMB, ...this.tuneConfig })}`);

			await this.setupPgBackRestConfig(clientId);

			// Check for existing backups
			let hasBackup = false;
			try {
				const backupInfo = await this.exec(`pgbackrest --stanza=podgres info --output=json`);
				if (backupInfo.exitCode === 0) {
					const info = JSON.parse(backupInfo.stdout);
					hasBackup = info.length > 0 && info[0].backup && info[0].backup.length > 0;
				}
			} catch {
				// Ignore errors checking backup info
			}
			console.log(`[PodgresSandbox] client=${clientId} hasBackup=${hasBackup}`);

			if (hasBackup) {
				// pgBackRest delta restore (only downloads changed files)
				await this.exec(`su - postgres -c "mkdir -p ${PGDATA}"`);
				await this.exec(`pgbackrest --stanza=podgres --delta restore`);
				await this.writeFile(`${PGDATA}/postgresql.conf`, generatePostgresConf(clientId, this.tuneConfig));
				await this.exec(`chown -R postgres:postgres ${PGDATA}`);
				await this.exec(`touch ${PGDATA}/recovery.signal`);
			} else {
				await this.exec(`su - postgres -c "initdb -D ${PGDATA}"`);
				await this.writeFile(`${PGDATA}/postgresql.conf`, generatePostgresConf(clientId, this.tuneConfig));
				await this.exec(`chown postgres:postgres ${PGDATA}/postgresql.conf`);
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
			const dbPassword = this.generateRandomPassword();

			if (!hasBackup) {
				await this.createQueryUser(dbPassword);
				await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -c 'CREATE SCHEMA IF NOT EXISTS pg_stat_statements_schema; CREATE EXTENSION IF NOT EXISTS pg_stat_statements SCHEMA pg_stat_statements_schema;'"`);

				// Create stanza (must be done before first backup)
				const stanzaResult = await this.exec(`pgbackrest --stanza=podgres stanza-create`);
				if (stanzaResult.exitCode !== 0) {
					console.error(`[PodgresSandbox] stanza-create failed: ${stanzaResult.stderr || stanzaResult.stdout}`);
				} else {
					console.log(`[PodgresSandbox] stanza-create ok`);
				}
				// stanza-create runs as root — fix ownership so postgres archiver can read
				await this.exec('chown -R postgres:postgres /var/lib/pgbackrest /var/log/pgbackrest /var/spool/pgbackrest');

				const bp = await this.exec(`pgbackrest --stanza=podgres --type=full backup`);
				if (bp.exitCode !== 0) {
					backupError = (bp.stderr || bp.stdout || 'unknown error').trim();
					console.error(`[PodgresSandbox] pgbackrest backup failed: ${backupError}`);
					// Dump PG log for debugging archive_command failures
					const pgLog = await this.exec('tail -30 /tmp/pg.log 2>/dev/null || echo "no pg log"');
					console.error(`[PodgresSandbox] pg.log: ${pgLog.stdout?.trim()}`);
				} else {
					console.log(`[PodgresSandbox] pgbackrest backup ok: ${bp.stdout?.slice(0, 200)}`);
					await this.doState.storage.put('has_backup', true);
				}
			} else {
				for (let i = 0; i < 60; i++) {
					const ready = await this.exec(`su - postgres -c "pg_isready -h 127.0.0.1 -p ${PG_PORT} -q && echo ready || echo waiting"`);
					if (ready.stdout.trim() === 'ready') break;
					await new Promise((r) => setTimeout(r, 1000));
				}
			}

			await this.exec('id -u pgbouncer &>/dev/null || useradd -r -s /bin/false pgbouncer');
			await this.exec('rm -f /tmp/.s.PGSQL.5432 /tmp/.s.PGSQL.5432.lock');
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

			const user = 'podgres';
			const initialKeyHash = await sha256Hex(initialKey);
			const initialKeyId = `k_${initialKeyHash.slice(0, 8)}`;
			const storedKeys: Record<string, ApiKeyEntry> = {};
			storedKeys[initialKeyId] = { keyId: initialKeyId, keyHash: initialKeyHash, name: 'default', createdAt: Date.now() };
			await this.doState.storage.put('api_keys', storedKeys);

			// Construct connection string
			const workerUrl = (env as any).WORKER_URL || 'podgres.lawalqozim.workers.dev';
			const connectionString = `postgres://${user}:${initialKey}@${workerUrl}/${clientId}`;

			const result: Record<string, any> = {
				clientId,
				region,
				tier: this.tier,
				status: 'active',
				apiKey: initialKey,
				dbPassword,
				user,
				connectionString,
				hostname: workerUrl,
				type: 'http-query',
				note: 'Save this API key — it will not be shown again.',
			};
			if (backupError) result.backupWarning = backupError;

			await this.doState.storage.put('provision_result', result);
			console.log(`[PodgresSandbox] Provisioned ${clientId} (tier=${this.tier})`);

			this.doState.waitUntil(this.ensureWSBridge(clientId).catch((e) =>
				console.error(`[PodgresSandbox] ws bridge start failed: ${e.message}`),
			));
		} catch (err: any) {
			console.error(`[PodgresSandbox] Provisioning failed for ${clientId}:`, err.message);
			await this.doState.storage.put('provision_result', { status: 'failed', error: err.message });
		}
	}

	private async restoreFromBackup(clientId: string): Promise<void> {
		// Try pgBackRest first
		try {
			await this.setupPgBackRestConfig(clientId);
			const pgbrInfo = await this.exec(`pgbackrest --stanza=podgres info --output=json`);
			if (pgbrInfo.exitCode === 0) {
				const info = JSON.parse(pgbrInfo.stdout);
				if (info.length > 0 && info[0].backup && info[0].backup.length > 0) {
					console.log(`[PodgresSandbox] Restoring from pgBackRest backup`);
					await this.exec(`pgbackrest --stanza=podgres --delta restore`);
					return;
				}
			}
		} catch (e: any) {
			console.log(`[PodgresSandbox] pgBackRest restore failed: ${e.message}`);
		}

		// Fallback to WAL-G (legacy)
		const env = this.env as Env;
		const hasWalgBackup = (await env.ARCHIVE.list({
			prefix: `clients/${clientId}/basebackups_005/`,
			limit: 1
		})).objects.length > 0;

		if (hasWalgBackup) {
			console.log(`[PodgresSandbox] Falling back to WAL-G for legacy backup`);
			// Write WAL-G config
			const walGEnv = [
				`export WALG_S3_PREFIX=s3://podgres-archive/clients/${clientId}`,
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
			await this.exec(`pgbackrest --stanza=podgres stanza-create`).catch(() => { });
			await this.exec(`pgbackrest --stanza=podgres --type=full backup`).catch(() => { });

			return;
		}

		throw new Error('No backup available for restore');
	}

	private async ensurePostgres(clientId: string): Promise<void> {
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
			await this.writeFile(`${PGDATA}/postgresql.conf`, generatePostgresConf(clientId, tuneCfg));
			await this.exec(`chown -R postgres:postgres ${PGDATA}`);
			await this.exec(`touch ${PGDATA}/recovery.signal`);

			const pgStart = await this.exec(`su - postgres -c "pg_ctl -D ${PGDATA} -l /tmp/pg.log -o '-p ${PG_PORT} -k /tmp' start"`);
			if (pgStart.exitCode !== 0) throw new Error(`pg_ctl restore failed`);

			await this.ensureWSBridge(clientId).catch((e) =>
				console.error(`[PodgresSandbox] ws bridge restore failed: ${e.message}`),
			);

			console.log(`[PodgresSandbox] Postgres restored from backup (tier=${this.tier})`);
		}

		// Wait for PG to accept connections + recovery to complete
		// Industrial: wait up to 120s, then force promote if still stuck
		if (justRestored) {
			const MAX_RECOVERY_SECONDS = 120;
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
		}

		await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -c 'CREATE SCHEMA IF NOT EXISTS pg_stat_statements_schema; CREATE EXTENSION IF NOT EXISTS pg_stat_statements SCHEMA pg_stat_statements_schema;'"`);

		const result = await this.doState.storage.get<any>('provision_result');
		await this.writeFile('/etc/pgbouncer/userlist.txt', `"${result?.user || 'podgres'}" "${this.getDbPassword(result)}"`);

		await this.exec('id -u pgbouncer &>/dev/null || useradd -r -s /bin/false pgbouncer');
		await this.exec('rm -f /tmp/.s.PGSQL.5432 /tmp/.s.PGSQL.5432.lock');
		const bd = await this.exec('pgbouncer -d /etc/pgbouncer/pgbouncer.ini 2>/tmp/bouncer.log');
		if (bd.exitCode !== 0) {
			const bLog = await this.exec('cat /tmp/bouncer.log');
			console.error(`[PodgresSandbox] pgbouncer restore failed (exit=${bd.exitCode}): ${bLog.stdout || bd.stderr}`);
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
		const list = Object.values(storedKeys).map((e) => ({ keyId: e.keyId, name: e.name, createdAt: e.createdAt }));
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

	private async refreshPgStatStatements(clientId: string, db: string): Promise<void> {
		try {
			const file = JSON.stringify({ sql: "SELECT queryid, query, calls, round(mean_exec_time::numeric, 2) AS mean_ms, round(total_exec_time::numeric, 2) AS total_ms, rows, round(shared_blks_hit::numeric / nullif(shared_blks_hit + shared_blks_read, 0) * 100, 1) AS cache_hit_pct, round(min_exec_time::numeric, 2) AS min_ms, round(max_exec_time::numeric, 2) AS max_ms FROM pg_stat_statements_schema.pg_stat_statements ORDER BY mean_exec_time DESC LIMIT 25", params: [] });
			const path = '/tmp/pg_stat_metrics.json';
			await this.writeFile(path, file);
			const res = await this.exec(`/usr/local/bin/sql-bridge -file ${path} -db ${db} -timeout 10`);
			if (res.exitCode !== 0) return;
			const data = JSON.parse(res.stdout.trim());
			const env = this.env as Env;
			await env.ARCHIVE.put(`clients/${clientId}/pg_stat_cache.json`, JSON.stringify({ rows: data.rows ?? [], collectedAt: Date.now() }));
		} catch {
			// best-effort
		}
	}

	private getDbPassword(result: any): string {
		return result.dbPassword || result.apiKey || '';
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
			await this.exec('rm -f /tmp/.s.PGSQL.5432 /tmp/.s.PGSQL.5432.lock');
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

	private async handleQuery(request: Request): Promise<Response> {
		const result = await this.doState.storage.get<any>('provision_result');
		if (!result) return Response.json({ error: 'Not provisioned' }, { status: 400 });

		const clientId = result.clientId as string;
		await this.ensurePostgres(clientId);

		// Check balance before executing query
		try {
			const check = await canRunQuery((this.env as Env).DB, clientId, this.tier);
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

		let bridgeStart = 0;
		try {
			const queryFile = JSON.stringify({ sql, params: params ?? [] });
			await this.writeFile('/tmp/podgres_query.json', queryFile);

			bridgeStart = performance.now();
			const res = await this.exec(`/usr/local/bin/sql-bridge -file /tmp/podgres_query.json -db ${db} -timeout 30`);
			const durationMs = Math.round(performance.now() - bridgeStart);

			if (res.exitCode !== 0) {
				writeQueryMetric(this.env as any, clientId, this.tier, 'error', durationMs, 0, sql);
				this.doState.waitUntil(
					recordUsageDirect((this.env as Env).DB, clientId, this.tier, durationMs, 'error', 0)
				);
				return Response.json({ error: res.stderr || 'Query failed' }, { status: 400 });
			}

			const parsed = JSON.parse(res.stdout.trim());
			const rowCount = parsed.rowCount ?? parsed.rows?.length ?? 0;
			writeQueryMetric(this.env as any, clientId, this.tier, queryType, durationMs, rowCount, sql);
			this.doState.waitUntil(
				recordUsageDirect((this.env as Env).DB, clientId, this.tier, durationMs, queryType, rowCount)
			);

			// Track storage on write queries (every write may change data size)
			if (queryType === 'write' || queryType === 'multi') {
				this.measureAndRecordStorage(clientId, db);
			}

			this.doState.waitUntil(
				(this.env as Env).PG_STAT_QUEUE.send({ clientId, db, tier: this.tier })
			);

			return Response.json(parsed);
		} catch (err: any) {
			const durationMs = Math.round(performance.now() - bridgeStart);
			writeQueryMetric(this.env as any, clientId, this.tier, 'error', durationMs, 0, sql);
			this.doState.waitUntil(
				recordUsageDirect((this.env as Env).DB, clientId, this.tier, durationMs, 'error', 0)
			);
			return Response.json({ error: err.message }, { status: 500 });
		}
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

	private async handleUsage(request: Request): Promise<Response> {
		const result = await this.doState.storage.get<any>('provision_result');
		if (!result) return Response.json({ error: 'Not provisioned' }, { status: 400 });

		const url = new URL(request.url);
		const hours = parseInt(url.searchParams.get('hours') || '24');

		const db = (this.env as Env).DB;
		const summary = await getUsageSummary(db, result.clientId);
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

		await this.exec(`rm -f '${tmpPath}'`).catch(() => {});

		return Response.json({
			name,
			sizeMB,
			r2Key,
			masked: mask?.map((m) => `${m.table}(${m.columns.join(',')})`) || [],
		});
	}

	private async handleDestroy(): Promise<Response> {
		try {
			const clientId = (await this.doState.storage.get<any>('provision_config'))?.clientId;
			if (clientId) await this.setupPgBackRestConfig(clientId);
			const bp = await this.exec(`pgbackrest --stanza=podgres --type=diff backup`);
			if (bp.exitCode !== 0) {
				console.error(`[PodgresSandbox] destroy pgbackrest failed: ${bp.stderr || bp.stdout}`);
			}
			await this.exec(`su - postgres -c "pg_ctl -D ${PGDATA} stop -m fast"`);
			await this.exec('pkill -f pgbouncer 2>/dev/null || true');
			await this.exec('pkill -f sql-bridge 2>/dev/null || true');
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
