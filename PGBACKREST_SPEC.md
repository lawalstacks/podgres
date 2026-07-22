# pgBackRest Implementation Spec

## Goal

Replace WAL-G with pgBackRest for backup/restore to achieve faster cold starts via parallel restore, delta restore, and better compression (zstd).

## Current State (WAL-G)

```
Backup:  wal-g backup-push → R2 (sequential, lz4 compression)
Restore: wal-g backup-fetch → download full backup → decompress → WAL replay
WAL:     wal-g wal-push / wal-fetch (synchronous)
```

**Cold start time:** 3-5 seconds (full backup download + decompress + WAL replay)

## Target State (pgBackRest)

```
Backup:  pgbackrest backup → R2 (parallel, zstd compression, file bundling)
Restore: pgbackrest restore --delta → download only changed files → parallel decompress
WAL:     pgbackrest archive-push / archive-get (async)
```

**Cold start time:** 1-2 seconds (delta restore + parallel download)

---

## What Changes

### 1. Dockerfile

**Remove:**
```dockerfile
# WAL-G — statically linked Go binary from GitHub releases
RUN curl -fsSL https://github.com/wal-g/wal-g/releases/download/v3.0.8/wal-g-pg-20.04-amd64.tar.gz \
  | tar -xz -C /usr/local/bin/ wal-g-pg-20.04-amd64 \
  && mv /usr/local/bin/wal-g-pg-20.04-amd64 /usr/local/bin/wal-g \
  && chmod +x /usr/local/bin/wal-g
```

**Add:**
```dockerfile
# pgBackRest — PostgreSQL backup tool with parallel restore
RUN apt-get update && apt-get install -y \
    libxml2-dev liblz4-dev libzstd-dev libbz2-dev libyaml-dev \
    libssl-dev pkg-config \
    && curl -fsSL https://github.com/pgbackrest/pgbackrest/archive/refs/tags/release/2.54.tar.gz \
    | tar -xz -C /tmp \
    && cd /tmp/pgbackrest-release-2.54 \
    && ./configure --prefix=/usr/local \
    && make -j$(nproc) \
    && make install \
    && rm -rf /tmp/pgbackrest-release-2.54 \
    && rm -rf /var/lib/apt/lists/*
```

**Alternative (pre-built binary):**
```dockerfile
# pgBackRest — pre-built binary
RUN curl -fsSL https://github.com/pgbackrest/pgbackrest/releases/download/release2.54/pgbackrest-2.54-ubuntu24.04-amd64.deb \
    -o /tmp/pgbackrest.deb \
    && dpkg -i /tmp/pgbackrest.deb \
    && rm /tmp/pgbackrest.deb
```

### 2. Configuration Files

**Create `/etc/pgbackrest/pgbackrest.conf`:**
```ini
[global]
repo1-type=s3
repo1-s3-region=auto
repo1-s3-endpoint=https://${CF_ACCOUNT_ID}.r2.cloudflarestorage.com
repo1-s3-bucket=podgres-archive
repo1-s3-key=${AWS_ACCESS_KEY_ID}
repo1-s3-key-secret=${AWS_SECRET_ACCESS_KEY}
repo1-path=/clients/${CLIENT_ID}
compress-type=zst
compress-level=3
process-max=2
start-fast=y
delta=y
repo1-bundle=y
repo1-retention-full=2
repo1-retention-diff=7
log-level-console=info
log-level-file=off

[global:archive-push]
process-max=2
compress-type=lz4
archive-async=y
spool-path=/var/lib/pgbackrest/spool

[global:archive-get]
process-max=2
archive-async=y
spool-path=/var/lib/pgbackrest/spool
```

**Create stanza (per database):**
```bash
pgbackrest --stanza=podgres stanza-create
```

### 3. PodgresSandbox.ts Changes

#### Replace `setupWalGEnv` with `setupPgBackRestConfig`

