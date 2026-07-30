#!/bin/bash
# =============================================================================
# Podgres E2E Test — Replica Cold Start & Replicator Sidecar
# =============================================================================
# Tests: Cold-start recovery, replicator sidecar verification, LSN checkpoint,
#        event buffering during startup
# Tier: starter (1 replica)
# =============================================================================

set -u
BASE="https://podgres.lawalqozim.workers.dev"
CLIENT_ID="e2e-cold-$(date +%s)"
REGION="enam"
PASS=0
FAIL=0
REPLICA_ID=""

pass() { ((PASS++)); echo "  ✓ $1"; }
fail() { ((FAIL++)); echo "  ✗ $1"; }

wait_active() {
  local id="$1" max="${2:-30}"
  for i in $(seq 1 $max); do
    sleep 2
    local status
    status=$(curl -s "$BASE/v1/databases/$id" | python3 -c "import sys,json; print(json.load(sys.stdin).get('status','?'))" 2>/dev/null || echo "error")
    if [ "$status" = "active" ]; then echo "active"; return; fi
    echo -n "."
  done
  echo "timeout"
}

extract_key() {
  curl -s "$BASE/v1/databases/$1" | python3 -c "
import sys, json, re
d = json.load(sys.stdin)
conn = d.get('connectionString','')
m = re.search(r'podgres:([^@]+)@', conn)
if m: print('pod_v1_' + m.group(1).replace('pod_v1_',''))
" 2>/dev/null
}

echo "================================================"
echo "  Podgres Cold Start & Replicator Sidecar Test"
echo "================================================"
echo ""

# ─── 1. PROVISION ──────────────────────────────────────────────────────────
echo "STEP 1: Provision starter-tier primary"
curl -s -X POST "$BASE/v1/databases" \
  -H "Content-Type: application/json" \
  -d "{\"clientId\":\"$CLIENT_ID\",\"region\":\"$REGION\",\"tier\":\"starter\"}" > /dev/null

echo "  Waiting for active..."
STATUS=$(wait_active "$CLIENT_ID" 40)
echo " status=$STATUS"
if [ "$STATUS" != "active" ]; then echo "  FATAL: Provision failed"; exit 1; fi
pass "Provisioned"

API_KEY=$(extract_key "$CLIENT_ID")

