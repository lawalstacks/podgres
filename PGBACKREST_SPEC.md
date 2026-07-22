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

## Timeline

| Task | Time |
|------|------|
| Dockerfile changes | 1 hour |
| Config generation | 1 hour |
| Backup/restore logic | 2 hours |
| Migration logic | 1 hour |
| Testing | 2 hours |
| **Total** | **7 hours** |