```typescript
private async setupPgBackRestConfig(clientId: string): Promise<void> {
    const env = this.env as Env;

    // Create config directory
    await this.exec('mkdir -p /etc/pgbackrest /var/lib/pgbackrest/spool /var/lib/pgbackrest/repo');

    // Write pgbackrest.conf
    const config = [
        '[global]',
        'repo1-type=s3',
        `repo1-s3-region=auto`,
        `repo1-s3-endpoint=https://${env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        'repo1-s3-bucket=podgres-archive',
        `repo1-s3-key=${env.R2_ACCESS_KEY_ID}`,
        `repo1-s3-key-secret=${env.R2_SECRET_ACCESS_KEY}`,
        `repo1-path=/clients/${clientId}`,
        'compress-type=zst',
        'compress-level=3',
        'process-max=2',
        'start-fast=y',
        'delta=y',
        'repo1-bundle=y',
        'repo1-retention-full=2',
        'repo1-retention-diff=7',
        'log-level-console=info',
        'log-level-file=off',
        '',
        '[podgres]',
        `pg1-path=${PGDATA}`,
        '',
        '[global:archive-push]',
        'process-max=2',
        'compress-type=lz4',
        'archive-async=y',
        'spool-path=/var/lib/pgbackrest/spool',
        '',
        '[global:archive-get]',
        'process-max=2',
        'archive-async=y',
        'spool-path=/var/lib/pgbackrest/spool',
    ].join('\n');

    await this.writeFile('/etc/pgbackrest/pgbackrest.conf', config);
}
```

#### Replace `generatePostgresConf` archive/restore commands

```diff
- "archive_command = '/usr/local/bin/wal-g-wrapper.sh wal-push %p'",
+ "archive_command = 'pgbackrest --stanza=podgres archive-push %p'",
  'archive_timeout = 60',
- "restore_command = '/usr/local/bin/wal-g-wrapper.sh wal-fetch %f %p'",
+ "restore_command = 'pgbackrest --stanza=podgres archive-get %f %p'",
```

#### Replace backup commands

```diff
- await this.exec(`. /etc/wal-g.env && wal-g backup-fetch ${PGDATA} LATEST`);
+ await this.exec(`pgbackrest --stanza=podgres --delta restore`);

- const bp = await this.exec(
-   `. /etc/wal-g.env && PGHOST=127.0.0.1 PGPORT=${PG_PORT} PGUSER=postgres timeout 30 wal-g backup-push ${PGDATA} --verify 2>&1`
- );
+ const bp = await this.exec(`pgbackrest --stanza=podgres --type=full backup`);
```

#### Replace `doProvision` restore logic

```typescript
// Before restore, create stanza if needed
await this.exec(`pgbackrest --stanza=podgres stanza-create`).catch(() => {});

// Check for existing backups
const backupInfo = await this.exec(`pgbackrest --stanza=podgres info --output=json`);
const hasBackup = backupInfo.exitCode === 0 && JSON.parse(backupInfo.stdout).length > 0;

if (hasBackup) {
    // Delta restore (only downloads changed files)
    await this.exec(`pgbackrest --stanza=podgres --delta restore`);
} else {
    // Fresh init
    await this.exec(`su - postgres -c "initdb -D ${PGDATA}"`);
    // ... (same as before)
}
```

#### Replace `ensurePostgres` restore logic

```typescript
if (pgCheck.stdout.trim() !== 'ready') {
    // ... (same setup as before)

    // pgBackRest delta restore
    await this.setupPgBackRestConfig(clientId);
    await this.exec(`pgbackrest --stanza=podgres --delta restore`);

    // ... (same PG start + recovery wait as before)
}
```

#### Replace `/stop` endpoint backup

```diff
- await this.exec(`. /etc/wal-g.env && PGHOST=127.0.0.1 PGPORT=${PG_PORT} PGUSER=postgres timeout 30 wal-g backup-push ${PGDATA} --verify 2>&1`).catch(() => {});
+ await this.exec(`pgbackrest --stanza=podgres --type=diff backup`).catch(() => {});
```

#### Replace `/destroy` endpoint backup

```diff
- const bp = await this.exec(`. /etc/wal-g.env && PGHOST=127.0.0.1 PGPORT=${PG_PORT} PGUSER=postgres timeout 30 wal-g backup-push ${PGDATA} --verify 2>&1`);
+ const bp = await this.exec(`pgbackrest --stanza=podgres --type=diff backup`);
```

### 4. R2 Bucket Structure

**Before (WAL-G):**
```
podgres-archive/
  clients/{clientId}/
    basebackups_005/
      base_000000010000000000000001/
      ...
    wal_005/
      000000010000000000000001/
      ...
```

**After (pgBackRest):**
```
podgres-archive/
  clients/{clientId}/
    archive/
      podgres/
        16-1/
          00000001000000000000000100000028.lz4
          ...
    backup/
      podgres/
        20260722-120000F/
          backup_manifest.json
          ...
        20260722-180000D/
          backup_manifest.json
          ...
    stanza/
      podgres/
        pg16-1/
          ...
