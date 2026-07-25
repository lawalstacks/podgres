# Podgres Merge — Production-Grade Branch-to-Cloud Migration

**Status**: Design Phase
**Date**: 2026-07-24
**Author**: Miiglu LTD

---

## 1. Overview

`podgres merge` diffs a source database against a target database and generates safe migration SQL to transform the target into the source state.

### Core Value

- **Zero data loss** — dependency-ordered, transactional migrations
- **Zero downtime** — online operations where possible (CONCURRENTLY indexes)
- **Zero surprises** — risk assessment, dry-run mode, verification
- **Full coverage** — schema + data changes, all PostgreSQL object types
- **Flexible targeting** — merge to any branch (local → cloud, cloud → cloud, cloud → main)

### User Flow — Gitflow for Databases

```bash
# 1. Create branch from production snapshot
podgres dev --branch feat

# 2. Make changes locally (psql, IDE, ORM)
psql postgresql://postgres@localhost:5432/feat

# 3. Preview migration to staging (dry-run)
podgres merge --branch feat --into staging

# 4. Apply migration to staging
podgres merge --branch feat --into staging --apply

# 5. Test on staging...

# 6. Promote staging to production
podgres merge staging --into main --apply

# 7. Verify production
podgres merge staging --into main --verify
```

### Branch Types

| Source | Target | Command | Use Case |
|--------|--------|---------|----------|
| Local branch | Cloud branch | `podgres merge --branch feat --into staging` | Push local changes to cloud |
| Local branch | Main (production) | `podgres merge --branch feat --into main` | Push directly to production |
| Cloud branch | Main (production) | `podgres merge staging --into main` | Promote staging to production |
| Cloud branch | Cloud branch | `podgres merge feat --into staging` | Merge between cloud branches |

---

## 2. Architecture

### High-Level Flow

```
podgres merge --branch feat --into staging

┌─────────────────────────────────────────────────────────────┐
│  CLI                                                        │
│                                                             │
│  1. Resolve source: local branch "feat" (PGlite)           │
│  2. Resolve target: cloud branch "staging" (Podgres)       │
│  3. Connect to source (localhost:5432/feat)                 │
│  4. Connect to target (Worker URL + staging API key)        │
│  5. Introspect both schemas (pg_catalog queries)            │
│  6. Diff schemas → SchemaDiff                               │
│  7. Generate migration SQL (dependency-ordered, risk-rated) │
│  8. Show preview to user                                    │
│  9. If --apply: execute via HTTP query API                   │
│  10. Re-introspect to verify                                 │
│  11. Show summary                                           │
└─────────────────────────────────────────────────────────────┘
```

### Source Resolution

The CLI determines the source database:

```
Source Resolution:
  --branch <name>     → Local PGlite branch (localhost:5432/<name>)
  <name> (no --branch) → Cloud branch (Worker URL + branch API key)

Examples:
  --branch feat       → Local PGlite at localhost:5432/feat
  staging             → Cloud branch "staging" (requires branch exists)
```

### Target Resolution

The CLI determines the target database:

```
Target Resolution:
  --into <name>       → Cloud branch or main
  (no --into)         → Default: main (production)

Examples:
  --into staging      → Cloud branch "staging"
  --into main         → Production database
  (omitted)           → Production database
```

### Database Connections

```
Source (Local PGlite)
  ├── Connection: postgresql://postgres@localhost:5432/<branch>
  ├── Transport: Standard PG wire protocol (pg-gateway TCP)
  └── Library: node-postgres (pg)

Source (Cloud Branch)
  ├── Connection: postgresql://podgres:<apiKey>@<worker-host>/<branch-db>
  ├── Transport: WebSocket (@podgres/pg)
  └── Library: @podgres/pg (drop-in pg replacement)

Target (Cloud Branch / Main)
  ├── Connection: postgresql://podgres:<apiKey>@<worker-host>/<target-db>
  ├── Transport: WebSocket (@podgres/pg)
  └── Library: @podgres/pg (drop-in pg replacement)
```

### Schema Introspection

Both databases are queried via PostgreSQL's `pg_catalog` system tables:

