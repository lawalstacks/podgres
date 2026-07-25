# Podgres — Jurisdiction-Based Data Retention

**Status**: Feasibility Report
**Date**: 2026-07-24
**Author**: Miiglu LTD

---

## Problem Statement

Users creating databases should be able to select a data residency region. When selected, all backup storage (pgBackRest archives, WAL segments, pg_dump snapshots) routes to an S3-compatible provider in that region, ensuring data never leaves the jurisdiction.

---

## Current State

- **pgBackRest archives to Cloudflare R2** — single global bucket (`podgres-archive`)
- R2 bucket has no jurisdiction restriction — data stored wherever Cloudflare places it
- Cloudflare R2 supports only **2 jurisdiction restrictions**: `eu` and `fedramp` (US-only)
- **No R2 jurisdiction for Nigeria, India, China, Middle East, or Africa**
- Cloudflare containers support only 4 regions: `ENAM`, `WNAM`, `EEUR`, `WEUR`

**R2 is insufficient for multi-jurisdiction data retention.**

---

## Research: S3-Compatible Storage by Region

### Cloudflare R2 Jurisdiction Options

| Jurisdiction | Guarantee | Regions Covered |
|---|---|---|
| `eu` | Data stays within EU member states | EEUR + WEUR |
| `fedramp` | US-only FedRAMP-certified data centers | ENAM + WNAM |

Location Hints (best-effort, NOT guarantees):
- `wnam` (Western North America)
- `enam` (Eastern North America)
- `weur` (Western Europe)
- `eeur` (Eastern Europe)
- `apac` (Asia-Pacific)
- `oc` (Oceania)

**No Location Hint for Middle East, Africa, or South America.**

### AWS S3 Regions (Best Coverage)

| Region | Location | Data Residency Relevance |
|---|---|---|
| `ap-south-1` | Mumbai, India | India DPDP compliance |
| `ap-south-2` | Hyderabad, India | India DPDP alternative |
| `me-central-1` | UAE | Middle East |
| `af-south-1` | Cape Town, South Africa | Africa (nearest to Nigeria) |
| `eu-central-1` | Frankfurt, Germany | EU/GDPR |
| `sa-east-1` | São Paulo, Brazil | Brazil LGPD |
| `cn-northwest-1` | Ningxia, China | China PIPL (requires ICP license) |
| `us-east-1` | Virginia, US | US default |
| `eu-west-1` | Ireland | EU alternative |

### Backblaze B2 Regions

| Region | Location |
|---|---|
| US West | Sacramento, CA |
| US East | Reston, VA |
| EU Central | Amsterdam |
| CA East | Toronto |

**No India, Middle East, Africa, or China.**

### Wasabi Regions (16 total)

US (5), Canada (1), EU (6), Asia-Pacific (4 — Tokyo, Osaka, Singapore, Sydney)

**No India, Middle East, Africa, or China.**

### MinIO (Self-Hosted)

Deploy anywhere — any country, any data center. Full S3 API compatibility.

**Best option for jurisdictions without provider presence (Nigeria, Middle East).**

### Regional Providers (India/Nigeria/China)

| Provider | Region | Notes |
|---|---|---|
| AIC Cloud | Mumbai, India | S3-compatible, INR pricing |
| Alibaba Cloud OSS | China, global | S3-compatible |
| Tencent Cloud COS | China, global | S3-compatible |
| Huawei Cloud OBS | China, global | S3-compatible |
| ArvanCloud | Iran, Middle East | S3-compatible |
| Oracle Cloud | Jeddah, Saudi Arabia | Object Storage |

---

## Data Residency Regulations

