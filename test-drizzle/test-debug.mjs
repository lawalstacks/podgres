const DB_ID = 'test-drizzle-1';
const API_KEY = 'pod_v1_bQ2HS2UoTKhlRg9rraVvdEqPXQ2e3iV044YWDuyhOWk';
const BASE = 'https://podgres.lawalqozim.workers.dev';

// Create table
await fetch(`${BASE}/v1/databases/${DB_ID}/query`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API_KEY}` },
  body: JSON.stringify({ sql: 'CREATE TABLE IF NOT EXISTS debug_test (id SERIAL PRIMARY KEY, name TEXT, email TEXT)' }),
});

// Test ORM proxy with a RETURNING insert
const resp = await fetch(`${BASE}/v1/databases/${DB_ID}/orm-proxy`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API_KEY}`, 'X-ORM-Adapter': 'drizzle' },
  body: JSON.stringify({
    sql: 'INSERT INTO debug_test (name, email) VALUES ($1, $2) RETURNING *',
    params: ['Alice', 'alice@test.com'],
    method: 'execute',
  }),
});
console.log('ORM proxy response:', await resp.json());

// Also test raw query endpoint for comparison
const rawResp = await fetch(`${BASE}/v1/databases/${DB_ID}/query`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API_KEY}` },
  body: JSON.stringify({ sql: 'INSERT INTO debug_test (name, email) VALUES ($1, $2) RETURNING *', params: ['Alice', 'alice@test.com'] }),
});
console.log('Raw query response:', await rawResp.json());

// Cleanup
await fetch(`${BASE}/v1/databases/${DB_ID}/query`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API_KEY}` },
  body: JSON.stringify({ sql: 'DROP TABLE IF EXISTS debug_test' }),
});