```sql
-- Tables
SELECT c.relname AS table_name, pg_catalog.pg_get_userbyid(c.relowner) AS owner
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'r' AND n.nspname = 'public';

-- Columns
SELECT a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod),
       a.attnotnull, pg_catalog.pg_get_expr(d.adbin, d.adrelid)
FROM pg_attribute a
LEFT JOIN pg_attrdef d ON a.attrelid = d.adrelid AND a.attnum = d.adtnum
WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped;

-- Indexes
SELECT i.relname AS index_name, pg_get_indexdef(i.oid)
FROM pg_index ix
JOIN pg_class i ON i.oid = ix.indexrelid
WHERE ix.indrelid = $1;

-- Constraints
SELECT conname, contype, pg_get_constraintdef(oid)
FROM pg_constraint
WHERE conrelid = $1;

-- Views, functions, triggers, sequences, enums, etc.
```

---

## 3. Schema Diffing

### Object Types Covered

| Object Type | Diff Method | Risk Level |
|------------|-------------|------------|
| **Tables** | CREATE/DROP/ALTER | HIGH (DROP) |
| **Columns** | ADD/ALTER/DROP | HIGH (DROP) |
| **Indexes** | CREATE/DROP | MEDIUM |
| **Constraints** | ADD/DROP (PK, FK, UNIQUE, CHECK) | HIGH (DROP PK/FK) |
| **Enums** | ADD/DROP values | HIGH (DROP value) |
| **Sequences** | CREATE/DROP | LOW |
| **Views** | DROP + CREATE | MEDIUM |
| **Functions** | DROP + CREATE | MEDIUM |
| **Triggers** | DROP + CREATE | MEDIUM |
| **RLS Policies** | DROP + CREATE | MEDIUM |
| **Extensions** | CREATE | LOW |

### Diff Output Structure

```typescript
interface SchemaDiff {
  tables: {
    added: TableDefinition[];
    removed: TableDefinition[];
    modified: {
      name: string;
      columns: {
        added: ColumnDefinition[];
        removed: ColumnDefinition[];
        modified: ColumnDiff[];
      };
      indexes: {
        added: IndexDefinition[];
        removed: IndexDefinition[];
      };
      constraints: {
        added: ConstraintDefinition[];
        removed: ConstraintDefinition[];
      };
    }[];
  };
  enums: {
    added: EnumDefinition[];
    removed: EnumDefinition[];
    modified: {
      name: string;
      addedValues: string[];
      removedValues: string[];
    }[];
  };
  views: {
    added: ViewDefinition[];
    removed: ViewDefinition[];
    modified: ViewDefinition[];
  };
  functions: {
    added: FunctionDefinition[];
    removed: FunctionDefinition[];
    modified: FunctionDefinition[];
  };
  sequences: {
    added: SequenceDefinition[];
    removed: SequenceDefinition[];
  };
  extensions: {
    added: ExtensionDefinition[];
    removed: ExtensionDefinition[];
  };
}
```

---

## 4. Data Diffing

### Approach: Smart Row Comparison

Don't compare every row. Use a tiered approach:

#### Tier 1: Count Check (Fast, O(1))

```sql
-- Both databases
SELECT COUNT(*) FROM table_name;

-- If counts match → skip detailed diff for this table
-- If counts differ → proceed to Tier 2
```

#### Tier 2: Hash Check (Fast, O(n) but single query)

```sql
-- Compute hash of all rows
SELECT md5(string_agg(row_hash, ''))
FROM (
  SELECT md5(row::text) AS row_hash
  FROM table_name
  ORDER BY primary_key
) sub;

-- If hashes match → skip detailed diff
-- If hashes differ → proceed to Tier 3
```

#### Tier 3: Changed Rows Only (Efficient)

```sql
-- If table has updated_at column
SELECT * FROM table_name
WHERE updated_at > last_sync_time
ORDER BY primary_key;

-- Compare only changed rows
-- Generate UPDATE statements for differences
```

#### Tier 4: Full Diff (Thorough, slow for large tables)

