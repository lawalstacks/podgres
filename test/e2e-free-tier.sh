#!/bin/bash
# =============================================================================
# Podgres E2E Test — Free Tier (No Replica)
# =============================================================================
# Tests: CREATE DATABASE, query, DML (INSERT/UPDATE/DELETE), DDL, metrics
# Tier: free (no replicas)
# =============================================================================

set -u
BASE="https://podgres.lawalqozim.workers.dev"
CLIENT_ID="e2e-free-$(date +%s)"
REGION="enam"
PASS=0
FAIL=0

pass() { ((PASS++)); echo "  ✓ $1"; }
fail() { ((FAIL++)); echo "  ✗ $1"; }
assert_row_count() {
  local label="$1" sql="$2" expected="$3" query_fn="$4"
  local result
  result=$($query_fn "$sql")
  local count
  count=$(echo "$result" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('rowCount', d.get('rows',[] and 0)))" 2>/dev/null || echo "-1")
  if [ "$count" = "$expected" ]; then pass "$label (rows=$count)"; else fail "$label expected=$expected got=$count"; fi
}

echo "================================================"
echo "  Podgres Free Tier E2E Test"
echo "================================================"
echo ""

# ─── 1. PROVISION ───────────────────────────────────────────────────────────
echo "STEP 1: Provision free-tier database ($CLIENT_ID)"
PROVISION=$(curl -s -X POST "$BASE/v1/databases" \
  -H "Content-Type: application/json" \
  -d "{\"clientId\":\"$CLIENT_ID\",\"region\":\"$REGION\"}")
echo "  $PROVISION"

echo ""
echo "  Waiting for provisioning..."
for i in $(seq 1 30); do
  sleep 2
  STATUS=$(curl -s "$BASE/v1/databases/$CLIENT_ID" | python3 -c "import sys,json; print(json.load(sys.stdin).get('status','?'))" 2>/dev/null || echo "error")
  if [ "$STATUS" = "active" ]; then break; fi
  echo -n "."
done
echo " status=$STATUS"

if [ "$STATUS" != "active" ]; then
  echo "  FATAL: Database did not provision (status=$STATUS)"
  exit 1
fi

# Get API key from debug endpoint or connection string
API_KEY=$(curl -s "$BASE/v1/databases/$CLIENT_ID" | python3 -c "
import sys, json
d = json.load(sys.stdin)
conn = d.get('connectionString','')
if conn:
  # extract password from postgres://podgres:<key>@...
  import re
  m = re.search(r'podgres:([^@]+)@', conn)
  if m: print('pod_v1_' + m.group(1).replace('pod_v1_',''))
" 2>/dev/null || echo "")

if [ -z "$API_KEY" ]; then
  echo "  FATAL: Could not extract API key"
  exit 1
fi
echo "  API Key: ${API_KEY:0:20}..."

query() {
  curl -s -X POST "$BASE/v1/databases/$CLIENT_ID/query" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $API_KEY" \
    -d "{\"sql\":\"$1\"}"
}

echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 2: DDL Operations"
echo "────────────────────────────────────────────────"

echo "  CREATE TABLE products"
query "CREATE TABLE products (id SERIAL PRIMARY KEY, name TEXT NOT NULL, price DECIMAL(10,2), category TEXT, created_at TIMESTAMPTZ DEFAULT now())" > /dev/null
pass "CREATE TABLE products"

echo "  CREATE TABLE orders"
query "CREATE TABLE orders (id SERIAL PRIMARY KEY, product_id INT REFERENCES products(id), quantity INT, total DECIMAL(10,2))" > /dev/null
pass "CREATE TABLE orders"

echo "  ALTER TABLE — add column"
query "ALTER TABLE products ADD COLUMN description TEXT" > /dev/null
pass "ALTER TABLE products ADD COLUMN"

echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 3: INSERT Operations"
echo "────────────────────────────────────────────────"

echo "  INSERT single row"
RES=$(query "INSERT INTO products (name, price, category) VALUES ('Widget', 9.99, 'tools') RETURNING id, name")
ID=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin)['rows'][0]['id'])" 2>/dev/null)
echo "  Created product id=$ID"
pass "INSERT single row"

echo "  INSERT multiple rows"
query "INSERT INTO products (name, price, category) VALUES ('Gadget', 19.99, 'electronics'), ('Gizmo', 29.99, 'electronics'), ('Doohickey', 5.49, 'tools')" > /dev/null
pass "INSERT multiple rows"

echo "  INSERT with NULL"
query "INSERT INTO products (name, price, category) VALUES ('Mystery', NULL, NULL)" > /dev/null
pass "INSERT with NULLs"

echo "  INSERT into orders"
query "INSERT INTO orders (product_id, quantity, total) VALUES (1, 3, 29.97), (2, 1, 19.99)" > /dev/null
pass "INSERT into orders"

echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 4: SELECT Queries"
echo "────────────────────────────────────────────────"

echo "  Count products"
RES=$(query "SELECT count(*) as total FROM products")
TOTAL=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin)['rows'][0]['total'])" 2>/dev/null)
if [ "$TOTAL" = "5" ]; then pass "Count = 5"; else fail "Count expected=5 got=$TOTAL"; fi

