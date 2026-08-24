import { mkdir, writeFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createServer } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { fromNodeSocket } from 'pg-gateway/node';
import type { PodgresConfig } from '../lib/config.js';
import { loadExtensions } from '../lib/extensions.js';
import { wakeDatabase } from '../lib/wake.js';

/**
 * Dev Command — Local Development Server
 *
 * PURPOSE: Run a local Postgres-compatible server via PGlite WASM, serving
 * branch data on localhost:5432 (auto-incrementing port on EADDRINUSE).
 *
 * ARCHITECTURE:
 * 1. Download branch SQL dump from cloud (R2 via Worker GET endpoint)
 * 2. Save to ~/.podgres/branches/{branch}/dump.sql
 * 3. Boot PGlite WASM instance with 256MB initial memory
 * 4. Restore via chunked execution (5MB chunks, line-bounded)
 * 5. Start pg-gateway TCP server on localhost:5432
 * 6. Client connects via standard Postgres protocol (psql, Prisma, etc.)
 *
 * WASM RESTORE:
 * - 45MB SQL dumps can overflow WASM memory
 * - Solution: split into 5MB chunks, execute sequentially
 * - Each chunk split on newline boundaries (no mid-statement breaks)
 * - 256MB initial memory prevents OOM for large datasets
 *
 * PORT HANDLING:
 * - Tries 5432 first, then 5433-5450 on EADDRINUSE
 * - Logs actual port in connection string for client config
 *
 * CLEANUP:
 * - CHECKPOINT before db.close() ensures WAL flush
 * - 200ms delay before process.exit(0) for disk write completion
 *
 * FLAGS:
 * --branch <name> → Start dev server for branch
 * --reuse         → Skip re-download, use existing local PGDATA
 * --list          → List all local branches
 * --delete <name> → Delete local branch data
 * --mask <role>   → Override Postgres role (default: postgres)
 * --pitr <ts>     → Restore to timestamp (ISO 8601, e.g., 2026-08-06T18:57:00Z)
 */
const BRANCHES_DIR = join(homedir(), '.podgres', 'branches');

export interface DevOpts {
	branch?: string;
	mask?: string;
	list?: boolean;
	delete?: string;
	reuse?: boolean;
	pitr?: string;
}

export interface DevResult {
	action: 'started' | 'listed' | 'deleted' | 'error';
	branch?: string;
	connectionString?: string;
	branches?: string[];
	message?: string;
}

export async function dev(config: PodgresConfig, opts: DevOpts): Promise<DevResult> {
	if (opts.list) return listBranches();
	if (opts.delete) return deleteBranch(opts.delete);
	if (!opts.branch) return { action: 'error', message: ' --branch <name> is required' };

	// PITR mode: restore to timestamp before starting dev server
	if (opts.pitr) {
		return startBranchWithPitr(config, opts.branch, opts.pitr, opts.mask);
	}

	return startBranch(config, opts.branch, opts.mask, opts.reuse);
}

async function listBranches(): Promise<DevResult> {
	try {
		await mkdir(BRANCHES_DIR, { recursive: true });
		const entries = await readdir(BRANCHES_DIR);
		const branches: string[] = [];
		for (const e of entries) {
			const s = await stat(join(BRANCHES_DIR, e)).catch(() => null);
			if (s?.isDirectory()) branches.push(e);
		}
		return { action: 'listed', branches };
	} catch {
		return { action: 'listed', branches: [] };
	}
}

async function deleteBranch(name: string): Promise<DevResult> {
	const dir = join(BRANCHES_DIR, name);
	try {
		await stat(dir);
		await rm(dir, { recursive: true, force: true });
		return { action: 'deleted', branch: name, message: `Deleted branch '${name}'` };
	} catch {
		return { action: 'error', message: `Branch '${name}' not found` };
	}
}