```sql
-- Full row-by-row comparison
SELECT primary_key, md5(row::text) AS row_hash
FROM table_name
ORDER BY primary_key;

-- Find:
-- - New rows (in local, not in cloud) → INSERT
-- - Deleted rows (in cloud, not in local) → DELETE
-- - Modified rows (different hash) → UPDATE
```

### Data Diff Output

```sql
-- New rows
INSERT INTO "public"."users" ("id", "name", "email") VALUES
  (101, 'Alice', 'alice@example.com'),
  (102, 'Bob', 'bob@example.com');

-- Updated rows
UPDATE "public"."users" SET "name" = 'Charlie Updated' WHERE "id" = 50;

-- Deleted rows
DELETE FROM "public"."users" WHERE "id" = 75;
```

### Requirements

- **Primary key required** — tables without PK are skipped with warning
- **No foreign key violations** — INSERT/DELETE order respects FK constraints
- **Batch operations** — INSERT uses multi-row syntax, UPDATE/DELETE use WHERE IN

---

## 5. Migration SQL Generation

### Dependency-Ordered Execution

```
Phase 1: Drop dependent objects
  ├── DROP VIEW (depends on tables)
  ├── DROP FUNCTION (depends on types)
  ├── DROP TRIGGER (depends on tables/functions)
  ├── DROP FOREIGN KEY (blocks column changes)
  └── DROP INDEX (blocks column changes)

Phase 2: Schema changes
  ├── DROP COLUMN (remove old columns)
  ├── ALTER COLUMN (change type, default, nullability)
  └── ADD COLUMN (new columns)

Phase 3: Recreate dependent objects
  ├── ADD FOREIGN KEY (references new columns)
  ├── CREATE INDEX (on new/modified columns)
  ├── CREATE VIEW (references updated tables)
  ├── CREATE FUNCTION (references updated types)
  └── CREATE TRIGGER (references updated functions)

Phase 4: Data changes (if --data flag)
  ├── INSERT new rows
  ├── UPDATE modified rows
  └── DELETE removed rows
```

### Risk Assessment

| Risk Level | Operations | Default Behavior |
|-----------|-----------|-----------------|
| **SAFE** | ADD COLUMN, ADD INDEX, ADD CONSTRAINT, CREATE TABLE/VIEW/FUNCTION | Auto-apply |
| **WARNING** | ALTER COLUMN TYPE, DROP INDEX, ADD NOT NULL, UPDATE data | Show warning, apply with confirmation |
| **DESTRUCTIVE** | DROP TABLE, DROP COLUMN, DROP CONSTRAINT, DELETE data | Blocked unless `--force` |

### Transaction Safety

```sql
BEGIN;

-- Savepoint before risky operations
SAVEPOINT before_destructive;

-- Destructive operations
ALTER TABLE "public"."users" DROP COLUMN "old_field";

-- Verify no errors (implicit)

RELEASE SAVEPOINT before_destructive;

-- Schema changes
ALTER TABLE "public"."users" ADD COLUMN "avatar" text;

-- Data changes
INSERT INTO "public"."users" ("id", "name") VALUES (101, 'Alice');

COMMIT;
```

### Idempotent Output

```sql
-- Safe patterns (idempotent)
CREATE TABLE IF NOT EXISTS "public"."users" (...);
ALTER TABLE "public"."users" ADD COLUMN IF NOT EXISTS "avatar" text;
CREATE INDEX IF NOT EXISTS "idx_users_avatar" ON "public"."users" ("avatar");

-- Non-idempotent patterns (require tracking)
-- These are wrapped in transaction with error handling
```

---

## 6. CLI Interface

### Commands

```bash
# Preview migration to main (dry-run, default)
podgres merge --branch feat

# Preview migration to staging
podgres merge --branch feat --into staging

# Apply migration to main
podgres merge --branch feat --apply

# Apply migration to staging
podgres merge --branch feat --into staging --apply

# Promote staging to main
podgres merge staging --into main --apply

# Force destructive operations
podgres merge --branch feat --apply --force

# Include data diffing
podgres merge --branch feat --data

# Show detailed diff report
podgres merge --branch feat --diff

# Output migration SQL to file
podgres merge --branch feat --output migration.sql

# Verify migration applied correctly
podgres merge --branch feat --verify

# Skip specific tables
podgres merge --branch feat --exclude-table logs,audit

# Skip data changes for specific tables
podgres merge --branch feat --data --exclude-data-table logs

# Rollback migration
podgres merge --branch feat --rollback --apply
```

