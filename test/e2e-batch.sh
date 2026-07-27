#!/bin/bash
set -e

BASE="https://podgres.lawalqozim.workers.dev"
ADMIN="Bearer podgres-admin-debug-2026"
CLIENT_ID="e2e-ddl"
REPLICA_ID="rep_e2e-ddl_ms379jm7"
PRIMARY_KEY="pod_v1_9hRi5_7XfaxxTa7ojVTHLvB_94gnunuiWTSIjERDQ7I"
REPLICA_KEY="pod_v1_2wzNr4melD6Fli8dfWB4M0uRWgFXLVoydQAFnJ3iXmg"

primary_query() {
  curl -s -X POST "$BASE/v1/databases/$CLIENT_ID/query" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $PRIMARY_KEY" \
    -d "{\"sql\":\"$1\"}"
}

replica_query() {
  curl -s -X POST "$BASE/v1/databases/$CLIENT_ID/replicas/$REPLICA_ID/query" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $REPLICA_KEY" \
    -d "{\"sql\":\"$1\"}"
}

echo "=== BATCH TEST: 1000 rows ==="
echo ""

echo "--- Step 1: Clean slate ---"
primary_query "DROP TABLE IF EXISTS test_batch CASCADE"
sleep 2

echo "--- Step 2: CREATE TABLE ---"
primary_query "CREATE TABLE test_batch (id serial PRIMARY KEY, name text NOT NULL, value integer, created_at timestamp DEFAULT now())"
sleep 2

echo "--- Step 3: INSERT 1000 rows via generate_series ---"
primary_query "INSERT INTO test_batch (name, value) SELECT 'row_' || g, g FROM generate_series(1, 1000) AS g"
sleep 5

echo "--- Step 4: Verify primary count ---"
primary_query "SELECT count(*) as total FROM test_batch"

echo "--- Step 5: Wait for WAL sync (15s) ---"
sleep 15

echo "--- Step 6: Verify replica count ---"
replica_query "SELECT count(*) as total FROM test_batch"

echo "--- Step 7: Check first and last rows on replica ---"
replica_query "SELECT * FROM test_batch WHERE id IN (1, 500, 1000) ORDER BY id"

echo ""
echo "=== BATCH TEST DONE ==="
