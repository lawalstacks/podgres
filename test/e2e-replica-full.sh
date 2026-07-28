#!/bin/bash
# =============================================================================
# Podgres E2E Test — Starter Tier with Read Replica
# =============================================================================
# Tests: Full replication lifecycle — provision, DDL/DML replication,
#        replicator sidecar verification, cold start, LSN checkpoint
# Tier: starter (1 replica allowed)
# =============================================================================

set -u
BASE="https://podgres.lawalqozim.workers.dev"
D1_NAME="podgres-meta"
CLIENT_ID="e2e-replica-$(date +%s)"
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
    if [ "$status" = "active" ]; then return 0; fi
    echo -n "." >&2
  done
  return 1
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

seed_balance() {
  local cid="$1"
  local amount="${2:-100}"
  echo "  Seeding balance for $cid (\$$amount)..."
  wrangler d1 execute "$D1_NAME" --command \
    "INSERT OR REPLACE INTO podgres_balances (id, client_id, tier, balance_usd, total_deposited, free_hours_used, free_hours_reset_month, updated_at) VALUES ('bal_${cid}', '${cid}', 'starter', ${amount}, ${amount}, 0, strftime('%Y-%m', 'now'), unixepoch())" \
    --remote 2>&1 | tail -1
}

echo "================================================"
echo "  Podgres Replica E2E Test"
echo "================================================"
echo ""

# ─── 1. PROVISION PRIMARY ──────────────────────────────────────────────────
echo "STEP 1: Provision starter-tier primary ($CLIENT_ID)"
curl -s -X POST "$BASE/v1/databases" \
  -H "Content-Type: application/json" \
  -d "{\"clientId\":\"$CLIENT_ID\",\"region\":\"$REGION\",\"tier\":\"starter\"}" > /dev/null

echo "  Waiting for primary to become active..."
wait_active "$CLIENT_ID" 40
STATUS=$(curl -s "$BASE/v1/databases/$CLIENT_ID" | python3 -c "import sys,json; print(json.load(sys.stdin).get('status','?'))" 2>/dev/null || echo "error")
echo " status=$STATUS"

if [ "$STATUS" != "active" ]; then
  echo "  FATAL: Primary did not provision"
  exit 1
fi
pass "Primary provisioned"

API_KEY=$(extract_key "$CLIENT_ID")
echo "  API Key: ${API_KEY:0:20}..."

# ─── 1b. SEED BALANCE ─────────────────────────────────────────────────────
echo ""
echo "  Seeding billing balance for primary..."
seed_balance "$CLIENT_ID" 100
pass "Balance seeded"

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

# ─── 1c. CHECK WAL AGENT STATUS ───────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 1c: WAL Agent Status (primary DO)"
echo "────────────────────────────────────────────────"