### Flag Reference

| Flag | Description | Default |
|------|-------------|---------|
| `--branch <name>` | Source: local PGlite branch name | (required if no positional arg) |
| `<name>` (positional) | Source: cloud branch name | — |
| `--into <name>` | Target: cloud branch or "main" | main |
| `--apply` | Execute migration (default: dry-run) | false |
| `--force` | Allow destructive operations | false |
| `--data` | Include data diffing | false |
| `--diff` | Show detailed diff report | false |
| `--output <file>` | Write migration SQL to file | — |
| `--verify` | Verify migration after apply | false |
| `--rollback` | Generate rollback SQL | false |
| `--exclude-table <tables>` | Skip tables in diff | — |
| `--exclude-data-table <tables>` | Skip data diff for tables | — |

### Output Examples

#### Dry-Run (Default)

```
[podgres] Resolving source: local branch "feat" (localhost:5432/feat)
[podgres] Resolving target: cloud branch "staging" (podgres.lawalqozim.workers.dev/test-cli-stg)
[podgres] Connecting to source (localhost:5432/feat)...
[podgres] Connecting to target (podgres.lawalqozim.workers.dev/test-cli-stg)...
[podgres] Introspecting schemas...
[podgres] Diffing schemas...

Migration Preview (Source: feat → Target: staging)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Schema Changes:
  + ADD COLUMN "public"."users"."avatar" (text)
  + ADD INDEX "public"."idx_users_avatar" ON ("avatar")
  ~ ALTER COLUMN "public"."users"."email" TYPE varchar(255) → text

Data Changes (if --data):
  + 2 new rows in "public"."users"
  ~ 1 modified row in "public"."users"
  - 0 deleted rows in "public"."users"

Generated SQL:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

BEGIN;
ALTER TABLE "public"."users" ADD COLUMN "avatar" text;
CREATE INDEX CONCURRENTLY "idx_users_avatar" ON "public"."users" ("avatar");
ALTER TABLE "public"."users" ALTER COLUMN "email" TYPE text;
COMMIT;

Run with --apply to execute, --force to include destructive operations.
```

#### Applied Migration

```
[podgres] Applying migration...
[podgres] Executing 3 statements...
[podgres] Migration applied successfully.
[podgres] Verifying migration...
[podgres] Verification passed — schemas match.
```

---

## 7. Safety Features

### Branching Workflow Diagram

```
┌─────────────────────────────────────────────────────────────────┐
│  Production (main)                                              │
│  Connection: postgres://podgres:...@podgres.../test-cli         │
│                                                                 │
│  User's changes live here after:                                │
│  podgres merge staging --into main                              │
└─────────────────────────────────────────────────────────────────┘
         ↑ merges from
┌─────────────────────────────────────────────────────────────────┐
│  Staging (cloud branch)                                         │
│  Connection: postgres://podgres:...@podgres.../test-cli-stg     │
│                                                                 │
│  User's changes live here after:                                │
│  podgres merge --branch feat --into staging                     │
└─────────────────────────────────────────────────────────────────┘
         ↑ merges from
┌─────────────────────────────────────────────────────────────────┐
│  Feature (local PGlite)                                         │
│  Connection: postgres://postgres@localhost:5432/feat            │
│                                                                 │
│  User works here:                                               │
│  podgres dev --branch feat                                      │
│  psql postgresql://postgres@localhost:5432/feat                 │
└─────────────────────────────────────────────────────────────────┘
```

### Pre-Migration Checks

1. **Connection verification** — ensure both databases are reachable
2. **Schema lock** — advisory lock to prevent concurrent migrations
3. **Backup reminder** — warn user to backup before destructive operations
4. **Dry-run required** — must preview before `--apply` (unless `--force`)

### During Migration

