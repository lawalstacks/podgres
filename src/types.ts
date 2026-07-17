import type { DurableObjectNamespace, D1Database, R2Bucket } from '@cloudflare/workers-types';

export interface Env {
	DB: D1Database;
	ARCHIVE: R2Bucket;
	PODGRES_DO: DurableObjectNamespace;
	PODGRES_SANDBOX: DurableObjectNamespace;
	CF_ACCOUNT_ID: string;
	CLOUDFLARE_API_TOKEN: string;
	CLOUDFLARE_TUNNEL_ACCOUNT_ID: string;
	CLOUDFLARE_ZONE_ID: string;
	R2_ACCESS_KEY_ID: string;
	R2_SECRET_ACCESS_KEY: string;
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