async function startBranch(
	config: PodgresConfig,
	name: string,
	maskStr?: string,
	reuse?: boolean,
): Promise<DevResult> {
	const branchDir = join(BRANCHES_DIR, name);

	// Check if branch already exists locally
	if (reuse) {
		try {
			await stat(join(branchDir, 'PGDATA'));
			console.log(`\x1b[36m[podgres]\x1b[0m Branch '${name}' already exists locally, reusing`);
			return bootLocal(branchDir, name);
		} catch {
			// Branch doesn't exist, proceed with download
		}
	}

	// Parse mask flag: "users:email,phone" → [{ table: "users", columns: ["email", "phone"] }]
	const mask = maskStr ? parseMask(maskStr) : undefined;

	// Resolve Worker URL from connection string
	const workerUrl = resolveWorkerUrl(config);

	console.log(`\x1b[36m[podgres]\x1b[0m Connecting to ${workerUrl}...`);

	// Wake cold worker before branch operations
	await wakeDatabase(config.url!);

	// Call Worker API
	const url = `${workerUrl}/v1/databases/${config.databaseId}/branches`;
	const headers: Record<string, string> = { 'Content-Type': 'application/json' };
	if (config.apiKey) headers['Authorization'] = `Bearer ${config.apiKey}`;

	const createRes = await fetch(url, {
		method: 'POST',
		headers,
		body: JSON.stringify({ name, mask }),
	});

	if (!createRes.ok) {
		const err = await createRes.json().catch(() => ({ error: createRes.statusText }));
		return { action: 'error', message: (err as any).error || 'Branch request failed' };
	}

	const createData = await createRes.json() as { sizeMB: number; name: string; r2Key: string; masked: string[] };

	console.log(`\x1b[36m[podgres]\x1b[0m Snapshot ready (${createData.sizeMB}MB), downloading...`);

	const downloadUrl = `${workerUrl}/v1/databases/${config.databaseId}/branches/${encodeURIComponent(name)}/download`;
	const downloadRes = await fetch(downloadUrl, { headers });

	if (!downloadRes.ok) {
		const err = await downloadRes.json().catch(() => ({ error: downloadRes.statusText }));
		return { action: 'error', message: (err as any).error || 'Download failed' };
	}

	await mkdir(branchDir, { recursive: true });
	const sqlPath = join(branchDir, 'dump.sql');

	const sqlBuf = Buffer.from(await downloadRes.arrayBuffer());
	await writeFile(sqlPath, sqlBuf);

	// Save metadata
	await writeFile(join(branchDir, 'metadata.json'), JSON.stringify({
		name,
		createdAt: new Date().toISOString(),
		sizeMB: createData.sizeMB,
		masked: createData.masked,
		workerUrl,
		databaseId: config.databaseId,
	}));

	const pgDataDir = join(branchDir, 'PGDATA');
	await mkdir(pgDataDir, { recursive: true });

	console.log(`\x1b[36m[podgres]\x1b[0m Downloaded SQL dump, booting PGlite...`);

	// Detect and load PGlite extensions from the SQL dump
	const sql = sqlBuf.toString('utf-8').replace(/^\\.*$/gm, '');
	const { extensions, detection } = await loadExtensions(sql);

	if (detection.loaded.length > 0) {
		console.log(`\x1b[36m[podgres]\x1b[0m Loaded extensions: ${detection.loaded.join(', ')}`);
	}
	if (detection.unavailable.length > 0) {
		console.log(`\x1b[33m[podgres]\x1b[0m Skipping unavailable extensions: ${detection.unavailable.join(', ')}`);
	}

	// Boot PGlite with empty data dir, then apply SQL
	const db = await PGlite.create({ dataDir: pgDataDir, extensions, initialMemory: 256 * 1024 * 1024 });
	await db.waitReady;

	console.log(`\x1b[36m[podgres]\x1b[0m Applying schema and data...`);

	// Chunk large SQL to avoid WASM memory overflow
	const CHUNK_SIZE = 5 * 1024 * 1024; // 5MB
	if (sql.length > CHUNK_SIZE) {
		const lines = sql.split('\n');
		let chunk = '';
		let chunkNum = 0;
		const totalChunks = Math.ceil(sql.length / CHUNK_SIZE);
		for (const line of lines) {
			if (chunk.length + line.length > CHUNK_SIZE && chunk.length > 0) {
				chunkNum++;
				process.stdout.write(`\r\x1b[36m[podgres]\x1b[0m Applying chunk ${chunkNum}/${totalChunks}...`);
				await db.exec(chunk);
				chunk = '';
			}
			chunk += line + '\n';
		}
		if (chunk.trim()) {
			chunkNum++;
			await db.exec(chunk);
			process.stdout.write(`\r\x1b[36m[podgres]\x1b[0m Applied ${chunkNum} chunks          \n`);
		}
	} else {
		await db.exec(sql);
	}

	console.log(`\x1b[36m[podgres]\x1b[0m Schema applied. Starting pg-gateway...`);

	await db.close();

	return bootLocal(branchDir, name);
}

