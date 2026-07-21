import { drizzle } from 'drizzle-orm/pg-proxy';
import { sql } from 'drizzle-orm';

const DB_ID = 'test-drizzle-1';
const API_KEY = 'pod_v1_bQ2HS2UoTKhlRg9rraVvdEqPXQ2e3iV044YWDuyhOWk';
const BASE = 'https://podgres.lawalqozim.workers.dev';

async function handler(sql, params, method) {
	const resp = await fetch(`${BASE}/v1/databases/${DB_ID}/orm-proxy`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Authorization': `Bearer ${API_KEY}`,
			'X-ORM-Adapter': 'drizzle',
		},
		body: JSON.stringify({ sql, params, method }),
	});
	if (!resp.ok) {
		const body = await resp.text();
		throw new Error(`Podgres error: ${resp.status} ${body}`);
	}
	return resp.json();
}

const db = drizzle(handler);

// Test 1: basic query
console.log('--- Test 1: SELECT 1 ---');
const result = await db.execute(sql`SELECT 1 as n`);
console.log(result);

// Test 2: create table
console.log('\n--- Test 2: CREATE TABLE ---');
await db.execute(sql`
	CREATE TABLE IF NOT EXISTS drizzle_test (
		id SERIAL PRIMARY KEY,
		name TEXT NOT NULL,
		created_at TIMESTAMPTZ DEFAULT NOW()
	)
`);
console.log('Table created');

// Test 3: insert
console.log('\n--- Test 3: INSERT ---');
await db.execute(sql`
	INSERT INTO drizzle_test (name) VALUES ('hello'), ('world')
`);
console.log('Rows inserted');

// Test 4: select
console.log('\n--- Test 4: SELECT rows ---');
const rows = await db.execute(sql`SELECT * FROM drizzle_test ORDER BY id`);
console.log('Rows:', JSON.stringify(rows, null, 2));

// Test 5: drop
console.log('\n--- Test 5: DROP TABLE ---');
await db.execute(sql`DROP TABLE IF EXISTS drizzle_test`);
console.log('Table dropped');

console.log('\n✅ All Drizzle tests passed!');