1. **Advisory lock** — prevent concurrent schema changes
2. **Savepoints** — rollback on failure without losing entire transaction
3. **Statement timeout** — 30s per statement (configurable)
4. **Progress output** — show which statement is executing

### Post-Migration

1. **Verification** — re-introspect schema to confirm changes applied
2. **Drift detection** — compare expected vs actual schema
3. **Summary report** — what changed, risk level, execution time

### Rollback Support

```bash
# View rollback SQL (reverse migration)
podgres merge --branch feat --rollback

# Apply rollback
podgres merge --branch feat --rollback --apply
```

### Connection String Format

Branches follow a consistent connection string pattern:

```
postgresql://podgres:<apiKey>@<worker-host>/<databaseId>

Examples:
  Main:      postgresql://podgres:pod_v1_...@podgres.lawalqozim.workers.dev/test-cli
  Branch:    postgresql://podgres:pod_v1_...@podgres.lawalqozim.workers.dev/test-cli-feat
  Staging:   postgresql://podgres:pod_v1_...@podgres.lawalqozim.workers.dev/test-cli-staging
```

The branch name is appended to the main database ID with a hyphen separator.

---

## 8. Implementation Plan

### Phase 1: Schema Introspection (2 days)

| Task | Description |
|------|-------------|
| 1.1 | Implement `introspectSchema(db)` — query pg_catalog for all object types |
| 1.2 | Define `SchemaSnapshot` type (tables, columns, indexes, constraints, etc.) |
| 1.3 | Test with local PGlite (pg-gateway on localhost:5432) |
| 1.4 | Test with cloud DB (via @podgres/pg WebSocket) |

### Phase 2: Schema Diffing (2 days)

| Task | Description |
|------|-------------|
| 2.1 | Implement `diffSchemas(current, desired)` — property-level comparison |
| 2.2 | Define `SchemaDiff` type (added, removed, modified objects) |
| 2.3 | Handle edge cases (self-referential FKs, composite keys, partial indexes) |
| 2.4 | Test with real-world schemas (Prisma demo, Drizzle demo) |

### Phase 3: SQL Generation (2 days)

| Task | Description |
|------|-------------|
| 3.1 | Implement `generateMigration(diff)` — dependency-ordered DDL |
| 3.2 | Implement risk assessment (SAFE/WARNING/DESTRUCTIVE) |
| 3.3 | Implement idempotent patterns (IF NOT EXISTS, IF EXISTS) |
| 3.4 | Test with complex schemas (views, functions, triggers) |

### Phase 4: Data Diffing (2 days)

| Task | Description |
|------|-------------|
| 4.1 | Implement count check (Tier 1) |
| 4.2 | Implement hash check (Tier 2) |
| 4.3 | Implement changed-rows-only diff (Tier 3) |
| 4.4 | Implement full diff (Tier 4) |
| 4.5 | Generate INSERT/UPDATE/DELETE statements |

### Phase 5: CLI Integration (1 day)

| Task | Description |
|------|-------------|
| 5.1 | Add `podgres merge` command to CLI |
| 5.2 | Add flags: --apply, --force, --data, --diff, --output, --verify, --into |
| 5.3 | Add dry-run mode (default) |
| 5.4 | Add verification mode |
| 5.5 | Add source resolution (--branch for local, positional for cloud) |
| 5.6 | Add target resolution (--into for target, default to main) |

### Phase 6: Safety Features (1 day)

| Task | Description |
|------|-------------|
| 6.1 | Implement advisory lock |
| 6.2 | Implement savepoints |
| 6.3 | Implement rollback support |
| 6.4 | Add progress output |

### Total: ~10 days

---

## 9. Library Choice: @pgkit/migra

### Why @pgkit/migra

| Feature | @pgkit/migra | Custom Diff Engine |
|---------|-------------|-------------------|
| **PG object coverage** | 50+ types | Need to build |
| **Dependency ordering** | Built-in | Need to build |
| **Risk assessment** | Built-in | Need to build |
| **Idempotent output** | Built-in | Need to build |
| **Maintenance** | Active (Prisma, Supabase) | Our burden |
| **Time to implement** | ~5 days | ~10 days |
| **Edge cases** | Already handled | Need to discover |