/**
 * Start a branch with PITR (Point-In-Time Recovery).
 *
 * Flow:
 * 1. Call Worker API to restore database to timestamp
 * 2. Download the restored SQL dump
 * 3. Boot PGlite with the dump
 * 4. Start local pg-gateway server
 */
async function startBranchWithPitr(
	config: PodgresConfig,
	name: string,
	timestamp: string,
	maskStr?: string,
): Promise<DevResult> {
	const branchDir = join(BRANCHES_DIR, name);

	// Parse mask flag
	const mask = maskStr ? parseMask(maskStr) : undefined;

	// Resolve Worker URL from connection string
	const workerUrl = resolveWorkerUrl(config);

	console.log(`\x1b[36m[podgres]\x1b[0m Connecting to ${workerUrl}...`);

	// Wake cold worker before branch operations
	await wakeDatabase(config.url!);

	// Call Worker PITR API
	const url = `${workerUrl}/v1/databases/${config.databaseId}/branches/${encodeURIComponent(name)}/pitr`;
	const headers: Record<string, string> = { 'Content-Type': 'application/json' };
	if (config.apiKey) headers['Authorization'] = `Bearer ${config.apiKey}`;

	console.log(`\x1b[36m[podgres]\x1b[0m Restoring to timestamp ${timestamp}...`);

	const pitrRes = await fetch(url, {
		method: 'POST',
		headers,
		body: JSON.stringify({ timestamp }),
	});

	if (!pitrRes.ok) {
		const err = await pitrRes.json().catch(() => ({ error: pitrRes.statusText }));
		return { action: 'error', message: (err as any).error || 'PITR restore failed' };
	}

	const pitrData = await pitrRes.json() as { sizeMB: number; name: string; r2Key: string; timestamp: string };

	console.log(`\x1b[36m[podgres]\x1b[0m PITR snapshot ready (${pitrData.sizeMB}MB at ${pitrData.timestamp}), downloading...`);

	// Download the restored dump
	const downloadUrl = `${workerUrl}/v1/databases/${config.databaseId}/branches/${encodeURIComponent(name)}/download`;
	const downloadRes = await fetch(downloadUrl, { headers });

	if (!downloadRes.ok) {
		const err = await downloadRes.json().catch(() => ({ error: downloadRes.statusText }));
		return { action: 'error', message: (err as any).error || 'Download failed' };
	}

	await mkdir(branchDir, { recursive: true });
	const sqlPath = join(branchDir, 'dump.sql');

	const sqlBuf = Buffer.from(await downloadRes.arrayBuffer());
	await writeFile(sqlPath, sqlBuf);

	// Save metadata
	await writeFile(join(branchDir, 'metadata.json'), JSON.stringify({
		name,
		createdAt: new Date().toISOString(),
		sizeMB: pitrData.sizeMB,
		pitrTimestamp: pitrData.timestamp,
		workerUrl,
		databaseId: config.databaseId,
	}));

	const pgDataDir = join(branchDir, 'PGDATA');
	await mkdir(pgDataDir, { recursive: true });

	console.log(`\x1b[36m[podgres]\x1b[0m Downloaded PITR dump, booting PGlite...`);

	// Detect and load PGlite extensions from the SQL dump
	const sql = sqlBuf.toString('utf-8').replace(/^\\.*$/gm, '');
	const { extensions, detection } = await loadExtensions(sql);

	if (detection.loaded.length > 0) {
		console.log(`\x1b[36m[podgres]\x1b[0m Loaded extensions: ${detection.loaded.join(', ')}`);
	}
	if (detection.unavailable.length > 0) {
		console.log(`\x1b[33m[podgres]\x1b[0m Skipping unavailable extensions: ${detection.unavailable.join(', ')}`);
	}

	// Boot PGlite with empty data dir, then apply SQL
	const db = await PGlite.create({ dataDir: pgDataDir, extensions, initialMemory: 256 * 1024 * 1024 });
	await db.waitReady;

	console.log(`\x1b[36m[podgres]\x1b[0m Applying schema and data...`);

	// Chunk large SQL to avoid WASM memory overflow
	const CHUNK_SIZE = 5 * 1024 * 1024; // 5MB
	if (sql.length > CHUNK_SIZE) {
		const lines = sql.split('\n');
		let chunk = '';
		let chunkNum = 0;
		const totalChunks = Math.ceil(sql.length / CHUNK_SIZE);
		for (const line of lines) {
			if (chunk.length + line.length > CHUNK_SIZE && chunk.length > 0) {
				chunkNum++;
				process.stdout.write(`\r\x1b[36m[podgres]\x1b[0m Applying chunk ${chunkNum}/${totalChunks}...`);
				await db.exec(chunk);
				chunk = '';
			}
			chunk += line + '\n';
		}
		if (chunk.trim()) {
			chunkNum++;
			await db.exec(chunk);
			process.stdout.write(`\r\x1b[36m[podgres]\x1b[0m Applied ${chunkNum} chunks          \n`);
		}
	} else {
		await db.exec(sql);
	}

	console.log(`\x1b[36m[podgres]\x1b[0m Schema applied. Starting pg-gateway...`);

	await db.close();

	return bootLocal(branchDir, name);
}