| Region | Law | Localization Required? | Cross-Border Rules | Storage Available |
|---|---|---|---|---|
| **Nigeria** | NDPA 2023 | No blanket mandate | Allowed with adequate protection | No local hyperscaler. Nearest: AWS `af-south-1` (Cape Town) or self-hosted MinIO in Lagos |
| **India** | DPDP Act 2023 | BFSI/RBI: YES (payment data must stay in India). Others: No | Allowed except restricted countries | AWS Mumbai (`ap-south-1`), Azure Pune/Mumbai, GCP Mumbai |
| **China** | PIPL 2021 | YES (de facto) — CIIOs and handlers of 1M+ must store domestically | Mandatory CAC security assessment | Alibaba OSS, Tencent COS, AWS China (`cn-northwest-1`) |
| **EU** | GDPR | No mandate, but transfers require adequacy/SCCs | Adequacy list limited; US CLOUD Act risk | All major providers; EU-based: Hetzner, OVH, Scaleway |
| **Brazil** | LGPD | No strict mandate | ANPD-approved SCCs required | AWS `sa-east-1` (São Paulo) |
| **Middle East** | Varies by country | UAE: yes for government data | Varies | AWS `me-central-1` (UAE), Oracle Jeddah |

---

## Technical Feasibility

### Can pgBackRest archive to different S3 endpoints per database?

**YES.** pgBackRest supports:
- Up to 4 simultaneous repositories (`repo1` through `repo4`)
- Each repository can point to a **different S3 endpoint**, bucket, region, and credentials
- Per-stanza configuration allows different databases to archive to different endpoints

### Architecture: Per-Jurisdiction Backup Routing

```
Database Creation (user selects jurisdiction)
    │
    ├── D1: Store jurisdiction in databases table
    │
    └── DO Provisioning:
         │
         └── setupPgBackRestConfig() reads jurisdiction
              │
              ├── repo1 → Regional S3 provider
              │    EU:        R2 (eu jurisdiction) or AWS eu-central-1
              │    US:        R2 (fedramp) or AWS us-east-1
              │    India:     AWS ap-south-1
              │    Nigeria:   MinIO Lagos or AWS af-south-1 (Cape Town)
              │    China:     Alibaba OSS cn-hangzhou
              │    Brazil:    AWS sa-east-1
              │    ME:        AWS me-central-1
              │    Default:   R2 (current behavior)
              │
              └── repo2 (optional) → DR region (different provider)
```

### pgBackRest Configuration Per Jurisdiction

```ini
# EU jurisdiction — R2 with EU restriction
[global]
repo1-type=s3
repo1-s3-bucket=podgres-eu
repo1-s3-endpoint=<accountId>.eu.r2.cloudflarestorage.com
repo1-s3-region=auto
repo1-s3-key=<access-key>
repo1-s3-secret=<secret-key>

# India jurisdiction — AWS Mumbai
[global]
repo1-type=s3
repo1-s3-bucket=podgres-india
repo1-s3-endpoint=s3.ap-south-1.amazonaws.com
repo1-s3-region=ap-south-1
repo1-s3-key=<access-key>
repo1-s3-secret=<secret-key>

# Nigeria jurisdiction — MinIO Lagos
[global]
repo1-type=s3
repo1-s3-bucket=podgres-nigeria
repo1-s3-endpoint=minio.lagos.example.com
repo1-s3-region=us-east-1
repo1-s3-key=<access-key>
repo1-s3-secret=<secret-key>
repo1-s3-uri-style=path
```

### What Changes in the Codebase

| Component | Change | Effort |
|---|---|---|
| **D1 schema** | Add `jurisdiction` column to `databases` table (default: `auto`) | 0.5 day |
| **API: POST /databases** | Accept `jurisdiction` parameter (enum: auto, eu, us, india, nigeria, china, brazil, me) | 0.5 days |
| **DO: setupPgBackRestConfig()** | Read jurisdiction from D1, select S3 endpoint/bucket/credentials accordingly | 2-3 days |
| **DO: restoreFromBackup()** | No change — pgBackRest reads its own config, already points to correct endpoint | 0 days |
| **DO: handleBranch()** | R2 upload stays global (snapshot download is fast regardless of region) | 0 days |
| **S3 credentials** | Store per-region credentials as Worker secrets or in a config table | 1-2 days |
| **Dashboard UI** | Region selector dropdown during database creation | 1-2 days |
| **Pricing** | Some regions may have higher S3 costs (India, China) — pass-through pricing | 0.5 days |
| **Total** | | **6-9 days** |