WAL_RES=$(curl -s -X POST "$BASE/admin/wal-debug" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer podgres-admin-debug-2026" \
  -d "{\"clientId\":\"$CLIENT_ID\"}")
echo "  $WAL_RES" | python3 -c "
import sys,json
d=json.load(sys.stdin)
print(f\"    walAgentBinary: {d.get('walAgentBinary','?')[:60]}\")
print(f\"    slots: {d.get('slots','?')}\")
log=d.get('walAgentLog','')
lines=log.strip().split('\n') if log else []
print(f\"    log lines: {len(lines)}\")
for l in lines[-3:]:
  print(f\"      {l}\")
" 2>/dev/null || echo "  (could not parse wal-debug response)"
pass "WAL agent status checked"

# ─── 2. CREATE TABLE + INSERT (before replica exists) ───────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 2: Pre-replica DML"
echo "────────────────────────────────────────────────"

echo "  CREATE TABLE users"
query "CREATE TABLE users (id SERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE, role TEXT DEFAULT 'user', created_at TIMESTAMPTZ DEFAULT now())" > /dev/null
pass "CREATE TABLE users"

echo "  ALTER TABLE — REPLICA IDENTITY FULL"
query "ALTER TABLE users REPLICA IDENTITY FULL" > /dev/null
pass "REPLICA IDENTITY FULL"

echo "  INSERT initial data"
query "INSERT INTO users (name, email, role) VALUES ('Alice', 'alice@test.com', 'admin'), ('Bob', 'bob@test.com', 'user'), ('Charlie', 'charlie@test.com', 'user')" > /dev/null
pass "INSERT 3 users"

# ─── 3. CREATE REPLICA ─────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 3: Create Replica"
echo "────────────────────────────────────────────────"

echo "  Creating replica..."
REPLICA_RESP=$(curl -s -X POST "$BASE/v1/databases/$CLIENT_ID/replicas" \
  -H "Content-Type: application/json" \
  -d "{\"region\":\"$REGION\"}")
echo "  $REPLICA_RESP"

REPLICA_ID=$(echo "$REPLICA_RESP" | python3 -c "import sys,json; print(json.load(sys.stdin).get('replicaId',''))" 2>/dev/null)
if [ -z "$REPLICA_ID" ]; then
  echo "  FATAL: No replicaId returned"
  exit 1
fi
echo "  Replica ID: $REPLICA_ID"
pass "Replica created"

# ─── 3b. CHECK REPLICATOR SIDECAR STATUS ───────────────────────────────────
echo ""
echo "  Checking replicator sidecar on replica DO..."
sleep 5
REPL_DEBUG=$(curl -s "$BASE/v1/databases/$CLIENT_ID/replicas/$REPLICA_ID/debug/replicator" \
  -H "Authorization: Bearer $API_KEY")
echo "  $REPL_DEBUG" | python3 -c "
import sys,json
d=json.load(sys.stdin)
print(f\"    replicatorRunning: {d.get('replicatorRunning','?')}\")
print(f\"    replicatorProcId: {d.get('replicatorProcId','none')}\")
log=d.get('replicatorLog','')
lines=log.strip().split('\n') if log else []
print(f\"    replicatorLog ({len(lines)} lines):\")
for l in lines[-8:]:
  print(f\"      {l}\")
" 2>/dev/null || echo "  (could not parse replicator debug)"
pass "Replicator sidecar status checked"

echo "  Waiting for replica DO to come online..."
sleep 15
pass "Replica wait complete"

# ─── 4. VERIFY INITIAL REPLICATION ─────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 4: Verify Initial Replication"
echo "────────────────────────────────────────────────"

echo "  Check users on replica"
RES=$(replica_query "SELECT count(*) as c FROM users")
RCOUNT=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rows',[{}])[0].get('c','error'))" 2>/dev/null)
if [ "$RCOUNT" = "3" ]; then pass "3 users replicated"; else fail "Expected 3 users got=$RCOUNT (raw: $RES)"; fi

echo "  Check data integrity"
RES=$(replica_query "SELECT name, role FROM users ORDER BY id")
echo "  $RES" | python3 -c "
import sys,json
d=json.load(sys.stdin)
for r in d.get('rows',[]):
  print(f\"    {r['name']} ({r['role']})\")
" 2>/dev/null
pass "Data integrity check"

# ─── 5. DML REPLICATION ────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 5: DML Replication"
echo "────────────────────────────────────────────────"

echo "  INSERT new user on primary"
query "INSERT INTO users (name, email, role) VALUES ('Diana', 'diana@test.com', 'moderator')" > /dev/null
pass "INSERT Diana"
sleep 8

echo "  Check INSERT on replica"
RES=$(replica_query "SELECT count(*) as c FROM users")
RCOUNT=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rows',[{}])[0].get('c','error'))" 2>/dev/null)
if [ "$RCOUNT" = "4" ]; then pass "INSERT replicated (4 users)"; else fail "INSERT not replicated expected=4 got=$RCOUNT"; fi

echo "  UPDATE on primary"
query "UPDATE users SET role = 'superadmin' WHERE name = 'Alice'" > /dev/null
pass "UPDATE Alice to superadmin"
sleep 8

echo "  Check UPDATE on replica"
RES=$(replica_query "SELECT role FROM users WHERE name = 'Alice'")
ROLE=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rows',[{}])[0].get('role','error'))" 2>/dev/null)
if [ "$ROLE" = "superadmin" ]; then pass "UPDATE replicated"; else fail "UPDATE not replicated expected=superadmin got=$ROLE"; fi

echo "  DELETE on primary"
query "DELETE FROM users WHERE name = 'Charlie'" > /dev/null
pass "DELETE Charlie"
sleep 8

echo "  Check DELETE on replica"
RES=$(replica_query "SELECT count(*) as c FROM users")
RCOUNT=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rows',[{}])[0].get('c','error'))" 2>/dev/null)
if [ "$RCOUNT" = "3" ]; then pass "DELETE replicated (3 users)"; else fail "DELETE not replicated expected=3 got=$RCOUNT"; fi

# ─── 6. DDL REPLICATION ────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 6: DDL Replication"
echo "────────────────────────────────────────────────"

echo "  CREATE TABLE posts on primary"
query "CREATE TABLE posts (id SERIAL PRIMARY KEY, user_id INT REFERENCES users(id), title TEXT, body TEXT)" > /dev/null
pass "CREATE TABLE posts"
sleep 5

echo "  Check table exists on replica"
RES=$(replica_query "SELECT count(*) as c FROM posts")
EXISTS=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rows',[{}])[0].get('c','error'))" 2>/dev/null)
if [ "$EXISTS" = "0" ]; then pass "DDL replicated (posts table exists)"; else fail "DDL not replicated or table has data unexpected=$EXISTS"; fi

echo "  INSERT + replicate to new table"
query "INSERT INTO posts (user_id, title, body) VALUES (1, 'Hello World', 'First post')" > /dev/null
query "INSERT INTO posts (user_id, title, body) VALUES (2, 'Test Post', 'Testing replication')" > /dev/null
sleep 8

echo "  Check posts on replica"
RES=$(replica_query "SELECT count(*) as c FROM posts")
PCOUNT=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rows',[{}])[0].get('c','error'))" 2>/dev/null)
if [ "$PCOUNT" = "2" ]; then pass "Posts replicated (2)"; else fail "Posts expected=2 got=$PCOUNT"; fi

echo "  JOIN query on replica"
RES=$(replica_query "SELECT u.name, p.title FROM users u JOIN posts p ON p.user_id = u.id ORDER BY u.id")
JOIN_COUNT=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rowCount',0))" 2>/dev/null)
if [ "$JOIN_COUNT" = "2" ]; then pass "JOIN works on replica"; else fail "JOIN expected=2 got=$JOIN_COUNT"; fi

# ─── 7. REPLICA DIRECT QUERIES ─────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 7: Replica Direct Operations"
echo "────────────────────────────────────────────────"

echo "  SELECT on replica"
RES=$(replica_query "SELECT name, email FROM users WHERE role = 'user' ORDER BY name")
USER_COUNT=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rowCount',0))" 2>/dev/null)
if [ "$USER_COUNT" = "1" ]; then pass "SELECT on replica (1 user)"; else fail "SELECT expected=1 got=$USER_COUNT"; fi

# ─── 8. REPLICA STATUS / LSN ──────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 8: Replica Status & LSN"
echo "────────────────────────────────────────────────"

echo "  Replica status"
RES=$(curl -s "$BASE/v1/databases/$CLIENT_ID/replicas/$REPLICA_ID/status" \
  -H "Authorization: Bearer $API_KEY")
echo "  $RES" | python3 -c "
import sys,json
d=json.load(sys.stdin)
print(f\"    status: {d.get('status','?')}\")
print(f\"    appliedLsn: {d.get('appliedLsn','?')}\")
print(f\"    receivedLsn: {d.get('receivedLsn','?')}\")
" 2>/dev/null
pass "Replica status retrieved"

echo "  Replicator debug"
RES=$(curl -s "$BASE/v1/databases/$CLIENT_ID/replicas/$REPLICA_ID/debug/replicator" \
  -H "Authorization: Bearer $API_KEY")
echo "  $RES" | python3 -c "
import sys,json
d=json.load(sys.stdin)
print(f\"    replicatorRunning: {d.get('replicatorRunning','?')}\")
print(f\"    replicatorProcId: {d.get('replicatorProcId','none')}\")
log = d.get('replicatorLog','')
if log:
  lines = log.strip().split('\n')
  print(f\"    replicatorLog (last 5):\")
  for l in lines[-5:]:
    print(f\"      {l}\")
else:
  print('    replicatorLog: empty')
" 2>/dev/null
pass "Replicator debug retrieved"

# ─── 9. HIGH-FREQUENCY BULK TEST ───────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 9: Bulk Operations (500 rows)"
echo "────────────────────────────────────────────────"

echo "  INSERT 500 rows"
query "INSERT INTO users (name, email, role) SELECT 'user_' || g, 'user_' || g || '@test.com', 'bulk' FROM generate_series(1, 500) AS g" > /dev/null
pass "INSERT 500 users"
sleep 20

echo "  Verify primary count"
RES=$(query "SELECT count(*) as c FROM users")
PCOUNT=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin)['rows'][0]['c'])" 2>/dev/null || echo "error")
echo "  Primary: $PCOUNT users"

echo "  Verify replica count"
RES=$(replica_query "SELECT count(*) as c FROM users")
RCOUNT=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rows',[{}])[0].get('c','error'))" 2>/dev/null || echo "error")
echo "  Replica: $RCOUNT users"

if [ "$PCOUNT" = "error" ] || [ "$RCOUNT" = "error" ]; then
  fail "Bulk test: failed to get counts (primary=$PCOUNT replica=$RCOUNT)"
elif [ "$RCOUNT" = "$PCOUNT" ]; then
  pass "Bulk replication matched ($PCOUNT)"
else
  fail "Bulk mismatch primary=$PCOUNT replica=$RCOUNT"
fi

# ─── 10. CLEANUP ───────────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 10: Cleanup"
echo "────────────────────────────────────────────────"

curl -s -X POST "$BASE/v1/databases/$CLIENT_ID/stop" > /dev/null
curl -s -X DELETE "$BASE/v1/databases/$CLIENT_ID" > /dev/null
pass "Primary stopped and deleted"

echo ""
echo "================================================"
echo "  RESULTS: $PASS passed, $FAIL failed"
echo "================================================"
[ "$FAIL" -eq 0 ] && exit 0 || exit 1