async function bootLocal(branchDir: string, name: string): Promise<DevResult> {
	const pgDataDir = join(branchDir, 'PGDATA');

	// Load extensions from the saved SQL dump
	const sqlPath = join(branchDir, 'dump.sql');
	let extensions = {};
	try {
		const { loadExtensions: loadExt } = await import('../lib/extensions.js');
		const sqlBuf = await import('node:fs/promises').then((fs) => fs.readFile(sqlPath));
		const sql = sqlBuf.toString('utf-8').replace(/^\\.*$/gm, '');
		const result = await loadExt(sql);
		extensions = result.extensions;
		if (result.detection.loaded.length > 0) {
			console.log(`\x1b[36m[podgres]\x1b[0m Loaded extensions: ${result.detection.loaded.join(', ')}`);
		}
	} catch {
		// No saved dump or extension loading failed, boot without extensions
	}

	console.log(`\x1b[36m[podgres]\x1b[0m Booting PGlite WASM...`);

	const db = await PGlite.create({
		dataDir: pgDataDir,
		extensions,
	});

	await db.waitReady;

	console.log(`\x1b[36m[podgres]\x1b[0m Starting pg-gateway...`);

	const server = createServer(async (socket) => {
		await fromNodeSocket(socket, {
			serverVersion: '16.3 (PGlite)',
			auth: { method: 'trust' },
			async onStartup() {
				await db.waitReady;
			},
			async onMessage(data, { isAuthenticated }) {
				if (!isAuthenticated) return;
				return await db.execProtocolRaw(data);
			},
		});

		socket.on('end', () => {});
	});

	// Auto-find available port starting from 5432
	const PORT = await new Promise<number>((resolve, reject) => {
		let port = 5432;
		const tryPort = () => {
			const s = createServer();
			s.on('error', (err: any) => {
				if (err.code === 'EADDRINUSE') {
					port++;
					if (port > 5450) {
						reject(new Error('No available port found (5432-5450)'));
					} else {
						tryPort();
					}
				} else {
					reject(err);
				}
			});
			s.listen(port, () => {
				s.close(() => resolve(port));
			});
		};
		tryPort();
	});

	await new Promise<void>((resolve) => {
		server.listen(PORT, () => resolve());
	});

	const connStr = `postgresql://postgres@localhost:${PORT}/${name}`;

	console.log(`\n\x1b[32m[podgres]\x1b[0m Branch '${name}' live at:`);
	console.log(`\x1b[32m  ${connStr}\x1b[0m`);
	console.log(`\n  Press Ctrl+C to stop\n`);

	// Handle cleanup on exit
	const cleanup = async () => {
		console.log(`\n\x1b[36m[podgres]\x1b[0m Stopping...`);
		server.close();
		try {
			await db.exec('CHECKPOINT;');
		} catch {}
		await db.close();
		await new Promise((r) => setTimeout(r, 200));
		process.exit(0);
	};
	process.on('SIGINT', cleanup);
	process.on('SIGTERM', cleanup);

	// Keep process alive
	await new Promise(() => {});

	return { action: 'started', branch: name, connectionString: connStr };
}

function parseMask(maskStr: string): { table: string; columns: string[] }[] {
	// Format: "users:email,phone;orders:amount"
	return maskStr.split(';').map((entry) => {
		const [table, cols] = entry.split(':');
		return { table: table.trim(), columns: (cols || '').split(',').map((c) => c.trim()) };
	}).filter((m) => m.table && m.columns.length > 0);
}

function resolveWorkerUrl(config: PodgresConfig): string {
	// Extract worker URL from connection string
	// Format: postgres://podgres:apiKey@worker-host/databaseId
	if (config.url) {
		try {
			const u = new URL(config.url);
			return `https://${u.host}`;
		} catch {}
	}
	return 'https://podgres.lawalqozim.workers.dev';
}
