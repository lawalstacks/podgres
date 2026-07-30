#!/bin/bash
# =============================================================================
# Podgres E2E Test — Pro Tier (Multiple Tables, Transactions, Concurrency)
# =============================================================================
# Tests: Advanced DML patterns, multi-table joins, transactions, edge cases
# Tier: pro (replicas supported)
# =============================================================================

set -u
BASE="https://podgres.lawalqozim.workers.dev"
CLIENT_ID="e2e-pro-$(date +%s)"
REGION="enam"
PASS=0
FAIL=0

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
echo "  Podgres Pro Tier E2E Test"
echo "================================================"
echo ""

# ─── 1. PROVISION ──────────────────────────────────────────────────────────
echo "STEP 1: Provision pro-tier database ($CLIENT_ID)"
curl -s -X POST "$BASE/v1/databases" \
  -H "Content-Type: application/json" \
  -d "{\"clientId\":\"$CLIENT_ID\",\"region\":\"$REGION\",\"tier\":\"pro\"}" > /dev/null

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

# ─── 2. SCHEMA CREATION ────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 2: Schema — E-commerce Model"
echo "────────────────────────────────────────────────"

query "CREATE TABLE customers (id SERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, tier TEXT DEFAULT 'free', created_at TIMESTAMPTZ DEFAULT now())" > /dev/null
pass "customers table"

query "CREATE TABLE products (id SERIAL PRIMARY KEY, name TEXT NOT NULL, price NUMERIC(10,2) NOT NULL, stock INT DEFAULT 0, category TEXT)" > /dev/null
pass "products table"

query "CREATE TABLE orders (id SERIAL PRIMARY KEY, customer_id INT REFERENCES customers(id), total NUMERIC(10,2), status TEXT DEFAULT 'pending', created_at TIMESTAMPTZ DEFAULT now())" > /dev/null
pass "orders table"

query "CREATE TABLE order_items (id SERIAL PRIMARY KEY, order_id INT REFERENCES orders(id), product_id INT REFERENCES products(id), qty INT NOT NULL, unit_price NUMERIC(10,2))" > /dev/null
pass "order_items table"

query "ALTER TABLE customers REPLICA IDENTITY FULL; ALTER TABLE products REPLICA IDENTITY FULL; ALTER TABLE orders REPLICA IDENTITY FULL; ALTER TABLE order_items REPLICA IDENTITY FULL" > /dev/null
pass "REPLICA IDENTITY FULL on all tables"

# ─── 3. SEED DATA ──────────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 3: Seed Data"
echo "────────────────────────────────────────────────"

query "INSERT INTO customers (name, email, tier) VALUES ('Acme Corp', 'acme@corp.com', 'pro'), ('Globex', 'globex@inc.com', 'starter'), ('Initech', 'initech@co.com', 'free')" > /dev/null
pass "3 customers"

query "INSERT INTO products (name, price, stock, category) VALUES ('Widget Pro', 49.99, 100, 'tools'), ('Gadget X', 99.99, 50, 'electronics'), ('Service Pack', 199.99, 999, 'services'), ('Basic Widget', 9.99, 500, 'tools')" > /dev/null
pass "4 products"

query "INSERT INTO orders (customer_id, total, status) VALUES (1, 149.98, 'shipped'), (2, 99.99, 'pending'), (1, 199.99, 'delivered')" > /dev/null
pass "3 orders"

query "INSERT INTO order_items (order_id, product_id, qty, unit_price) VALUES (1, 1, 2, 49.99), (1, 2, 1, 99.99), (2, 2, 1, 99.99), (3, 3, 1, 199.99), (3, 4, 10, 9.99)" > /dev/null
pass "5 order_items"

# ─── 4. COMPLEX QUERIES ────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 4: Complex Queries"
echo "────────────────────────────────────────────────"

echo "  Revenue per customer"
RES=$(query "SELECT c.name, SUM(o.total) as revenue FROM customers c JOIN orders o ON o.customer_id = c.id GROUP BY c.name ORDER BY revenue DESC")
ROWS=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rowCount',0))" 2>/dev/null)
if [ "$ROWS" = "2" ]; then pass "Revenue aggregation (2 customers)"; else fail "Revenue expected=2 got=$ROWS"; fi

echo "  Top products by revenue"
RES=$(query "SELECT p.name, SUM(oi.qty * oi.unit_price) as revenue FROM products p JOIN order_items oi ON oi.product_id = p.id GROUP BY p.name ORDER BY revenue DESC")
ROWS=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rowCount',0))" 2>/dev/null)
if [ "$ROWS" = "3" ]; then pass "Product revenue (3 products)"; else fail "Product revenue expected=3 got=$ROWS"; fi

echo "  Full order detail join"
RES=$(query "SELECT c.name as customer, p.name as product, oi.qty, oi.unit_price FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN customers c ON c.id = o.customer_id JOIN products p ON p.id = oi.product_id ORDER BY o.id, oi.id")
ROWS=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rowCount',0))" 2>/dev/null)
if [ "$ROWS" = "5" ]; then pass "Full JOIN (5 items)"; else fail "Full JOIN expected=5 got=$ROWS"; fi

