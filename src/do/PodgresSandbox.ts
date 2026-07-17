import { Sandbox } from '@cloudflare/sandbox';
import type { DurableObjectState } from '@cloudflare/workers-types';
import type { Env, Region } from '../types';

const PGDATA = '/var/lib/postgresql/data';
const PG_PORT = 5433;

function generatePostgresConf(clientId: string): string {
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
		'shared_buffers = 256MB',
		"listen_addresses = '0.0.0.0'",
		"dynamic_shared_memory_type = 'mmap'",
		"unix_socket_directories = '/tmp'",
		'max_connections = 50',
	].join('\n');
}

export class PodgresSandbox extends Sandbox {
	private doState: DurableObjectState;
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
				await this.doState.storage.put('provision_config', { clientId, region });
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

			if (url.pathname === '/destroy' && request.method === 'POST') {
				return await this.handleDestroy();
			}

			if (url.pathname === '/query' && request.method === 'POST') {
				return await this.handleQuery(request);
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

	private async doProvision(clientId: string, region: Region): Promise<void> {
		const env = this.env as Env;

		try {
			console.log(`[PodgresSandbox] Provisioning client=${clientId} region=${region}`);

			// ── 1. WAL-G env + wrapper ──
			const walGEnv = [
				`export WALG_S3_PREFIX=s3://podgres-archive/clients/${clientId}`,
				'export WALG_COMPRESSION_METHOD=lz4',
				`export AWS_ACCESS_KEY_ID=${env.R2_ACCESS_KEY_ID}`,
				`export AWS_SECRET_ACCESS_KEY=${env.R2_SECRET_ACCESS_KEY}`,
				`export AWS_ENDPOINT_URL=https://${env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com`,
				'export AWS_REGION=auto',
				'export PGHOST=127.0.0.1',
				`export PGPORT=${PG_PORT}`,
				'export PGUSER=postgres',
				'export PGDATABASE=postgres',
			].join('\n');
			await this.writeFile('/etc/wal-g.env', walGEnv);

			const wrapper = `#!/bin/sh
. /etc/wal-g.env
exec /usr/local/bin/wal-g "$@"
`;
			await this.writeFile('/usr/local/bin/wal-g-wrapper.sh', wrapper);
			await this.exec('chmod +x /usr/local/bin/wal-g-wrapper.sh');

			// ── 2. First boot or cold start ──
			const versionCheck = await this.exec(`su - postgres -c "test -f ${PGDATA}/PG_VERSION && echo exists || echo missing"`);
			const isFirstBoot = versionCheck.stdout.trim() !== 'exists';

			if (isFirstBoot) {
				await this.exec(`su - postgres -c "initdb -D ${PGDATA}"`);
				await this.writeFile(`${PGDATA}/postgresql.conf`, generatePostgresConf(clientId));
				await this.exec(`chown postgres:postgres ${PGDATA}/postgresql.conf`);
			} else {
				await this.exec(`su - postgres -c "mkdir -p ${PGDATA}"`);
				await this.exec(`. /etc/wal-g.env && wal-g backup-fetch ${PGDATA} LATEST`);
				await this.writeFile(`${PGDATA}/postgresql.conf`, generatePostgresConf(clientId));
				await this.exec(`chown postgres:postgres ${PGDATA}/postgresql.conf`);
				await this.exec(`touch ${PGDATA}/recovery.signal`);
			}

			// ── 3. Start Postgres ──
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

			if (isFirstBoot) {
				await this.createQueryUser();
				const bp = await this.exec(`. /etc/wal-g.env && wal-g backup-push ${PGDATA} --verify 2>&1`);
				if (bp.exitCode !== 0) {
					console.error(`[PodgresSandbox] wal-g backup-push failed: ${bp.stderr || bp.stdout}`);
				} else {
					console.log(`[PodgresSandbox] wal-g backup-push ok: ${bp.stdout?.slice(0, 200)}`);
				}
			} else {
				for (let i = 0; i < 60; i++) {
					const ready = await this.exec(`su - postgres -c "pg_isready -h 127.0.0.1 -p ${PG_PORT} -q && echo ready || echo waiting"`);
					if (ready.stdout.trim() === 'ready') break;
					await new Promise((r) => setTimeout(r, 1000));
				}
			}

			// ── 4. Start PgBouncer ──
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

			const result = {
				clientId,
				region,
				status: 'active',
				user,
				type: 'http-query',
				note: 'Direct psql access requires cloudflared or Spectrum. Use POST /query for SQL.',
			};

			await this.doState.storage.put('provision_result', result);
			console.log(`[PodgresSandbox] Provisioned ${clientId}`);
		} catch (err: any) {
			console.error(`[PodgresSandbox] Provisioning failed for ${clientId}:`, err.message);
			await this.doState.storage.put('provision_result', { status: 'failed', error: err.message });
		}
	}

	private async handleQuery(request: Request): Promise<Response> {
		const result = await this.doState.storage.get<any>('provision_result');
		if (!result) return Response.json({ error: 'Not provisioned' }, { status: 400 });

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
			const bp = await this.exec('. /etc/wal-g.env && wal-g backup-push ' + PGDATA + ' --verify 2>&1');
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
