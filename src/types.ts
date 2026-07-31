import type { AnalyticsEngineDataset, DurableObjectNamespace, D1Database, R2Bucket, Queue } from '@cloudflare/workers-types';
export type { Tier } from './tiers';
export { TIERS, getTier, isTier, TIER_LIST, TIER_FEATURES, TIER_META, type TierFeatures, type TierMeta, type TierConfig } from './tiers';

export interface Env {
	DB: D1Database;
	ARCHIVE: R2Bucket;
	BRANCHES: R2Bucket;
	METRICS: AnalyticsEngineDataset;
	PODGRES_DO: DurableObjectNamespace;
	PODGRES_SANDBOX: DurableObjectNamespace;
	PODGRES_SANDBOX_FREE: DurableObjectNamespace;
	PODGRES_SANDBOX_STARTER: DurableObjectNamespace;
	PODGRES_SANDBOX_PRO: DurableObjectNamespace;
	PODGRES_SANDBOX_BUSINESS: DurableObjectNamespace;
	PODGRES_SANDBOX_ENTERPRISE: DurableObjectNamespace;
	PODGRES_ROUTER: DurableObjectNamespace;
	CF_ACCOUNT_ID: string;
	WORKER_URL?: string;
	CLOUDFLARE_API_TOKEN: string;
	CLOUDFLARE_TUNNEL_ACCOUNT_ID: string;
	CLOUDFLARE_ZONE_ID: string;
	R2_ACCESS_KEY_ID: string;
	R2_SECRET_ACCESS_KEY: string;
	PG_STAT_QUEUE: Queue;
	WAL_EVENTS_QUEUE: Queue;
	ADMIN_TOKEN?: string;
	ROUTER_ENABLED?: string;
}

export type Region = 'weur' | 'enam' | 'apac' | 'oc' | 'afr' | 'me' | 'sam';

export type DbStatus = 'provisioning' | 'active' | 'idle' | 'restoring' | 'failed' | 'deleted';

export interface ProvisionRequest {
	clientId: string;
	region: Region;
	tier?: string;
}

export interface DatabaseMetadata {
	id: string;
	clientId: string;
	region: Region;
	tier: string;
	status: DbStatus;
	connectionString: string | null;
	tunnelHostname: string | null;
	createdAt: number;
	updatedAt: number;
}