### Integration Strategy

```typescript
// 1. Connect to both databases
const localDb = new pg.Client({
  connectionString: 'postgresql://postgres@localhost:5432/feat'
});

const cloudDb = new PodgresClient({
  connectionString: 'postgresql://podgres:<apiKey>@podgres.lawalqozim.workers.dev/test-cli'
});

// 2. Introspect both schemas
const localSchema = await introspectSchema(localDb);
const cloudSchema = await introspectSchema(cloudDb);

// 3. Diff schemas
const diff = diffSchemas(cloudSchema, localSchema); // cloud is "current", local is "desired"

// 4. Generate migration SQL
const migration = generateMigration(diff);

// 5. Show preview
console.log(migration.preview);

// 6. Apply if --apply
if (opts.apply) {
  await applyMigration(cloudDb, migration.sql);
}
```

### Custom Extensions

We'll extend @pgkit/migra with:

1. **Data diffing** — not in migra, we add it
2. **Risk assessment UI** — custom CLI output
3. **Verification** — post-migration schema comparison
4. **Rollback generation** — reverse migration SQL

---

## 10. Comparison with Competitors

| Feature | Podgres | Neon | Supabase | PlanetScale |
|---------|---------|------|----------|-------------|
| **Local branch** | ✅ PGlite WASM | ❌ Cloud-only | ❌ Cloud-only | ❌ MySQL only |
| **Schema diff** | ✅ pg_catalog introspection | ❌ No diff tool | ❌ No diff tool | ✅ Vitess (MySQL) |
| **Data diff** | ✅ Smart row comparison | ❌ No data diff | ❌ No data diff | ❌ No data diff |
| **Risk assessment** | ✅ 5-level risk | ❌ None | ❌ None | ⚠️ Basic |
| **Dependency ordering** | ✅ Automatic | ❌ Manual | ❌ Manual | ✅ Vitess |
| **Idempotent output** | ✅ IF NOT EXISTS | ❌ None | ❌ None | ✅ Vitess |
| **Rollback support** | ✅ Reverse migration | ❌ None | ❌ None | ⚠️ Partial |
| **Dry-run mode** | ✅ Default | ❌ None | ❌ None | ✅ Plan mode |
| **Verification** | ✅ Post-migration check | ❌ None | ❌ None | ❌ None |
| **Cost** | Free | Free tier | Free tier | Free tier |

---

## 11. Future Enhancements (v2)

| Enhancement | Description |
|------------|-------------|
| **Rename detection** | Detect column/table renames (not DROP + CREATE) |
| **View body diffing** | Diff SQL text of views (not just DROP + CREATE) |
| **Function body diffing** | Diff SQL text of functions |
| **Trigger body diffing** | Diff SQL text of triggers |
| **RLS policy diffing** | Diff policy definitions |
| **Schema snapshots** | Save schema state over time for history |
| **Migration history** | Track applied migrations in D1 |
| **Conflict resolution** | Detect concurrent changes and resolve |
| **Incremental data diff** | Only diff rows changed since last sync |
| **Binary data optimization** | Hash comparison for bytea columns |
| **Multi-schema support** | Diff non-public schemas |
| **Partition support** | Diff partitioned tables |
| **Materialized views** | Diff refresh strategies |

---

## 12. Success Criteria

| Criteria | Target |
|----------|--------|
| **Schema coverage** | 100% of pg_catalog object types |
| **Data diff speed** | < 10s for 100K rows |
| **Migration safety** | Zero data loss on approved migrations |
| **Verification accuracy** | 100% post-migration schema match |
| **User experience** | Dry-run by default, clear risk warnings |
| **Idempotency** | Same migration applied twice = no-op |
| **Rollback support** | Every migration has a reverse |

---

## Appendix A: pg_catalog Queries

### Tables

```sql
SELECT
  c.oid AS table_id,
  c.relname AS table_name,
  pg_catalog.pg_get_userbyid(c.relowner) AS table_owner,
  obj_description(c.oid) AS table_comment
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'r'
  AND n.nspname = 'public'
ORDER BY c.relname;
```

### Columns

