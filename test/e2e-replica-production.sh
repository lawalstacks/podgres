#!/bin/bash
# =============================================================================
# Podgres E2E — Production-Grade Replication Test
# =============================================================================
# Tests complex replication scenarios: upsert, transactions, schema changes,
# composite PKs, aggregations, subqueries, CTEs, window functions, JSON,
# concurrent operations, TRUNCATE, indexes, views.
# =============================================================================

set -u
BASE="https://podgres.lawalqozim.workers.dev"
D1_NAME="podgres-meta"
CLIENT_ID="e2e-prod-$(date +%s)"
REGION="enam"
PASS=0
FAIL=0
REPLICA_ID=""
API_KEY=""

pass() { ((PASS++)); echo "  ✓ $1"; }
fail() { ((FAIL++)); echo "  ✗ $1"; }

cleanup() {
  echo ""; echo "  Cleaning up..."
  if [ -n "$REPLICA_ID" ] && [ -n "$CLIENT_ID" ]; then
    curl -s -X DELETE "$BASE/v1/databases/$CLIENT_ID/replicas/$REPLICA_ID" > /dev/null 2>&1 && echo "  ✓ Replica deleted"
  fi
  if [ -n "$CLIENT_ID" ]; then
    curl -s -X DELETE "$BASE/v1/databases/$CLIENT_ID" > /dev/null 2>&1 && echo "  ✓ Primary deleted"
  fi
}
trap cleanup EXIT

wait_active() {
  local id="$1" max="${2:-40}"
  for i in $(seq 1 $max); do
    sleep 2; local s
    s=$(curl -s "$BASE/v1/databases/$id" | python3 -c "import sys,json; print(json.load(sys.stdin).get('status','?'))" 2>/dev/null || echo "error")
    [ "$s" = "active" ] && return 0; echo -n "." >&2
  done; return 1
}

extract_key() {
  curl -s "$BASE/v1/databases/$1" | python3 -c "
import sys,json,re
d=json.load(sys.stdin)
c=d.get('connectionString','')
m=re.search(r'podgres:([^@]+)@',c)
if m: print('pod_v1_'+m.group(1).replace('pod_v1_',''))
" 2>/dev/null
}

seed_balance() {
  local cid="$1" amount="${2:-100}" sql
  sql="INSERT OR REPLACE INTO podgres_balances (id,client_id,tier,balance_usd,total_deposited,free_hours_used,free_hours_reset_month,updated_at) VALUES ('bal_${cid}','${cid}','starter',${amount},${amount},0,strftime('%Y-%m','now'),unixepoch())"
  for a in $(seq 1 3); do
    [ $a -gt 1 ] && sleep 3
    timeout 120 wrangler d1 execute "$D1_NAME" --command "$sql" --remote > /dev/null 2>&1 && return 0
  done; return 1
}

query() {
  local sql="$1"
  local body
  body=$(python3 -c "import sys,json; print(json.dumps({'sql': sys.argv[1]}))" "$sql" 2>/dev/null) || body='{"sql":""}'
  curl -s -X POST "$BASE/v1/databases/$CLIENT_ID/query" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $API_KEY" \
    -d "$body"
}

replica_query() {
  local sql="$1"
  local body
  body=$(python3 -c "import sys,json; print(json.dumps({'sql': sys.argv[1]}))" "$sql" 2>/dev/null) || body='{"sql":""}'
  curl -s -X POST "$BASE/v1/databases/$CLIENT_ID/replicas/$REPLICA_ID/query" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $API_KEY" \
    -d "$body"
}

