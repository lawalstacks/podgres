import { readdirSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

const DB_ID = 'test-drizzle-1';
const API_KEY = 'pod_v1_bQ2HS2UoTKhlRg9rraVvdEqPXQ2e3iV044YWDuyhOWk';
const BASE = 'https://podgres.lawalqozim.workers.dev';

async function apply(sql) {
	const resp = await fetch(`${BASE}/v1/databases/${DB_ID}/query`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API_KEY}` },
		body: JSON.stringify({ sql }),
	});
	const data = await resp.json();
	if (!resp.ok) throw new Error(data.error || resp.statusText);
	return data;
}

const migrationsDir = join(__dirname, 'migrations');
const files = readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();

for (const file of files) {
	const sql = readFileSync(join(migrationsDir, file), 'utf-8');
	const statements = sql.split('--> statement-breakpoint').map(s => s.trim()).filter(Boolean);
	console.log(`Applying ${file} (${statements.length} statements)...`);
	for (const stmt of statements) {
		const result = await apply(stmt);
		console.log(`  OK: ${stmt.slice(0, 60)}... -> ${result.command || 'executed'}`);
	}
}

console.log('\n✅ All migrations applied!');