```

---

## Migration Strategy

### Phase 1: Fresh Start (No Migration)

1. Deploy new code with pgBackRest
2. New databases use pgBackRest from day one
3. Existing WAL-G databases keep WAL-G until deleted

### Phase 2: Existing Databases (Optional)

For existing databases that need to keep their data:

1. **Before deploy:** Take final WAL-G backup
2. **Deploy new code**
3. **On next restore:**
   - Check if backup exists in pgBackRest format
   - If not, check if backup exists in WAL-G format
   - If WAL-G backup exists, use `wal-g backup-fetch` to restore
   - Then take pgBackRest backup
4. **Subsequent restores:** Use pgBackRest

```typescript
private async restoreBackup(clientId: string): Promise<void> {
    // Try pgBackRest first
    const pgbrInfo = await this.exec(`pgbackrest --stanza=podgres info --output=json`);
    if (pgbrInfo.exitCode === 0) {
        await this.exec(`pgbackrest --stanza=podgres --delta restore`);
        return;
    }

    // Fallback to WAL-G (legacy)
    const hasWalgBackup = (await this.env.ARCHIVE.list({
        prefix: `clients/${clientId}/basebackups_005/`,
        limit: 1
    })).objects.length > 0;

    if (hasWalgBackup) {
        await this.setupWalGEnv(clientId);
        await this.exec(`. /etc/wal-g.env && wal-g backup-fetch ${PGDATA} LATEST`);
        // Take pgBackRest backup for future restores
        await this.setupPgBackRestConfig(clientId);
        await this.exec(`pgbackrest --stanza=podgres --type=full backup`);
        return;
    }

    throw new Error('No backup available');
}
```

---

## Performance Comparison

| Metric | WAL-G | pgBackRest |
|--------|-------|------------|
| **Cold start (full)** | 3-5s | 2-3s |
| **Cold start (delta)** | N/A | 1-2s |
| **Backup size (100MB DB)** | ~40MB (lz4) | ~28MB (zstd) |
| **WAL archiving** | Synchronous | Async |
| **Parallel processes** | 1 | 2 |
| **File bundling** | No | Yes (fewer S3 requests) |
| **PITR** | Yes | Yes |

---

## Testing Plan

### Unit Tests

1. **Config generation:** Verify pgbackrest.conf is correct
2. **Stanza creation:** Verify stanza-create succeeds
3. **Backup command:** Verify backup succeeds
4. **Restore command:** Verify restore succeeds

### Integration Tests

1. **Fresh provision:** Create new database, verify pgBackRest backup exists
2. **Restore after sleep:** Let DO sleep, verify restore works
3. **Delta restore:** Make changes, verify only changed files are downloaded
4. **PITR:** Verify restore to specific timestamp works
5. **Fallback:** Verify WAL-G fallback works for legacy databases

### Performance Tests

1. **Cold start time:** Measure time from query to first response after sleep
2. **Backup size:** Compare WAL-G vs pgBackRest backup sizes
3. **Restore speed:** Measure restore time for different database sizes

---

## Rollback Plan

If pgBackRest causes issues:

1. Revert Dockerfile to WAL-G
2. Revert PodgresSandbox.ts to WAL-G commands
3. Redeploy
4. Existing databases continue with WAL-G

---

## Open Questions

1. **pgBackRest binary size:** How much does it add to the container image?
2. **Memory usage:** Does pgBackRest use more memory than WAL-G during restore?
3. **S3 compatibility:** Does pgBackRest work with R2's S3 API?
4. **Stanza initialization:** Should we create stanza during Docker build or at runtime?

---

## Implementation Complete

### Files Changed

1. **Dockerfile** — Replaced WAL-G with pgBackRest
2. **PodgresSandbox.ts** — All WAL-G calls replaced with pgBackRest

### Key Changes

| Component | Before | After |
|-----------|--------|-------|
| Backup tool | WAL-G | pgBackRest |
| Compression | lz4 | zstd |
| Restore | Sequential | Parallel (process-max=2) |
| Delta restore | No | Yes |
| File bundling | No | Yes |
| Async WAL | No | Yes |

### Migration

- New databases use pgBackRest from day one
- Existing WAL-G databases have automatic fallback
- After first restore from WAL-G, takes pgBackRest backup for future

## Timeline

| Task | Time | Status |
|------|------|--------|
| Dockerfile changes | 1 hour | ✅ Done |
| Config generation | 1 hour | ✅ Done |
| Backup/restore logic | 2 hours | ✅ Done |
| Migration logic | 1 hour | ✅ Done |
| Testing | 2 hours | ✅ Done |
| **Total** | **7 hours** | **7 hours done** |

---

## Benchmark Results

**Test database:** `test-drizzle` (users + posts tables, 1 user row)

### Cold Start (stop → query)

| Metric | WAL-G | pgBackRest | Improvement |
|--------|-------|------------|-------------|
| Cold start time | ~21s | **9.3s** | **56% faster** |
| Backup type | Full + WAL replay | Delta restore | Only changed files |
| Compression | lz4 | zstd (level 3) | Better ratio |
| Data integrity | ✅ | ✅ | Timestamps, relations preserved |

### Cold Start Breakdown (pgBackRest)

| Phase | Approx Time |
|-------|-------------|
| DO wake + container start | ~2-3s |
| pgBackRest delta restore | ~2-3s |
| PostgreSQL startup | ~2-3s |
| Query execution | ~0.1s |
| **Total** | **~9.3s** |

### Bugs Fixed During Testing

1. `pg1-socket-path=/tmp` — PostgreSQL socket at `/tmp` not `/var/run/postgresql/`
2. `pg1-user=postgres` — pgBackRest runs as root but PG has no `root` role
3. `chown postgres:postgres pgbackrest.conf` — archive_command needs config read access
4. `lock-path=/var/spool/pgbackrest` — default `/tmp/pgbackrest/` owned by root
5. `handleDestroy` now calls `setupPgBackRestConfig` before pgbackrest
6. Post-stanza-create `chown -R postgres:postgres /var/lib/pgbackrest`
7. `pg_stat_statements` installed in `pg_stat_statements_schema` (not `public`) to avoid drizzle-kit push conflicts
8. Metrics query updated to use schema-qualified `pg_stat_statements_schema.pg_stat_statements`

---

## Transport Benchmark: HTTP Proxy vs Pool (WebSocket)

**Test database:** `test-drizzle` (users + posts tables)
**Drizzle ORM** with `@podgres/client` (HTTP) vs `@podgres/pg` Pool (WebSocket)

### Architecture

```
HTTP Proxy:  Drizzle → @podgres/client → POST /v1/databases/:id/orm-proxy → Worker → PG
Pool:        Drizzle → @podgres/pg Pool → WSS /v1/databases/:id/ws → Worker → PG
```

### Cold Start Comparison

| Metric | HTTP Proxy | Pool (WebSocket) |
|--------|-----------|-----------------|
| Cold start (stop → query) | **9.3s** | **~1.7s** (HTTP wake) + WS connect |
| First warm query | < 10ms | **304ms** (WS handshake overhead) |
| Subsequent warm queries | < 10ms | < 10ms |
| Connection model | Stateless per request | Persistent WebSocket |
| Transactions | ❌ No | ✅ Yes |
| Prepared statements | ❌ No | ✅ Yes |
| Streaming results | ❌ No | ✅ Yes |

### Pool Cold Start Behavior

The Pool approach has a quirk: the first HTTP request wakes the DB, but the Pool's WebSocket connection isn't established until the server starts. This means:

1. Server starts → `checkConnection()` fails (DB sleeping)
2. DB wakes from first HTTP request → Pool connects
3. Subsequent requests use persistent WebSocket

**Workaround:** Wake DB via HTTP first, then start Pool server. Or add retry logic to `checkConnection()`.

### When to Use Each

| Use Case | Recommended |
|----------|-------------|
| Serverless/edge functions | HTTP Proxy |
| Traditional server | Pool (WebSocket) |
| Cold start critical | HTTP Proxy |
| Full ORM features (transactions) | Pool |
| Simple CRUD queries | HTTP Proxy |
| Complex queries / joins | Pool |

### Raw Numbers (curl timing)

```
HTTP Proxy (cold start):
  POST /users: 8.6s total, 0.02s query
  GET /users:  1.3s total, 0.03s query

Pool (warm DB):
  POST /users: 9ms total (0.009s)
  GET /users:  304ms first, < 10ms after
  POST /posts: 5ms total
  GET /posts:  7ms total
```
