const DB_ID = 'test-drizzle-1';
const API_KEY = 'pod_v1_bQ2HS2UoTKhlRg9rraVvdEqPXQ2e3iV044YWDuyhOWk';
const BASE = 'https://podgres.lawalqozim.workers.dev';

// Ensure table exists
await fetch(`${BASE}/v1/databases/${DB_ID}/query`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API_KEY}` },
  body: JSON.stringify({ sql: 'CREATE TABLE IF NOT EXISTS raw_test (id SERIAL PRIMARY KEY, name TEXT, email TEXT)' }),
});

// Test what the ORM proxy returns for the exact SQL that Drizzle ORM sends
const sql = 'insert into "raw_test" ("id", "name", "email") values (default, $1, $2) returning "id", "name", "email"';
const params = ['Alice', 'a@b.com'];

const ormResp = await fetch(`${BASE}/v1/databases/${DB_ID}/orm-proxy`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API_KEY}`, 'X-ORM-Adapter': 'drizzle' },
  body: JSON.stringify({ sql, params, method: 'all' }),
});
const ormData = await ormResp.json();
console.log('ORM proxy response type:', typeof ormData);
console.log('ORM proxy fields type:', typeof ormData.fields);
console.log('ORM proxy fields[0]:', JSON.stringify(ormData.fields[0]));
console.log('ORM proxy fields:', JSON.stringify(ormData.fields));
console.log('ORM proxy rows:', JSON.stringify(ormData.rows));
console.log();

// Compare with raw query
const rawResp = await fetch(`${BASE}/v1/databases/${DB_ID}/query`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API_KEY}` },
  body: JSON.stringify({ sql, params }),
});
const rawData = await rawResp.json();
console.log('Raw query fields:', JSON.stringify(rawData.fields));
console.log('Raw query fields[0]:', JSON.stringify(rawData.fields[0]));
console.log('Raw query rows:', JSON.stringify(rawData.rows));