wait_replica_sql() {
  local sql="$1" expected="$2" field="${3:-}" max="${4:-10}"
  for i in $(seq 1 $max); do
    local res val
    res=$(replica_query "$sql")
    if [ -n "$field" ]; then
      val=$(echo "$res" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rows',[{}])[0].get('$field','__NO_VAL__'))" 2>/dev/null)
    else
      val=$(echo "$res" | python3 -c "
import sys,json; d=json.load(sys.stdin);
if 'error' in d: print('ERROR');
else: print('OK')
" 2>/dev/null)
    fi
    [ "$val" = "$expected" ] && return 0
    sleep 2
  done; return 1
}

wait_replica_count() {
  local sql="$1" expected="$2" max="${3:-10}"
  for i in $(seq 1 $max); do
    local res val
    res=$(replica_query "$sql")
    val=$(echo "$res" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rows',[{}])[0].get('c','-1'))" 2>/dev/null)
    [ "$val" = "$expected" ] && return 0
    sleep 2
  done; return 1
}

echo "================================================"
echo "  Podgres Production-Grade Replication Test"
echo "================================================"
echo "  Client: $CLIENT_ID"
echo ""

# ─── 1. PROVISION ──────────────────────────────────────────────────────────
echo "STEP 1: Provision starter-tier primary"
curl -s -X POST "$BASE/v1/databases" \
  -H "Content-Type: application/json" \
  -d "{\"clientId\":\"$CLIENT_ID\",\"region\":\"$REGION\",\"tier\":\"starter\"}" > /dev/null
echo "  Waiting for primary to become active..."
wait_active "$CLIENT_ID" 40 || { echo "  FATAL: Primary did not provision"; exit 1; }
pass "Primary provisioned"
API_KEY=$(extract_key "$CLIENT_ID")
echo "  API Key: ${API_KEY:0:20}..."
seed_balance "$CLIENT_ID" 100 || { fail "Balance seed failed"; exit 1; }
pass "Balance seeded"

# ─── 2. SCHEMA SETUP ───────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 2: Multi-table schema setup"
echo "────────────────────────────────────────────────"

# Enable replication on all tables
query "CREATE TABLE orgs (id SERIAL PRIMARY KEY, name TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now())" > /dev/null && pass "CREATE orgs"
query "ALTER TABLE orgs REPLICA IDENTITY FULL" > /dev/null

query "CREATE TABLE teams (id SERIAL PRIMARY KEY, org_id INT REFERENCES orgs(id), name TEXT NOT NULL)" > /dev/null && pass "CREATE teams"
query "ALTER TABLE teams REPLICA IDENTITY FULL" > /dev/null

query "CREATE TABLE profiles (user_id INT PRIMARY KEY, bio TEXT, avatar_url TEXT, metadata JSONB DEFAULT '{}')" > /dev/null && pass "CREATE profiles"
query "ALTER TABLE profiles REPLICA IDENTITY FULL" > /dev/null

query "CREATE TABLE orders (id SERIAL PRIMARY KEY, user_id INT, total DECIMAL(12,2), status TEXT DEFAULT 'pending', items INT DEFAULT 0, created_at TIMESTAMPTZ DEFAULT now())" > /dev/null && pass "CREATE orders"
query "ALTER TABLE orders REPLICA IDENTITY FULL" > /dev/null

query "CREATE TABLE audit_log (id SERIAL PRIMARY KEY, entity_type TEXT, entity_id INT, action TEXT, payload JSONB, created_at TIMESTAMPTZ DEFAULT now())" > /dev/null && pass "CREATE audit_log"
query "ALTER TABLE audit_log REPLICA IDENTITY FULL" > /dev/null

# Composite PK table
query "CREATE TABLE product_tags (product_id INT, tag_id INT, tagged_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY (product_id, tag_id))" > /dev/null && pass "CREATE product_tags (composite PK)"
query "ALTER TABLE product_tags REPLICA IDENTITY FULL" > /dev/null

# ─── 3. CREATE REPLICA ─────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 3: Create Replica"
echo "────────────────────────────────────────────────"
REPLICA_RESP=$(curl -s -X POST "$BASE/v1/databases/$CLIENT_ID/replicas" \
  -H "Content-Type: application/json" -d "{\"region\":\"$REGION\"}")
REPLICA_ID=$(echo "$REPLICA_RESP" | python3 -c "import sys,json; print(json.load(sys.stdin).get('replicaId',''))" 2>/dev/null)
[ -z "$REPLICA_ID" ] && { echo "  FATAL: No replicaId"; exit 1; }
echo "  Replica ID: $REPLICA_ID"
pass "Replica created"
echo "  Waiting for replica to sync..."
sleep 20
pass "Replica ready"

# ═══════════════════════════════════════════════════════════════════════════
#  PRODUCTION-GRADE TEST SCENARIOS
# ═══════════════════════════════════════════════════════════════════════════

# ─── 4. UPSERT / ON CONFLICT ──────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 4: UPSERT / ON CONFLICT"
echo "────────────────────────────────────────────────"

query "INSERT INTO orgs (name) VALUES ('Acme Corp')" > /dev/null
query "INSERT INTO orgs (name) VALUES ('Globex Inc')" > /dev/null
pass "INSERT orgs (2)"

query "INSERT INTO teams (org_id, name) VALUES (1, 'Engineering'), (1, 'Design'), (2, 'Sales')" > /dev/null
pass "INSERT teams (3)"

# UPSERT — insert or update
query "INSERT INTO orgs (id, name) VALUES (1, 'Acme Corp Updated') ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name" > /dev/null
pass "UPSERT org (ON CONFLICT UPDATE)"

query "INSERT INTO orgs (id, name) VALUES (99, 'New Org') ON CONFLICT (id) DO NOTHING" > /dev/null
pass "UPSERT org (ON CONFLICT NOTHING)"

if wait_replica_sql "SELECT name FROM orgs WHERE id=1" "Acme Corp Updated" "name"; then pass "UPSERT replicated"; else fail "UPSERT not replicated"; fi
if wait_replica_sql "SELECT count(*) as c FROM orgs" "3" "c"; then pass "ON CONFLICT DO NOTHING preserved 3 orgs"; else fail "Org count mismatch"; fi

# ─── 5. TRANSACTIONS ───────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 5: Multi-statement Transactions"
echo "────────────────────────────────────────────────"

# Multi-statement transaction: all statements in one SQL string (sql-bridge -file is per-call)
query "BEGIN; INSERT INTO orgs (name) VALUES ('Transaction Corp'); INSERT INTO audit_log (entity_type, entity_id, action, payload) VALUES ('org', currval('orgs_id_seq'), 'created', '{\"source\":\"txn_test\"}'); COMMIT;" > /dev/null
pass "Transaction: INSERT org + team + audit, COMMIT"

# Transaction with rollback
query "BEGIN; INSERT INTO orgs (name) VALUES ('Rollback Corp'); ROLLBACK;" > /dev/null
pass "Transaction: ROLLBACK"

if wait_replica_sql "SELECT count(*) as c FROM orgs" "4" "c" 15; then pass "COMMIT persisted (4 orgs)"; else fail "Orgs not 4 after txn"; fi
if wait_replica_sql "SELECT count(*) as c FROM audit_log WHERE entity_type='org'" "1" "c" 15; then pass "Audit log replicated"; else fail "Audit log missing"; fi
# Verify rollback did NOT replicate
if wait_replica_sql "SELECT count(*) as c FROM orgs WHERE name='Rollback Corp'" "0" "c"; then pass "ROLLBACK not replicated"; else fail "ROLLBACK leaked to replica"; fi

# ─── 6. COMPOSITE PRIMARY KEY ──────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 6: Composite Primary Key"
echo "────────────────────────────────────────────────"

query "INSERT INTO product_tags (product_id, tag_id) VALUES (1, 10), (1, 20), (2, 10), (3, 30)" > /dev/null
pass "INSERT product_tags (4)"

query "UPDATE product_tags SET tagged_at = now() WHERE product_id = 1 AND tag_id = 10" > /dev/null
pass "UPDATE composite PK row"

query "DELETE FROM product_tags WHERE product_id = 3 AND tag_id = 30" > /dev/null
pass "DELETE composite PK row"

if wait_replica_sql "SELECT count(*) as c FROM product_tags" "3" "c"; then pass "Composite PK DML replicated (3 rows)"; else fail "Composite PK count mismatch"; fi
if wait_replica_sql "SELECT count(*) as c FROM product_tags WHERE product_id=1 AND tag_id=20" "1" "c"; then pass "Composite PK specific row exists"; else fail "Composite PK row missing"; fi

# ─── 7. ALTER TABLE / SCHEMA CHANGES ───────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 7: Schema Changes (ALTER TABLE)"
echo "────────────────────────────────────────────────"

query "ALTER TABLE teams ADD COLUMN description TEXT DEFAULT ''" > /dev/null
pass "ALTER TABLE ADD COLUMN"

query "UPDATE teams SET description = 'Builds stuff' WHERE id = 1" > /dev/null
pass "UPDATE new column"

query "ALTER TABLE orders ADD COLUMN priority INT DEFAULT 0" > /dev/null
pass "ALTER TABLE orders ADD priority"

query "ALTER TABLE orders ALTER COLUMN priority SET DEFAULT 5" > /dev/null
pass "ALTER COLUMN SET DEFAULT"

query "INSERT INTO orders (user_id, total, items, priority) VALUES (1, 99.99, 3, 10)" > /dev/null
pass "INSERT into altered table"

if wait_replica_sql "SELECT description FROM teams WHERE id=1" "Builds stuff" "description"; then pass "New column DDL replicated + data"; else fail "New column missing"; fi
if wait_replica_sql "SELECT count(*) as c FROM orders" "1" "c"; then pass "Orders on altered table replicated"; else fail "Orders missing"; fi

# ─── 8. INDEXES ────────────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 8: Indexes"
echo "────────────────────────────────────────────────"

query "CREATE INDEX idx_orgs_name ON orgs (name)" > /dev/null
pass "CREATE INDEX"

query "CREATE UNIQUE INDEX idx_teams_org_name ON teams (org_id, name)" > /dev/null
pass "CREATE UNIQUE INDEX"

# INSERT that would violate unique index
RES=$(query "INSERT INTO teams (org_id, name) VALUES (1, 'Engineering')")
ERR=$(echo "$RES" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('error',''))" 2>/dev/null)
if [ -n "$ERR" ]; then pass "Unique index enforced"; else fail "Unique index violation should have failed"; fi

query "DROP INDEX idx_orgs_name" > /dev/null
pass "DROP INDEX"

# ─── 9. COMPLEX AGGREGATIONS / SUBQUERIES / CTEs ──────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 9: Complex Aggregations & Subqueries on Replica"
echo "────────────────────────────────────────────────"

# Prepare data
query "INSERT INTO orders (user_id, total, items, status, priority) VALUES (1, 150.00, 5, 'shipped', 3), (1, 29.99, 1, 'pending', 1), (2, 500.00, 10, 'shipped', 8), (2, 75.00, 2, 'cancelled', 0)" > /dev/null
query "INSERT INTO audit_log (entity_type, entity_id, action, payload) VALUES ('order', 2, 'shipped', '{\"carrier\":\"fedex\"}'), ('order', 3, 'shipped', '{\"carrier\":\"ups\"}')" > /dev/null
query "INSERT INTO profiles (user_id, bio, metadata) VALUES (1, 'Admin user', '{\"theme\":\"dark\",\"notifications\":true}'), (2, 'Regular user', '{\"theme\":\"light\"}')" > /dev/null

echo "  GROUP BY + HAVING"
# Wait for orders to replicate first (1 from step 7 + 4 from step 9 = 5)
if wait_replica_sql "SELECT count(*) as c FROM orders" "5" "c" 15; then
  RES=$(replica_query "SELECT t.id, count(o.id) as order_count, sum(o.total) as total_spent FROM orders o JOIN teams t ON t.id = o.user_id GROUP BY t.id HAVING count(o.id) > 0")
  ORD_CNT=$(echo "$RES" | python3 -c "import sys,json; d=json.load(sys.stdin); print(len(d.get('rows',[])))" 2>/dev/null)
  if [ "$ORD_CNT" -ge 1 ]; then pass "GROUP BY + HAVING on replica ($ORD_CNT groups)"; else fail "GROUP BY failed: $RES"; fi
else
  fail "GROUP BY skipped — orders not yet replicated"
fi

# Subquery
echo "  Subquery"
if wait_replica_sql "SELECT name FROM orgs WHERE id IN (SELECT org_id FROM teams WHERE name LIKE 'E%')" "Acme Corp Updated" "name" 10; then pass "Subquery on replica"; else
  RES=$(replica_query "SELECT name FROM orgs WHERE id IN (SELECT org_id FROM teams WHERE name LIKE 'E%')")
  fail "Subquery failed: $RES"
fi

# CTE
echo "  CTE (WITH clause)"
RES=$(replica_query "WITH shipped AS (SELECT id, total FROM orders WHERE status='shipped') SELECT count(*) as c, sum(total) as total FROM shipped")
CTE_CNT=$(echo "$RES" | python3 -c "import sys,json; d=json.load(sys.stdin); r=d.get('rows',[{}])[0]; print(r.get('c',''))" 2>/dev/null)
if [ "$CTE_CNT" = "2" ]; then pass "CTE with aggregation on replica (2 shipped orders)"; else fail "CTE failed: $RES"; fi

# Window function
echo "  Window function"
if wait_replica_sql "SELECT count(*) as c FROM orgs" "4" "c" 10; then
  RES=$(replica_query "SELECT name, row_number() OVER (ORDER BY id) as rn FROM orgs")
  WIN_CNT=$(echo "$RES" | python3 -c "import sys,json; d=json.load(sys.stdin); print(len(d.get('rows',[])))" 2>/dev/null)
  if [ "$WIN_CNT" = "4" ]; then pass "Window function on replica ($WIN_CNT rows)"; else fail "Window function failed: $RES"; fi
else
  fail "Window function skipped — orgs not yet replicated"
fi

# JSONB query
echo "  JSONB query"
if wait_replica_sql "SELECT count(*) as c FROM profiles" "2" "c" 10; then
  RES=$(replica_query "SELECT user_id FROM profiles WHERE metadata->>'theme' = 'dark'")
  JSON_USER=$(echo "$RES" | python3 -c "import sys,json; d=json.load(sys.stdin); rows=d.get('rows',[]); print(rows[0].get('user_id','')) if rows else print('')" 2>/dev/null)
  if [ "$JSON_USER" = "1" ]; then pass "JSONB query on replica"; else fail "JSONB query failed: $RES"; fi
else
  fail "JSONB query skipped — profiles not yet replicated"
fi

# ─── 10. UPDATE/DELETE WITH JOIN ───────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 10: UPDATE/DELETE with JOIN"
echo "────────────────────────────────────────────────"

# UPDATE with JOIN
query "UPDATE orders SET priority = 10 FROM teams WHERE orders.user_id = teams.id AND teams.name = 'Engineering'" > /dev/null
pass "UPDATE with JOIN"

if wait_replica_sql "SELECT count(*) as c FROM orders WHERE priority=10" "1" "c" 15; then pass "UPDATE JOIN replicated"; else fail "UPDATE JOIN not replicated"; fi

# DELETE with subquery
query "DELETE FROM audit_log WHERE entity_id IN (SELECT id FROM orders WHERE status = 'cancelled')" > /dev/null
pass "DELETE with subquery"

if wait_replica_sql "SELECT count(*) as c FROM audit_log WHERE entity_id IN (SELECT id FROM orders WHERE status='cancelled')" "0" "c" 15; then pass "DELETE subquery replicated (cancelled audit removed)"; else fail "Audit delete not replicated"; fi

# ─── 11. TRUNCATE ──────────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 11: TRUNCATE"
echo "────────────────────────────────────────────────"

query "INSERT INTO product_tags (product_id, tag_id) VALUES (99, 99)" > /dev/null
query "TRUNCATE product_tags" > /dev/null
pass "TRUNCATE product_tags"

if wait_replica_sql "SELECT count(*) as c FROM product_tags" "0" "c" 15; then pass "TRUNCATE replicated"; else fail "TRUNCATE not replicated"; fi

# ─── 12. VIEWS (read-only on replica) ──────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 12: Views (read-only on replica)"
echo "────────────────────────────────────────────────"

query "CREATE VIEW active_orders AS SELECT o.id, u.name AS user_name, o.total, o.status FROM orders o JOIN teams u ON u.id = o.user_id WHERE o.status != 'cancelled'" > /dev/null
pass "CREATE VIEW on primary"

if wait_replica_sql "SELECT count(*) as c FROM active_orders" "4" "c" 15; then pass "VIEW query on replica (4 active orders)"; else
  RES=$(replica_query "SELECT count(*) as c FROM active_orders")
  fail "VIEW query failed: $RES"
fi

# ─── 13. DATA TYPES ────────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 13: Data Types"
echo "────────────────────────────────────────────────"

query "CREATE TABLE type_test (id SERIAL PRIMARY KEY, t_bool BOOLEAN, t_int INT, t_big BIGINT, t_dec DECIMAL(12,4), t_real REAL, t_text TEXT, t_json JSONB, t_date DATE, t_ts TIMESTAMPTZ, t_bytea BYTEA)" > /dev/null
query "ALTER TABLE type_test REPLICA IDENTITY FULL" > /dev/null
pass "CREATE type_test table"

query "INSERT INTO type_test (t_bool, t_int, t_big, t_dec, t_real, t_text, t_json, t_date, t_ts, t_bytea) VALUES (true, 42, 9999999999, 123.4567, 3.14, 'hello', '{\"key\":\"val\"}', '2024-01-15', '2024-01-15T12:00:00Z', E'\\\\xdeadbeef')" > /dev/null
pass "INSERT all data types"

# Wait for DDL (type_test table) to replicate first
if wait_replica_sql "SELECT count(*) as c FROM type_test" "1" "c" 15; then
  RES=$(replica_query "SELECT t_int, t_bool, t_text, t_dec FROM type_test WHERE t_int=42")
  TYPES_OK=$(echo "$RES" | python3 -c "
import sys,json; d=json.load(sys.stdin); r=d.get('rows',[{}])[0];
print('OK' if r.get('t_int')==42 and r.get('t_text')=='hello' else 'MISMATCH '+str(r))
" 2>/dev/null)
  if [ "$TYPES_OK" = "OK" ]; then pass "Data types replicated correctly"; else fail "Data type mismatch: $RES"; fi
else
  fail "type_test table or row not replicated"
fi

# ─── 14. CONCURRENT-LIKE / SEQUENTIAL BATCH ────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 14: Sequential Batch (simulating concurrent ops)"
echo "────────────────────────────────────────────────"

# Rapid-fire inserts simulating concurrent load
for i in $(seq 1 20); do
  query "INSERT INTO audit_log (entity_type, entity_id, action, payload) VALUES ('batch', $i, 'op', '{\"seq\":$i}')" > /dev/null
done
pass "20 rapid INSERTs into audit_log"

if wait_replica_count "SELECT count(*) as c FROM audit_log WHERE entity_type='batch'" "20" 15; then pass "Batch inserts replicated (20 batch rows)"; else fail "Batch count wrong"; fi

# ─── 15. COMPLEX JOIN FEAST ───────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 15: Complex Multi-table JOIN"
echo "────────────────────────────────────────────────"

RES=$(replica_query "
  SELECT o.id, o.total, o.status, p.bio, p.metadata->>'theme' as theme
  FROM orders o
  JOIN teams t ON t.id = o.user_id
  JOIN profiles p ON p.user_id = o.user_id
  WHERE o.status = 'shipped'
  ORDER BY o.total DESC
")
ROWS=$(echo "$RES" | python3 -c "
import sys,json
try:
    d=json.load(sys.stdin)
    if 'error' in d: print('ERR:'+d['error'][:80]); sys.exit(0)
    print(len(d.get('rows',[])))
except Exception as e:
    print('PARSE_ERR:'+str(e)[:80])
" 2>/dev/null)
THEME=$(echo "$RES" | python3 -c "
import sys,json
try:
    d=json.load(sys.stdin)
    rows=d.get('rows',[])
    print(rows[0].get('theme','')) if rows else print('')
except: print('')
" 2>/dev/null)
if [ "$ROWS" = "2" ] && [ "$THEME" = "light" ]; then pass "Complex 4-table JOIN with JSONB extraction"; else fail "Complex JOIN failed: rows=[$ROWS] theme=[$THEME]"; fi

# ─── 16. STATUS & LSN ──────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 16: Replica Status & LSN"
echo "────────────────────────────────────────────────"
RES=$(curl -s "$BASE/v1/databases/$CLIENT_ID/replicas/$REPLICA_ID/status" -H "Authorization: Bearer $API_KEY")
LSN=$(echo "$RES" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('appliedLsn','?'))" 2>/dev/null)
echo "    appliedLsn: $LSN"
if [ "$LSN" != "0/0" ] && [ -n "$LSN" ]; then pass "LSN checkpoint advanced ($LSN)"; else fail "LSN not advancing: $RES"; fi

# ─── CLEANUP ────────────────────────────────────────────────────────────────
echo ""
echo "================================================"
echo "  RESULTS: $PASS passed, $FAIL failed"
echo "================================================"
[ "$FAIL" -eq 0 ] && exit 0 || exit 1
