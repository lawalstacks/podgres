import { Sandbox } from '@cloudflare/sandbox';
import type { DurableObjectState } from '@cloudflare/workers-types';
import type { Env, Region, Tier } from '../types';
import { TIERS } from '../types';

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
		"archive_command = '/usr/local/bin/wal-g-wrapper.sh wal-push %p'",
		'archive_timeout = 60',
		"restore_command = '/usr/local/bin/wal-g-wrapper.sh wal-fetch %f %p'",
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
				if (clientId) await this.setupWalGEnv(clientId);
				await this.exec(`. /etc/wal-g.env && PGHOST=127.0.0.1 PGPORT=${PG_PORT} PGUSER=postgres timeout 30 wal-g backup-push ${PGDATA} --verify 2>&1`).catch(() => {});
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

			if (url.pathname === '/health') {
				const info = await this.doState.storage.get<any>('provision_result');
				return Response.json({ status: info ? 'healthy' : 'starting' });
			}

			return await super.fetch(request);
		} catch (err: any) {
			return Response.json({ error: err.message }, { status: 500 });
		}
	}

	private async createQueryUser(): Promise<{ user: string; password: string }> {
		const user = 'podgres';
		const pass = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
		const sql = `CREATE USER ${user} WITH PASSWORD '${pass}';\nCREATE DATABASE ${user} OWNER ${user};\nGRANT ALL PRIVILEGES ON DATABASE ${user} TO ${user};\n`;
		await this.writeFile('/tmp/init.sql', sql);
		await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -f /tmp/init.sql"`);
		await this.writeFile('/etc/pgbouncer/userlist.txt', `"${user}" "${pass}"`);
		return { user, password: pass };
	}

	private async setupWalGEnv(clientId: string): Promise<void> {
		const env = this.env as Env;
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
	}

	private async doProvision(clientId: string, region: Region): Promise<void> {
		const env = this.env as Env;

		try {
			console.log(`[PodgresSandbox] Provisioning client=${clientId} region=${region} tier=${this.tier}`);

			const resources = await detectResources((cmd) => this.exec(cmd));
			const tierInfo = TIERS[this.tier as Tier] || TIERS.free;
			this.tuneConfig = calcConfig(resources.cpuCount, tierInfo.ramMB, this.tier);
			await this.doState.storage.put('tune_config', this.tuneConfig);
			console.log(`[PodgresSandbox] Auto-tuned: ${JSON.stringify({ cpu: resources.cpuCount, memMB: tierInfo.ramMB, ...this.tuneConfig })}`);

			await this.setupWalGEnv(clientId);

			const backupList = await env.ARCHIVE.list({ prefix: `clients/${clientId}/basebackups_005/`, limit: 1 });
			const hasBackup = backupList.objects.length > 0;
			console.log(`[PodgresSandbox] client=${clientId} hasBackup=${hasBackup}`);

			if (hasBackup) {
				await this.exec(`su - postgres -c "mkdir -p ${PGDATA}"`);
				await this.exec(`. /etc/wal-g.env && wal-g backup-fetch ${PGDATA} LATEST`);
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
			if (!hasBackup) {
				await this.createQueryUser();
				await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -c 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements;'"`);
				await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d template1 -c 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements;'"`);
				const bp = await this.exec(
					`. /etc/wal-g.env && PGHOST=127.0.0.1 PGPORT=${PG_PORT} PGUSER=postgres timeout 30 wal-g backup-push ${PGDATA} --verify 2>&1`
				);
				if (bp.exitCode !== 0) {
					backupError = (bp.stderr || bp.stdout || 'unknown error').trim();
					console.error(`[PodgresSandbox] wal-g backup-push failed: ${backupError}`);
				} else {
					console.log(`[PodgresSandbox] wal-g backup-push ok: ${bp.stdout?.slice(0, 200)}`);
					await this.doState.storage.put('has_backup', true);
				}
			} else {
				for (let i = 0; i < 60; i++) {
					const ready = await this.exec(`su - postgres -c "pg_isready -h 127.0.0.1 -p ${PG_PORT} -q && echo ready || echo waiting"`);
					if (ready.stdout.trim() === 'ready') break;
					await new Promise((r) => setTimeout(r, 1000));
				}
			}

			const bd = await this.exec('pgbouncer -d /etc/pgbouncer/pgbouncer.ini 2>/tmp/bouncer.log; echo EXIT=$?');
			console.log(`[PodgresSandbox] pgbouncer exit=${bd.exitCode} stdout=${bd.stdout} stderr=${bd.stderr}`);
			if (bd.exitCode !== 0) {
				const bLog = await this.exec('cat /tmp/bouncer.log');
				throw new Error(`pgbouncer failed: ${bLog.stdout || bd.stderr}`);
			}
			for (let i = 0; i < 10; i++) {
				const ready = await this.exec(`ss -tlnp | grep -q ':5432 ' && echo ready || echo waiting`);
				if (ready.stdout.trim() === 'ready') break;
				await new Promise((r) => setTimeout(r, 1000));
			}

			const user = 'podgres';

			const bytes = new Uint8Array(32);
			crypto.getRandomValues(bytes);
			const base64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
			const initialKey = `pod_v1_${base64}`;
			const initialKeyHash = await sha256Hex(initialKey);
			const initialKeyId = `k_${initialKeyHash.slice(0, 8)}`;
			const storedKeys: Record<string, ApiKeyEntry> = {};
			storedKeys[initialKeyId] = { keyId: initialKeyId, keyHash: initialKeyHash, name: 'default', createdAt: Date.now() };
			await this.doState.storage.put('api_keys', storedKeys);

			const result: Record<string, any> = {
				clientId,
				region,
				tier: this.tier,
				status: 'active',
				apiKey: initialKey,
				user,
				type: 'http-query',
				note: 'Save this API key — it will not be shown again.',
			};
			if (backupError) result.backupWarning = backupError;

			await this.doState.storage.put('provision_result', result);
			console.log(`[PodgresSandbox] Provisioned ${clientId} (tier=${this.tier})`);
		} catch (err: any) {
			console.error(`[PodgresSandbox] Provisioning failed for ${clientId}:`, err.message);
			await this.doState.storage.put('provision_result', { status: 'failed', error: err.message });
		}
	}

	private async ensurePostgres(clientId: string): Promise<void> {
		const pgCheck = await this.exec(`su - postgres -c "pg_isready -h 127.0.0.1 -p ${PG_PORT} -q && echo ready || echo not_ready"`);
		if (pgCheck.stdout.trim() === 'ready') return;

		console.log(`[PodgresSandbox] Postgres not running, restoring from backup...`);
		const hasBackup = (await this.doState.storage.get<boolean>('has_backup')) ?? false;
		if (!hasBackup) throw new Error('No backup available for restore');

		const storedTuneConfig = await this.doState.storage.get<TunedConfig>('tune_config');
		const tuneCfg = storedTuneConfig || calcConfig(1, 4096, this.tier);

		await this.setupWalGEnv(clientId);
		await this.exec(`su - postgres -c "mkdir -p ${PGDATA}"`);
		await this.exec(`. /etc/wal-g.env && wal-g backup-fetch ${PGDATA} LATEST`);
		await this.writeFile(`${PGDATA}/postgresql.conf`, generatePostgresConf(clientId, tuneCfg));
		await this.exec(`chown -R postgres:postgres ${PGDATA}`);
		await this.exec(`touch ${PGDATA}/recovery.signal`);

		const pgStart = await this.exec(`su - postgres -c "pg_ctl -D ${PGDATA} -l /tmp/pg.log -o '-p ${PG_PORT} -k /tmp' start"`);
		if (pgStart.exitCode !== 0) throw new Error(`pg_ctl restore failed`);

		for (let i = 0; i < 60; i++) {
			const ready = await this.exec(`su - postgres -c "pg_isready -h 127.0.0.1 -p ${PG_PORT} -q && echo ready || echo waiting"`);
			if (ready.stdout.trim() === 'ready') break;
			await new Promise((r) => setTimeout(r, 1000));
		}

		await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d podgres -c 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements;'"`);
		await this.exec(`su - postgres -c "psql -h 127.0.0.1 -p ${PG_PORT} -U postgres -d template1 -c 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements;'"`);

		const bd = await this.exec('pgbouncer -d /etc/pgbouncer/pgbouncer.ini 2>/tmp/bouncer.log; echo EXIT=$?');
		if (bd.exitCode !== 0) {
			const bLog = await this.exec('cat /tmp/bouncer.log');
			console.error(`[PodgresSandbox] pgbouncer restore failed: ${bLog.stdout || bd.stderr}`);
		}

		console.log(`[PodgresSandbox] Postgres restored from backup (tier=${this.tier})`);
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

	private async handleQuery(request: Request): Promise<Response> {
		const result = await this.doState.storage.get<any>('provision_result');
		if (!result) return Response.json({ error: 'Not provisioned' }, { status: 400 });

		const clientId = result.clientId as string;
		await this.ensurePostgres(clientId);

		const { sql, params } = await request.json() as { sql: string; params?: any[] };
		if (!sql) return Response.json({ error: 'sql is required' }, { status: 400 });

		const db = result.user || 'podgres';

		try {
			const queryFile = JSON.stringify({ sql, params: params ?? [] });
			await this.writeFile('/tmp/podgres_query.json', queryFile);

			const res = await this.exec(`/usr/local/bin/sql-bridge -file /tmp/podgres_query.json -db ${db} -timeout 30`);
			if (res.exitCode !== 0) {
				return Response.json({ error: res.stderr || 'Query failed' }, { status: 400 });
			}

			const parsed = JSON.parse(res.stdout.trim());
			return Response.json(parsed);
		} catch (err: any) {
			return Response.json({ error: err.message }, { status: 500 });
		}
	}

	private async handleDestroy(): Promise<Response> {
		try {
			const bp = await this.exec(`. /etc/wal-g.env && PGHOST=127.0.0.1 PGPORT=${PG_PORT} PGUSER=postgres timeout 30 wal-g backup-push ${PGDATA} --verify 2>&1`);
			if (bp.exitCode !== 0) {
				console.error(`[PodgresSandbox] destroy wal-g failed: ${bp.stderr || bp.stdout}`);
			}
			await this.exec(`su - postgres -c "pg_ctl -D ${PGDATA} stop -m fast"`);
			await this.exec('pkill -f pgbouncer 2>/dev/null || true');
		} catch {
			// Best-effort
		}

		await this.destroy();
		return Response.json({ status: 'destroyed' });
	}
}

// Tier stubs — each maps to a different container instance_type + DO namespace
export class PodgresSandboxFree extends PodgresSandboxBase {
	protected tier = 'free';
	sleepAfter = '5m';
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