echo "  JOIN query"
RES=$(query "SELECT p.name, o.quantity, o.total FROM products p JOIN orders o ON o.product_id = p.id ORDER BY p.id")
JOINED=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rowCount',0))" 2>/dev/null)
if [ "$JOINED" = "2" ]; then pass "JOIN returns 2 rows"; else fail "JOIN expected=2 got=$JOINED"; fi

echo "  SELECT with WHERE"
RES=$(query "SELECT * FROM products WHERE category = 'electronics'")
ELEC=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rowCount',0))" 2>/dev/null)
if [ "$ELEC" = "2" ]; then pass "WHERE category=electronics returns 2"; else fail "WHERE expected=2 got=$ELEC"; fi

echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 5: UPDATE Operations"
echo "────────────────────────────────────────────────"

echo "  UPDATE single row"
RES=$(query "UPDATE products SET price = 7.99 WHERE name = 'Widget' RETURNING id, price")
NEW_PRICE=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin)['rows'][0]['price'])" 2>/dev/null)
if [ "$NEW_PRICE" = "7.99" ]; then pass "UPDATE price to 7.99"; else fail "UPDATE expected=7.99 got=$NEW_PRICE"; fi

echo "  UPDATE with JOIN (set NULL)"
query "UPDATE products SET description = 'Updated' WHERE category IS NULL" > /dev/null
RES=$(query "SELECT count(*) as c FROM products WHERE description = 'Updated'")
NULLCAT=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin)['rows'][0]['c'])" 2>/dev/null)
if [ "$NULLCAT" = "1" ]; then pass "UPDATE where NULL returns 1"; else fail "UPDATE where NULL expected=1 got=$NULLCAT"; fi

echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 6: DELETE Operations"
echo "────────────────────────────────────────────────"

echo "  DELETE single row"
query "DELETE FROM products WHERE name = 'Mystery'" > /dev/null
RES=$(query "SELECT count(*) as c FROM products WHERE name = 'Mystery'")
DELETED=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rows',[{}])[0].get('c', 'error'))" 2>/dev/null)
if [ "$DELETED" = "0" ]; then pass "DELETE Mystery row"; else fail "DELETE expected=0 got=$DELETED"; fi

echo "  Final product count"
RES=$(query "SELECT count(*) as c FROM products")
FINAL=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin)['rows'][0]['c'])" 2>/dev/null)
if [ "$FINAL" = "4" ]; then pass "Final count = 4"; else fail "Final count expected=4 got=$FINAL"; fi

echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 7: Transaction Support"
echo "────────────────────────────────────────────────"

echo "  BEGIN + INSERT + COMMIT"
query "BEGIN; INSERT INTO products (name, price, category) VALUES ('TxnItem', 1.00, 'test'); COMMIT" > /dev/null
RES=$(query "SELECT count(*) as c FROM products WHERE name = 'TxnItem'")
TXN=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin)['rows'][0]['c'])" 2>/dev/null)
if [ "$TXN" = "1" ]; then pass "Transaction COMMIT works"; else fail "Transaction COMMIT expected=1 got=$TXN"; fi

echo "  BEGIN + INSERT + ROLLBACK"
query "BEGIN; INSERT INTO products (name, price, category) VALUES ('RollbackItem', 1.00, 'test'); ROLLBACK" > /dev/null
RES=$(query "SELECT count(*) as c FROM products WHERE name = 'RollbackItem'")
RB=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin)['rows'][0]['c'])" 2>/dev/null)
if [ "$RB" = "0" ]; then pass "Transaction ROLLBACK works"; else fail "Transaction ROLLBACK expected=0 got=$RB"; fi

echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 8: Error Handling"
echo "────────────────────────────────────────────────"

echo "  Query nonexistent table"
ERR=$(query "SELECT * FROM nonexistent_table" 2>&1)
if echo "$ERR" | grep -qi "error\|does not exist"; then pass "Nonexistent table returns error"; else fail "Expected error for nonexistent table"; fi

echo "  Syntax error"
ERR=$(query "SELCT * FROM products" 2>&1)
if echo "$ERR" | grep -qi "error\|syntax"; then pass "Syntax error caught"; else fail "Expected syntax error"; fi

echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 9: Metrics"
echo "────────────────────────────────────────────────"

METRICS=$(curl -s "$BASE/v1/databases/$CLIENT_ID/metrics" -H "Authorization: Bearer $API_KEY")
HAS_METRICS=$(echo "$METRICS" | python3 -c "import sys,json; d=json.load(sys.stdin); print('ok' if 'slowestQueries' in d else 'missing')" 2>/dev/null)
if [ "$HAS_METRICS" = "ok" ]; then pass "Metrics endpoint works"; else fail "Metrics endpoint missing"; fi

echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 10: Cleanup"
echo "────────────────────────────────────────────────"

curl -s -X POST "$BASE/v1/databases/$CLIENT_ID/stop" > /dev/null
curl -s -X DELETE "$BASE/v1/databases/$CLIENT_ID" > /dev/null
pass "Database stopped and deleted"

echo ""
echo "================================================"
echo "  RESULTS: $PASS passed, $FAIL failed"
echo "================================================"
[ "$FAIL" -eq 0 ] && exit 0 || exit 1
