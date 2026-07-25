/**
 * Tier Configuration & Pricing
 *
 * PURPOSE: Defines container resources, limits, and pricing for each tier.
 * Tiers control hardware allocation, feature availability, and billing rates.
 *
 * TIER ARCHITECTURE:
 * Each tier maps to a Cloudflare Container class with dedicated resources.
 * Containers are isolated (no shared Postgres processes) and evicted after
 * sleepAfter inactivity, restored from R2 backup on next query.
 *
 * DISK GUARD:
 * diskMB is the authoritative limit for disk usage enforcement.
 * The guard calculates: disk.usedMB / TIERS[tier].diskMB
 * At 80%: writes paused (reads allowed)
 * At 95%: all queries blocked
 *
 * CONTAINER CLASSES:
 * - free: basic (1/4 vCPU, 1GB RAM, 4GB disk)
 * - starter: standard-1 (1/2 vCPU, 4GB RAM, 8GB disk)
 * - pro: standard-2 (1 vCPU, 6GB RAM, 12GB disk)
 * - business: standard-3 (2 vCPU, 8GB RAM, 16GB disk)
 * - enterprise: standard-4 (4 vCPU, 12GB RAM, 20GB disk)
 */
export type Tier = 'free' | 'starter' | 'pro' | 'business' | 'enterprise';

export interface TierConfig {
	instanceType: string;
	vcpu: number;
	ramMB: number;
	diskMB: number;
	sleepAfter: string;
	maxConnections: number;
}

export const TIERS: Record<Tier, TierConfig> = {
	free:     { instanceType: 'basic',        vcpu: 0.25, ramMB: 1024,  diskMB: 4096,  sleepAfter: '30m', maxConnections: 10 },
	starter:  { instanceType: 'standard-1',   vcpu: 0.5,  ramMB: 4096,  diskMB: 8192,  sleepAfter: '30m', maxConnections: 25 },
	pro:      { instanceType: 'standard-2',   vcpu: 1,    ramMB: 6144,  diskMB: 12288, sleepAfter: '2h',  maxConnections: 50 },
	business: { instanceType: 'standard-3',   vcpu: 2,    ramMB: 8192,  diskMB: 16384, sleepAfter: '24h', maxConnections: 75 },
	enterprise: { instanceType: 'standard-4', vcpu: 4,    ramMB: 12288, diskMB: 20480, sleepAfter: 'never', maxConnections: 100 },
};

export const TIER_LIST: Tier[] = ['free', 'starter', 'pro', 'business', 'enterprise'];

export function getTier(tier: string): TierConfig {
	const t = TIERS[tier as Tier] || TIERS.free;
	return t;
}

export function isTier(value: string): value is Tier {
	return TIER_LIST.includes(value as Tier);
}

export interface PricingConfig {
	label: string;
	hourlyUsd: number;
	freeHoursPerMonth: number;
	dayPassUsd: number;
}

export const PRICING: Record<Tier, PricingConfig> = {
	free:      { label: 'P1',   hourlyUsd: 0.008, freeHoursPerMonth: 50,  dayPassUsd: 0.15 },
	starter:   { label: 'P2',   hourlyUsd: 0.015, freeHoursPerMonth: 0,   dayPassUsd: 0.25 },
	pro:       { label: 'P4',   hourlyUsd: 0.030, freeHoursPerMonth: 0,   dayPassUsd: 0.50 },
	business:  { label: 'P8',   hourlyUsd: 0.060, freeHoursPerMonth: 0,   dayPassUsd: 1.00 },
	enterprise:{ label: 'P16',  hourlyUsd: 0.120, freeHoursPerMonth: 0,   dayPassUsd: 2.00 },
};

export function tierPricePerHour(tier: string): number {
	return PRICING[tier as Tier]?.hourlyUsd ?? 0.008;
}

export function tierLabel(tier: string): string {
	return PRICING[tier as Tier]?.label ?? 'P1';
}

export interface TierFeatures {
	maxApiKeys: number;
	maxDatabases: number;
	backupRetentionDays: number;
	egressGB: number;
	storageGB: number;
	wsEnabled: boolean;
	alwaysOn: boolean;
	maxReplicas: number;
	branches: boolean;
	defaultReplicas: boolean;
}

export const TIER_FEATURES: Record<Tier, TierFeatures> = {
	free: {
		maxApiKeys: 2,
		maxDatabases: 1,
		backupRetentionDays: 7,
		egressGB: 5,
		storageGB: 0.5,
		wsEnabled: true,
		alwaysOn: false,
		maxReplicas: 0,
		branches: false,
		defaultReplicas: false,
	},
	starter: {
		maxApiKeys: 10,
		maxDatabases: 3,
		backupRetentionDays: 14,
		egressGB: 50,
		storageGB: 2,
		wsEnabled: true,
		alwaysOn: false,
		maxReplicas: 1,
		branches: false,
		defaultReplicas: false,
	},
	pro: {
		maxApiKeys: 100,
		maxDatabases: 10,
		backupRetentionDays: 30,
		egressGB: 250,
		storageGB: 5,
		wsEnabled: true,
		alwaysOn: false,
		maxReplicas: 1,
		branches: true,
		defaultReplicas: true,
	},
	business: {
		maxApiKeys: 1000,
		maxDatabases: 25,
		backupRetentionDays: 30,
		egressGB: 500,
		storageGB: 20,
		wsEnabled: true,
		alwaysOn: true,
		maxReplicas: 2,
		branches: true,
		defaultReplicas: true,
	},
	enterprise: {
		maxApiKeys: 10000,
		maxDatabases: 100,
		backupRetentionDays: 90,
		egressGB: 5000,
		storageGB: 100,
		wsEnabled: true,
		alwaysOn: true,
		maxReplicas: 4,
		branches: true,
		defaultReplicas: true,
	},
};

export interface TierMeta {
	tier: Tier;
	label: string;
	price: number;
	priceLabel: string;
}

export const TIER_META: Record<Tier, TierMeta> = {
	free:      { tier: 'free',      label: 'P1',   price: 0,   priceLabel: '$0.008/hr' },
	starter:   { tier: 'starter',   label: 'P2',   price: 9,   priceLabel: '$0.015/hr' },
	pro:       { tier: 'pro',       label: 'P4',   price: 25,  priceLabel: '$0.030/hr' },
	business:  { tier: 'business',  label: 'P8',   price: 69,  priceLabel: '$0.060/hr' },
	enterprise:{ tier: 'enterprise',label: 'P16',  price: 0,   priceLabel: '$0.120/hr' },
};
