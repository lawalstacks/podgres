import type { AnalyticsEngineDataset, DurableObjectNamespace, D1Database, R2Bucket, Queue } from '@cloudflare/workers-types';

export type Tier = 'free' | 'starter' | 'pro' | 'business' | 'enterprise';

export const TIERS: Record<Tier, { instanceType: string; vcpu: number; ramMB: number; diskMB: number; sleepAfter: string; maxConnections: number }> = {
	free:     { instanceType: 'basic',        vcpu: 0.25, ramMB: 1024,  diskMB: 4096,  sleepAfter: '5m',  maxConnections: 10 },
	starter:  { instanceType: 'standard-1',   vcpu: 0.5,  ramMB: 4096,  diskMB: 8192,  sleepAfter: '30m', maxConnections: 25 },
	pro:      { instanceType: 'standard-2',   vcpu: 1,    ramMB: 6144,  diskMB: 12288, sleepAfter: '2h',  maxConnections: 50 },
	business: { instanceType: 'standard-3',   vcpu: 2,    ramMB: 8192,  diskMB: 16384, sleepAfter: '24h', maxConnections: 75 },
	enterprise: { instanceType: 'standard-4', vcpu: 4,    ramMB: 12288, diskMB: 20480, sleepAfter: 'never', maxConnections: 100 },
};

export interface Env {
	DB: D1Database;
	ARCHIVE: R2Bucket;
	METRICS: AnalyticsEngineDataset;
	PODGRES_DO: DurableObjectNamespace;
	PODGRES_SANDBOX: DurableObjectNamespace;
	PODGRES_SANDBOX_FREE: DurableObjectNamespace;
	PODGRES_SANDBOX_STARTER: DurableObjectNamespace;
	PODGRES_SANDBOX_PRO: DurableObjectNamespace;
	PODGRES_SANDBOX_BUSINESS: DurableObjectNamespace;
	PODGRES_SANDBOX_ENTERPRISE: DurableObjectNamespace;
	CF_ACCOUNT_ID: string;
	CLOUDFLARE_API_TOKEN: string;
	CLOUDFLARE_TUNNEL_ACCOUNT_ID: string;
	CLOUDFLARE_ZONE_ID: string;
	R2_ACCESS_KEY_ID: string;
	R2_SECRET_ACCESS_KEY: string;
	PG_STAT_QUEUE: Queue;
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
