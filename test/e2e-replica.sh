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

wal_debug() {
  curl -s -X POST "$BASE/admin/wal-debug" \
    -H "Content-Type: application/json" \
    -H "Authorization: $ADMIN" \
    -d "{\"clientId\":\"$CLIENT_ID\"}"
}

echo "=== STEP 0: WAL Agent Debug Status ==="
wal_debug | python3 -c "import sys,json; d=json.load(sys.stdin); print('Log:'); print(d.get('walAgentLog','')); print('Slots:', d.get('slots',''))"

echo ""
echo "=== STEP 1: Clean slate ==="
primary_query "DROP TABLE IF EXISTS test_e2e CASCADE"
sleep 2

echo ""
echo "=== STEP 2: CREATE TABLE on primary ==="
primary_query "CREATE TABLE test_e2e (id serial PRIMARY KEY, name text NOT NULL, value integer)"
sleep 2

echo ""
echo "=== STEP 3: INSERT rows on primary ==="
primary_query "INSERT INTO test_e2e (name, value) VALUES ('alpha', 1), ('beta', 2), ('gamma', 3)"
sleep 5

echo ""
echo "=== STEP 4: Check PRIMARY ==="
echo "Primary data:"
primary_query "SELECT * FROM test_e2e ORDER BY id"

echo ""
echo "=== STEP 5: Check REPLICA (correct endpoint) ==="
echo "Replica data:"
replica_query "SELECT * FROM test_e2e ORDER BY id"

echo ""
echo "=== STEP 6: WAL Agent Debug Status (after sync) ==="
wal_debug | python3 -c "import sys,json; d=json.load(sys.stdin); print('Log (last 10 lines):'); lines=d.get('walAgentLog','').strip().split('\n'); [print(l) for l in lines[-10:]]"

echo ""
echo "=== STEP 7: Replica LSN status ==="
curl -s "$BASE/v1/databases/$CLIENT_ID/replicas/$REPLICA_ID/status" -H "Authorization: $ADMIN" | python3 -c "import sys,json; d=json.load(sys.stdin); print('appliedLsn:', d.get('appliedLsn','?')); print('status:', d.get('status','?'))"

echo ""
echo "=== STEP 8: UPDATE on primary ==="
primary_query "UPDATE test_e2e SET value = 99 WHERE name = 'alpha'"
sleep 5

echo ""
echo "=== STEP 9: Check UPDATE on replica ==="
echo "Replica after update:"
replica_query "SELECT * FROM test_e2e ORDER BY id"

echo ""
echo "=== STEP 10: DELETE on primary ==="
primary_query "DELETE FROM test_e2e WHERE name = 'gamma'"
sleep 5

echo ""
echo "=== STEP 11: Check DELETE on replica ==="
echo "Replica after delete:"
replica_query "SELECT * FROM test_e2e ORDER BY id"

echo ""
echo "=== STEP 12: Create SECOND table (tests auto-create DDL) ==="
primary_query "CREATE TABLE test_e2e2 (id serial PRIMARY KEY, parent_id integer REFERENCES test_e2e(id), note text)"
sleep 2
primary_query "INSERT INTO test_e2e2 (parent_id, note) VALUES (1, 'linked to alpha'), (2, 'linked to beta')"
sleep 8

echo ""
echo "=== STEP 13: Check second table on replica (auto-create) ==="
echo "Replica test_e2e2:"
replica_query "SELECT * FROM test_e2e2 ORDER BY id"

echo ""
echo "=== STEP 14: JOIN query on replica ==="
echo "Replica JOIN:"
replica_query "SELECT e.id, e.name, e2.note FROM test_e2e e JOIN test_e2e2 e2 ON e2.parent_id = e.id ORDER BY e.id"

echo ""
echo "=== STEP 15: Final WAL Agent Debug Status ==="
wal_debug | python3 -c "import sys,json; d=json.load(sys.stdin); print('Log (last 5 lines):'); lines=d.get('walAgentLog','').strip().split('\n'); [print(l) for l in lines[-5:]]"

echo ""
echo "=== DONE ==="