### What Does NOT Change

- **pgBackRest restore flow** — reads its own config, works with any S3 endpoint
- **WAL archiving** — `archive_command` uses the configured S3 endpoint
- **Cold start** — same flow, just different S3 endpoint
- **pg_dump streaming** — uploads to R2 (global), not jurisdiction-specific
- **Query serving** — DO runs PG locally, queries are local

---

## Feasibility Verdict

| Aspect | Verdict | Notes |
|---|---|---|
| **pgBackRest S3 routing** | **FEASIBLE** | pgBackRest natively supports per-stanza S3 endpoint config |
| **Multi-provider support** | **FEASIBLE** | S3 API compatible with AWS, R2, MinIO, Alibaba, Tencent |
| **Nigeria storage** | **FEASIBLE** | Self-hosted MinIO in Lagos, or AWS Cape Town (nearest hyperscaler) |
| **India storage** | **FEASIBLE** | AWS Mumbai `ap-south-1` — mature, reliable, DPDP-compliant |
| **China storage** | **FEASIBLE but COMPLEX** | Requires ICP license for AWS China; Alibaba/Tencent easier. PIPL compliance mandatory |
| **EU storage** | **FEASIBLE** | R2 EU jurisdiction or AWS eu-central-1 |
| **Brazil storage** | **FEASIBLE** | AWS sa-east-1 |
| **Middle East storage** | **FEASIBLE** | AWS me-central-1 (UAE) |
| **Container regions** | **LIMITED** | CF containers only 4 regions. EU/US containers with S3 in other regions is the workaround |
| **Cost impact** | **VARIABLE** | S3 pricing varies by region. India ~$0.024/GB, China ~$0.03/GB, EU ~$0.022/GB |

### Key Constraint: Container vs Storage Region

Cloudflare containers can only run in `ENAM`, `WNAM`, `EEUR`, `WEUR`. But S3 storage can be anywhere. The architecture is:

```
Container (EU/US) ← runs PG + pgBackRest
       ↓
S3 Storage (user's chosen jurisdiction)
```

**The container runs where Cloudflare allows. The data lives where the user needs it.**

This means:
- An Indian user's database runs in a CF EU/US container
- But their backups are in AWS Mumbai
- PG queries are local to the container (fast)
- Backup/restore pulls from Mumbai (slower on cold start for Indian users)

### Cold Start Impact by Region

| User Region | Container Region | S3 Region | Expected Cold Start |
|---|---|---|---|
| US | ENAM/WNAM | US (R2 or S3) | ~9s (same region) |
| EU | EEUR/WEUR | EU (R2 or S3) | ~9s (same region) |
| India | WEUR (nearest) | AWS Mumbai | ~12-15s (cross-region) |
| Nigeria | ENAM/WEUR | MinIO Lagos or Cape Town | ~12-15s (cross-region) |
| China | EEUR/WEUR | Alibaba OSS China | ~15-20s (cross-region) |

---

## Implementation Priority

| Jurisdiction | Priority | Reason |
|---|---|---|
| **EU** | 1 | GDPR compliance, largest market, R2 already supports it |
| **US** | 2 | FedRAMP compliance, large market |
| **India** | 3 | Large developer market, DPDP compliance |
| **Brazil** | 4 | Growing market, LGPD compliance |
| **Nigeria** | 5 | Our home market, NDPA compliance |
| **Middle East** | 6 | Growing market |
| **China** | 7 | Complex regulations, ICP requirement |

---

## Recommended Next Steps

1. **Add jurisdiction column to D1** — `ALTER TABLE databases ADD COLUMN jurisdiction TEXT DEFAULT 'auto'`
2. **Implement S3 endpoint routing in setupPgBackRestConfig()** — switch endpoint/bucket based on jurisdiction
3. **Store S3 credentials as Worker secrets** — per-region access keys
4. **Add region selector to API** — `POST /databases { jurisdiction: 'india' }`
5. **Test with AWS Mumbai** — validate pgBackRest archive/restore with cross-region S3
6. **Dashboard UI** — region picker during database creation
