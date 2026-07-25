# Podgres Tier & Container Architecture

**Status**: Draft — implement after current deployment verified  
**Date**: 2026-07-18

---

## 1. How Many Containers?

**Short answer: 1 container class for now, 3-5 when scaled.**

Cloudflare Containers define `instance_type` per container class in `wrangler.jsonc`. You can't have different instance sizes for different tenants on the same class — all instances of `PodgresSandbox` get `standard-1`.

### Current (1 container class)
- `PodgresSandbox` — `standard-1` (1/2 vCPU, 4 GB RAM, 8 GB disk)
- All tenants run on this. Differentiated by software only.

### Future (per-tier container classes)

| Tier | wrangler name | Container class | Instance type | vCPU | RAM | Disk | Max instances |
|------|---------------|-----------------|---------------|------|-----|------|--------------|
| free | `postgres-free` | `PodgresSandboxFree` | basic | 1/4 | 1 GB | 4 GB | 1000 |
| starter | `postgres-starter` | `PodgresSandboxStarter` | standard-1 | 1/2 | 4 GB | 8 GB | 500 |
| pro | `postgres-pro` | `PodgresSandboxPro` | standard-2 | 1 | 6 GB | 12 GB | 200 |
| business | `postgres-business` | `PodgresSandboxBusiness` | standard-3 | 2 | 8 GB | 16 GB | 100 |
| enterprise | `postgres-enterprise` | `PodgresSandboxEnterprise` | standard-4 | 4 | 12 GB | 20 GB | 50 |

Each tier gets:
- Its own `[[containers]]` entry in wrangler.jsonc
- Its own DO binding (`PODGRES_SANDBOX_FREE`, `PODGRES_SANDBOX_PRO`, etc.)
- Its own TypeScript class that extends a shared base (5 lines each — trivial)

The provision route picks the right namespace:
```ts
const namespaces = {
  free: env.PODGRES_SANDBOX_FREE,
  starter: env.PODGRES_SANDBOX_STARTER,
  pro: env.PODGRES_SANDBOX_PRO,
  business: env.PODGRES_SANDBOX_BUSINESS,
  enterprise: env.PODGRES_SANDBOX_ENTERPRISE,
};
const ns = namespaces[tier];
const stub = ns.idFromName(clientId);
```

**Why not build this now?**
- Increases wrangler deploy complexity (5 container builds)
- Adds 5× DO migrations
- Premature if we don't have tenants needing different hardware
- Current approach (1 class + software tiers) lets us validate the product first

---

## 2. Software Tier Differentiation (What We Build Now)

All tiers run on `standard-1` but are capped differently in software:

| Feature | free | starter | pro | business | enterprise |
|---------|------|---------|-----|----------|------------|
| **Instance type** | standard-1 | standard-1 | standard-1 | standard-1 | standard-1 |
| **Sleep after** | 30 min | 30 min | 2 hr | never | never |
| **Max storage** | 500 MB | 2 GB | 8 GB | 8 GB | 8 GB |
| **Max connections** | 10 | 25 | 50 | 50 | 50 |
| **Extensions** | All | All | All | All | All |
| **PITR window** | 24 hr | 7 days | 30 days | 30 days | 90 days |
| **Rate limit (queries/day)** | 10k | 100k | 1M | unlimited | unlimited |

### Enforcement mechanisms
- **Sleep**: `sleepAfter` property on the Sandbox class (already exists)
- **Storage**: physical disk measured via `df -BM /var/lib/postgresql/data`. Compared against `TIERS[tier].diskMB` (not physical disk total). Reject writes at 80%, all queries at 95%. Response headers include `X-Disk-Used-MB`, `X-Disk-Limit-MB`, `X-Disk-Percent`.
- **Connections**: `max_connections` in `postgresql.conf` per tier
- **Rate limit**: check counter in DO storage before allowing query

### Disk Guard behavior

| Threshold | Behavior |
|-----------|----------|
| < 80% | Normal operation |
| 80–94% | Writes paused (HTTP 507), reads still allowed |
| ≥ 95% | All queries blocked, upgrade required |

**Key**: Percentage is calculated as `disk.usedMB / TIERS[tier].diskMB`, NOT `disk.usedMB / disk.totalMB`. This ensures users get their full tier allocation (e.g., 4GB for free) before writes are paused, regardless of actual VM disk size.

Physical disk (PGDATA + WAL + pgBackRest archives) is always larger than logical DB size (`pg_database_size()`). A 200MB logical database can consume 1-2GB physical disk with heavy write activity.

---

## 3. Auto-Tuning (pgTune Formula)

Currently hardcoded. Will be replaced by reading actual cgroup limits at container start:

```ts
interface TunedConfig {
  shared_buffers: string;        // 25% RAM
  effective_cache_size: string;  // 60% RAM
  work_mem: string;              // (RAM - shared_buffers) / (max_connections × 16)
  maintenance_work_mem: string;  // 5% RAM, capped at 1GB
  wal_buffers: string;           // min(64MB, shared_buffers / 32)
  max_connections: number;       // from tier
  max_worker_processes: number;  // CPU count × 2
  max_parallel_workers: number;  // CPU count
  max_parallel_workers_per_gather: number; // CPU count / 2
  random_page_cost: number;      // 1.1 (SSD)
  effective_io_concurrency: number; // 200 (SSD)
  wal_compression: string;       // zstd
}
```

Detection from cgroup:
```ts
async function detectResources() {
  // Memory
  const memRaw = await exec('cat /sys/fs/cgroup/memory.max');
  const totalMemMB = parseInt(memRaw) / (1024 * 1024);
  // CPU
  const cpuRaw = await exec('cat /sys/fs/cgroup/cpu.max');
  // Format: "quota period" e.g. "150000 100000" = 1.5 CPUs
  const [quota] = cpuRaw.split(' ');
  const cpuCount = parseInt(quota) > 0 ? parseInt(quota) / 100000 : 1;
  return { totalMemMB, cpuCount };
}
```

---

## 4. Implementation Order

1. ✅ Deploy current build — verify Tier 2 extensions (pgvector, postgis, etc.)
2. **Add auto-tuning** — replace `generatePostgresConf()` with cgroup-aware version
3. **Add tier parameter** — store in DO state, use for sleep timeout + max_connections
4. **Rate limit + storage enforcement** — middleware in `handleQuery()`
5. **Multi-container classes** — only when hardware differentiation is needed

---

## 5. Key Files to Change

| File | Change |
|------|--------|
| `src/types.ts` | Add `Tier` type, update `ProvisionRequest` |
| `src/do/PodgresSandbox.ts` | `generatePostgresConf()` → auto-tune, read tier from state, `detectResources()` |
| `src/routes/databases.ts` | Pass tier to DO, later route to correct namespace |
| `wrangler.jsonc` | Only when adding multiple container classes |

---

## 6. Pricing Signal (for reference)

| Tier | Price target | Container cost (approx) | Our margin |
|------|-------------|------------------------|------------|
| free | $0 | ~$0.50/mo (sleeps 99% of time) | N/A (acquisition) |
| starter | $10/mo | ~$3/mo (sleeps 80%) | ~$7 |
| pro | $29/mo | ~$15/mo (sleeps 50%) | ~$14 |
| business | $99/mo | ~$30/mo (always on) | ~$69 |
| enterprise | Custom | ~$45/mo (always on) | Custom |

Container costs assume: 0.5 vCPU avg, 4 GB RAM provisioned, 8 GB disk, ~$0.0000025/GiB-sec + $0.00002/vCPU-sec + $0.00000007/GB-sec. R2 storage ($0.015/GB/mo) and D1 negligible.