```sql
SELECT
  a.attname AS column_name,
  pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
  a.attnotnull AS not_null,
  pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_value,
  col_description(a.attrelid, a.attnum) AS column_comment
FROM pg_attribute a
LEFT JOIN pg_attrdef d
  ON a.attrelid = d.adrelid AND a.attnum = d.adtnum
WHERE a.attrelid = $1
  AND a.attnum > 0
  AND NOT a.attisdropped
ORDER BY a.attnum;
```

### Indexes

```sql
SELECT
  i.relname AS index_name,
  ix.indisunique AS is_unique,
  ix.indisprimary AS is_primary,
  pg_get_indexdef(i.oid) AS index_definition
FROM pg_index ix
JOIN pg_class i ON i.oid = ix.indexrelid
WHERE ix.indrelid = $1
ORDER BY i.relname;
```

### Constraints

```sql
SELECT
  conname AS constraint_name,
  contype AS constraint_type,
  pg_get_constraintdef(oid) AS constraint_definition
FROM pg_constraint
WHERE conrelid = $1
ORDER BY conname;
```

### Views

```sql
SELECT
  c.relname AS view_name,
  pg_get_viewdef(c.oid, true) AS view_definition,
  obj_description(c.oid) AS view_comment
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'v'
  AND n.nspname = 'public'
ORDER BY c.relname;
```

### Functions

```sql
SELECT
  p.proname AS function_name,
  pg_get_functiondef(p.oid) AS function_definition,
  obj_description(p.oid) AS function_comment
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
ORDER BY p.proname;
```

### Enums

```sql
SELECT
  t.typname AS enum_name,
  ARRAY_AGG(e.enumlabel ORDER BY e.enumsortorder) AS enum_values
FROM pg_type t
JOIN pg_enum e ON t.oid = e.enumtypid
JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE n.nspname = 'public'
  AND t.typtype = 'e'
GROUP BY t.typname
ORDER BY t.typname;
```

---

## Appendix B: Risk Assessment Rules

### SAFE Operations

- CREATE TABLE
- ADD COLUMN
- ADD INDEX (non-UNIQUE)
- ADD CONSTRAINT (CHECK, FOREIGN KEY)
- CREATE VIEW
- CREATE FUNCTION
- CREATE TRIGGER
- CREATE EXTENSION
- INSERT data

### WARNING Operations

- ALTER COLUMN TYPE
- ADD NOT NULL constraint (without DEFAULT)
- DROP INDEX
- ADD UNIQUE constraint
- ADD PRIMARY KEY
- UPDATE data
- CREATE INDEX CONCURRENTLY

### DESTRUCTIVE Operations

- DROP TABLE
- DROP COLUMN
- DROP CONSTRAINT (PRIMARY KEY, FOREIGN KEY)
- DELETE data
- ALTER COLUMN TYPE (potential data loss)
- TRUNCATE table

---

## Appendix C: Migration SQL Templates

### ADD COLUMN

```sql
ALTER TABLE "public"."{table}" ADD COLUMN "{column}" {type}{not_null}{default};
```

### DROP COLUMN

```sql
ALTER TABLE "public"."{table}" DROP COLUMN "{column}";
```

### ALTER COLUMN TYPE

```sql
ALTER TABLE "public"."{table}" ALTER COLUMN "{column}" TYPE {new_type};
```

### ADD INDEX

```sql
CREATE{unique} INDEX "{index_name}" ON "public"."{table}" ({columns});
```

### DROP INDEX

```sql
DROP INDEX "{index_name}";
```

### ADD CONSTRAINT

```sql
ALTER TABLE "public"."{table}" ADD CONSTRAINT "{constraint_name}" {constraint_def};
```

### DROP CONSTRAINT

```sql
ALTER TABLE "public"."{table}" DROP CONSTRAINT "{constraint_name}";
```

### INSERT DATA

```sql
INSERT INTO "public"."{table}" ({columns}) VALUES {values};
```

### UPDATE DATA

```sql
UPDATE "public"."{table}" SET {set_clauses} WHERE {conditions};
```

### DELETE DATA

```sql
DELETE FROM "public"."{table}" WHERE {conditions};
```