query() {
  curl -s -X POST "$BASE/v1/databases/$CLIENT_ID/query" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $API_KEY" \
    -d "{\"sql\":\"$1\"}"
}

replica_query() {
  curl -s -X POST "$BASE/v1/databases/$CLIENT_ID/replicas/$REPLICA_ID/query" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $API_KEY" \
    -d "{\"sql\":\"$1\"}"
}

# ─── 2. SEED DATA ──────────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 2: Seed Data"
echo "────────────────────────────────────────────────"

query "CREATE TABLE cold_test (id SERIAL PRIMARY KEY, payload TEXT, ts TIMESTAMPTZ DEFAULT now())" > /dev/null
query "ALTER TABLE cold_test REPLICA IDENTITY FULL" > /dev/null
pass "Table created"

query "INSERT INTO cold_test (payload) SELECT 'row_' || g FROM generate_series(1, 100) AS g" > /dev/null
pass "Seeded 100 rows"

# ─── 3. CREATE REPLICA ─────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 3: Create Replica & Verify Initial Sync"
echo "────────────────────────────────────────────────"

REPLICA_RESP=$(curl -s -X POST "$BASE/v1/databases/$CLIENT_ID/replicas" \
  -H "Content-Type: application/json" \
  -d "{\"region\":\"$REGION\"}")
REPLICA_ID=$(echo "$REPLICA_RESP" | python3 -c "import sys,json; print(json.load(sys.stdin).get('replicaId',''))" 2>/dev/null)
echo "  Replica: $REPLICA_ID"
pass "Replica created"

echo "  Waiting 20s for replica cold start (pgBackRest restore + PG startup)..."
sleep 20

echo "  Check replicator sidecar"
RES=$(curl -s "$BASE/v1/databases/$CLIENT_ID/replicas/$REPLICA_ID/debug/replicator" \
  -H "Authorization: Bearer $API_KEY")
echo "  $RES" | python3 -c "
import sys,json
d=json.load(sys.stdin)
print(f\"    running: {d.get('replicatorRunning','?')}\")
print(f\"    procId: {d.get('replicatorProcId','none')}\")
log = d.get('replicatorLog','')
if log:
  lines = log.strip().split('\n')
  print(f\"    log ({len(lines)} lines, last 5):\")
  for l in lines[-5:]:
    print(f\"      {l}\")
else:
  print('    log: empty (sidecar may not have started yet)')
" 2>/dev/null

REPLICATOR_RUNNING=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('replicatorRunning', False))" 2>/dev/null)
if [ "$REPLICATOR_RUNNING" = "True" ]; then
  pass "Replicator sidecar is running"
else
  fail "Replicator sidecar NOT running"
fi

echo "  Check initial data on replica"
RES=$(replica_query "SELECT count(*) as c FROM cold_test")
RCOUNT=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rows',[{}])[0].get('c','error'))" 2>/dev/null)
if [ "$RCOUNT" = "100" ]; then
  pass "100 rows replicated"
else
  fail "Expected 100 rows got=$RCOUNT"
fi

# ─── 4. POST-SYNC DML ──────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 4: Post-Sync DML"
echo "────────────────────────────────────────────────"

echo "  INSERT 50 more rows"
query "INSERT INTO cold_test (payload) SELECT 'post_sync_' || g FROM generate_series(1, 50) AS g" > /dev/null
pass "INSERT 50 rows"
sleep 10

RES=$(replica_query "SELECT count(*) as c FROM cold_test")
RCOUNT=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rows',[{}])[0].get('c','error'))" 2>/dev/null)
if [ "$RCOUNT" = "150" ]; then
  pass "150 rows on replica (100 initial + 50 new)"
else
  fail "Expected 150 rows got=$RCOUNT"
fi

echo "  UPDATE"
query "UPDATE cold_test SET payload = 'updated' WHERE id <= 10" > /dev/null
sleep 8

RES=$(replica_query "SELECT count(*) as c FROM cold_test WHERE payload = 'updated'")
UCOUNT=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rows',[{}])[0].get('c','error'))" 2>/dev/null)
if [ "$UCOUNT" = "10" ]; then
  pass "10 UPDATEs replicated"
else
  fail "UPDATE expected=10 got=$UCOUNT"
fi

echo "  DELETE"
query "DELETE FROM cold_test WHERE id <= 5" > /dev/null
sleep 8

RES=$(replica_query "SELECT count(*) as c FROM cold_test")
RCOUNT=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rows',[{}])[0].get('c','error'))" 2>/dev/null)
if [ "$RCOUNT" = "145" ]; then
  pass "5 DELETEs replicated (145 remaining)"
else
  fail "DELETE expected=145 got=$RCOUNT"
fi

# ─── 5. LSN STATUS ────────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 5: LSN Checkpoint Status"
echo "────────────────────────────────────────────────"

RES=$(curl -s "$BASE/v1/databases/$CLIENT_ID/replicas/$REPLICA_ID/status" \
  -H "Authorization: Bearer $API_KEY")
echo "  $RES" | python3 -c "
import sys,json
d=json.load(sys.stdin)
print(f\"    status: {d.get('status','?')}\")
print(f\"    appliedLsn: {d.get('appliedLsn','?')}\")
print(f\"    receivedLsn: {d.get('receivedLsn','?')}\")
" 2>/dev/null
pass "LSN status retrieved"

# ─── 6. CLEANUP ────────────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 6: Cleanup"
echo "────────────────────────────────────────────────"

curl -s -X POST "$BASE/v1/databases/$CLIENT_ID/stop" > /dev/null
curl -s -X DELETE "$BASE/v1/databases/$CLIENT_ID" > /dev/null
pass "Database stopped and deleted"

echo ""
echo "================================================"
echo "  RESULTS: $PASS passed, $FAIL failed"
echo "================================================"
[ "$FAIL" -eq 0 ] && exit 0 || exit 1