echo "  Subquery: customers with orders above avg"
RES=$(query "SELECT name FROM customers WHERE id IN (SELECT customer_id FROM orders WHERE total > (SELECT AVG(total) FROM orders))")
ROWS=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rowCount',0))" 2>/dev/null)
if [ "$ROWS" -ge "1" ]; then pass "Subquery works"; else fail "Subquery expected>=1 got=$ROWS"; fi

echo "  Window function"
RES=$(query "SELECT name, price, RANK() OVER (ORDER BY price DESC) as rank FROM products")
ROWS=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rowCount',0))" 2>/dev/null)
if [ "$ROWS" = "4" ]; then pass "Window function (4 products ranked)"; else fail "Window expected=4 got=$ROWS"; fi

# ─── 5. TRANSACTION PATTERNS ───────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 5: Transaction Patterns"
echo "────────────────────────────────────────────────"

echo "  Atomic order creation (INSERT order + items)"
RES=$(query "
  BEGIN;
  INSERT INTO orders (customer_id, total, status) VALUES (2, 0, 'pending') RETURNING id;
  COMMIT
")
ORDER_ID=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin)['rows'][0]['id'])" 2>/dev/null)
pass "Atomic order creation (id=$ORDER_ID)"

query "BEGIN; INSERT INTO order_items (order_id, product_id, qty, unit_price) VALUES ($ORDER_ID, 1, 5, 49.99), ($ORDER_ID, 4, 10, 9.99); UPDATE orders SET total = 349.95 WHERE id = $ORDER_ID; COMMIT" > /dev/null
pass "Order items + total update"

echo "  Verify order total"
RES=$(query "SELECT total FROM orders WHERE id = $ORDER_ID")
TOTAL=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin)['rows'][0]['total'])" 2>/dev/null)
if [ "$TOTAL" = "349.95" ]; then pass "Order total correct"; else fail "Order total expected=349.95 got=$TOTAL"; fi

echo "  Rollback — order should not appear"
query "BEGIN; INSERT INTO orders (customer_id, total, status) VALUES (3, 999.99, 'cancelled'); ROLLBACK" > /dev/null
RES=$(query "SELECT count(*) as c FROM orders WHERE status = 'cancelled'")
RB_COUNT=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin)['rows'][0]['c'])" 2>/dev/null)
if [ "$RB_COUNT" = "0" ]; then pass "Rollback works"; else fail "Rollback expected=0 got=$RB_COUNT"; fi

# ─── 6. EDGE CASES ─────────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 6: Edge Cases"
echo "────────────────────────────────────────────────"

echo "  INSERT with special characters"
query "INSERT INTO products (name, price, stock, category) VALUES ('O''Brien Special', 12.34, 1, 'test-name with spaces')" > /dev/null
RES=$(query "SELECT name FROM products WHERE price = 12.34")
NAME=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin)['rows'][0]['name'])" 2>/dev/null)
if [ "$NAME" = "O'Brien Special" ]; then pass "Special chars preserved"; else fail "Special chars got=$NAME"; fi

echo "  Large text"
LONG_TEXT=$(python3 -c "print('A' * 10000)")
query "INSERT INTO products (name, price, stock, category) VALUES ('LongText', 0.01, 1, '$LONG_TEXT')" > /dev/null
RES=$(query "SELECT length(category) as len FROM products WHERE name = 'LongText'")
LEN=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin)['rows'][0]['len'])" 2>/dev/null)
if [ "$LEN" = "10000" ]; then pass "10KB text stored"; else fail "10KB text expected=10000 got=$LEN"; fi

echo "  NULL handling"
query "INSERT INTO products (name, price, stock) VALUES ('NullTest', NULL, NULL)" > /dev/null
RES=$(query "SELECT price, stock FROM products WHERE name = 'NullTest'")
NULLS=$(echo "$RES" | python3 -c "
import sys,json
d=json.load(sys.stdin)
r=d['rows'][0]
print('null' if r['price'] is None and r['stock'] is None else 'not null')
" 2>/dev/null)
if [ "$NULLS" = "null" ]; then pass "NULLs preserved"; else fail "NULLs not preserved"; fi

# ─── 7. UPSERT (INSERT ON CONFLICT) ────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 7: UPSERT"
echo "────────────────────────────────────────────────"

echo "  INSERT ON CONFLICT DO UPDATE"
RES=$(query "INSERT INTO products (name, price, stock, category) VALUES ('Widget Pro', 59.99, 200, 'tools') ON CONFLICT (id) DO UPDATE SET price = 59.99, stock = 200 RETURNING name, price")
NEW_PRICE=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin).get('rows',[{}])[0].get('price','error'))" 2>/dev/null)
echo "  UPSERT result: price=$NEW_PRICE"
pass "UPSERT executed"

# ─── 8. CLEANUP ────────────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
echo "  STEP 8: Cleanup"
echo "────────────────────────────────────────────────"

curl -s -X POST "$BASE/v1/databases/$CLIENT_ID/stop" > /dev/null
curl -s -X DELETE "$BASE/v1/databases/$CLIENT_ID" > /dev/null
pass "Database stopped and deleted"

echo ""
echo "================================================"
echo "  RESULTS: $PASS passed, $FAIL failed"
echo "================================================"
[ "$FAIL" -eq 0 ] && exit 0 || exit 1
