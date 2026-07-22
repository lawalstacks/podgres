# Podgres — Pricing & Tiers

**Status**: Final  
**Date**: 2026-07-21  

---

## Model

**Pay per running hour + storage. Nothing else.**

Pick an instance size. Your database runs while you use it, sleeps when idle, and you only pay for the hours it's awake. Storage is metered per GB-month.

No tiers. No plans. No credits math. Just compute hours and storage.

---

## Instance Sizes

| Name | vCPU | RAM | Disk | Connections | Sleep after | Hourly | Always-on/mo |
|---|---|---|---|---|---|---|---|
| P1   | 0.25 | 1 GB  | 4 GB  | 10  | 5 min  | $0.008  | ~$5.76  |
| P2   | 0.5  | 4 GB  | 8 GB  | 25  | 30 min | $0.015  | ~$10.80 |
| P4   | 1    | 6 GB  | 12 GB | 50  | 2 h    | $0.030  | ~$21.60 |
| P8   | 2    | 8 GB  | 16 GB | 75  | Config | $0.060  | ~$43.20 |
| P16  | 4    | 12 GB | 20 GB | 100 | Never  | $0.120  | ~$86.40 |

**Instance naming**: P + vCPU multiplier. P4 = 1 vCPU, P8 = 2 vCPU, P16 = 4 vCPU. Scans at a glance.

---

## Storage

| Meter | Rate |
|---|---|
| Storage (SSD) | $0.25/GB/month |
| Included per database | 0 GB — pay only for what you use |
| Billing | Prorated hourly |

**Zero egress** — R2 has no egress fees. Reads from Workers are free. Serverless Postgres at serverless storage pricing.

---

## Free Tier

| What | Limit |
|---|---|
| Instance | P1 (0.25 vCPU, 1 GB RAM) |
| Free compute hours | **50 hours/month** (~1.6 h/day) |
| Storage | 500 MB included |
| Databases | 1 |
| Branches | 1 |
| No credit card | ✅ |

After 50 free hours, database sleeps until next month or top-up.

---

## How Billing Works

```
                     $5 top-up
                         │
                         ▼
┌─────────┐    ┌────────────────┐    ┌──────────────┐
│  $0     │───▶│  $5.00 balance │───▶│  DB runs      │
│ Paused  │    │  50 free hrs   │    │  -$0.008/hr  │
└─────────┘    └────────────────┘    └──────┬───────┘
      ▲                                     │
      │            ┌──────────────┐         │
      └────────────│  Balance = 0 │◀────────┘
                   │  DB pauses   │
                   └──────────────┘
```

1. Sign up → get 50 free P1 hours/month. No card needed.
2. Run out of free hours? Database sleeps. Top up **$5 minimum** and it resumes.
3. Balance burns at the instance's hourly rate only while the database is awake.
4. Balance hits $0? Database pauses until next top-up.
5. Unused balance rolls over. No expiry.
6. Each month, free hours refresh (stacked on top of your balance).

**Day pass override**: Instead of metered billing, buy a 24-hour pass for your instance size. Database stays awake for 24 hours regardless of activity. Useful for CI, migrations, or known burst days.

| Instance | Day pass |
|---|---|
| P1   | $0.15 |
| P2   | $0.25 |
| P4   | $0.50 |
| P8   | $1.00 |
| P16  | $2.00 |

---

## Compute Hour Tracking

No cron. No polling. Event-based lifecycle tracking:

```
Container starts ──→ save compute_start_at (DO storage)
                   │
Container wakes ───→ close previous period → write usage to D1
  (ensurePostgres)    save new compute_start_at
                   │
Query arrives ─────→ ensurePostgres() → if was sleeping, above
                   │
Container sleeps ──→ no action (tracked on next wake)
                   │
Destroy ───────────→ close final period → write usage to D1
```

Every billing write is non-blocking (`waitUntil`). Zero impact on query latency.

---

## Competitive Positioning

### vs Xata

| | Xata | Podgres | Podgres wins |
|---|---|---|---|
| Micro/P1 | $0.012/hr | **$0.008/hr** | 33% cheaper |
| Storage | $0.28/GB | **$0.25/GB** | 11% cheaper |
| Egress | $0.09/GB | **$0** | Infinite savings for Workers users |
| Free tier | $100 for 14 days | **50 hours/month forever** | Real free, not a trial |
| Network from Workers | 50-150ms (cross-cloud) | **<1ms** (same edge) | Latency |
| HTTP API | SDK required | **Native fetch()** | Simplicity |

### vs Neon

| | Neon | Podgres | Podgres wins |
|---|---|---|---|
| 0.25 CU / P1 | ~$0.026/hr | **$0.008/hr** | 3x cheaper |
| Storage | $0.35/GB | **$0.25/GB** | 29% cheaper |
| Free tier | 100 CU-hours (complex) | **50 P1 hours (simple)** | Understanding |
| Egress | $0.10/GB | **$0** | Zero egress |
| Network from Workers | 50-150ms | **<1ms** | Same edge |

### vs Supabase

| | Supabase | Podgres | Podgres wins |
|---|---|---|---|
| Micro (1 GB) | $10/mo flat | **$0.008/hr (~$5.76 full time)** | Cheaper if idle |
| Network from Workers | 50-150ms | **<1ms** | Same edge |
| No idle billing | ❌ (pays 24/7) | **✅ (sleep = $0)** | Scale-to-zero |
| Free tier | 500 MB, pauses 1wk | **50 hours/mo P1** | Always available |

---

## Marketing Pitch

> **Postgres at the edge. Pay per running hour. $0 to start.**

> Your Worker and your database on the same Cloudflare network. Sub-millisecond queries, zero egress fees. No other Postgres can say that.

> Pick your instance. Top up $5. Your database sleeps when your balance hits $0. No idle tax, no surprise bills.

> 50 free hours every month. No credit card needed.

---

## Future

| Feature | Why |
|---|---|
| Reserved instances | Commit 6/12 months for 20-30% off hourly rate |
| Spend caps | Set a monthly max, auto-pause when hit |
| Team billing | Single balance shared across team databases |
| Usage alerts | Email/Slack when balance drops below threshold |
| BYOC | Run Podgres in your own Cloudflare account |
