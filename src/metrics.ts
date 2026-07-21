import type { AnalyticsEngineDataset } from '@cloudflare/workers-types';

export type QueryType = 'read' | 'write' | 'multi' | 'error';

const WRITE_PATTERN = /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|MERGE)\b/i;

export function classifyQuery(sql: string): QueryType {
	if (sql.includes(';') && sql.trim().split(';').filter(Boolean).length > 1) return 'multi';
	if (WRITE_PATTERN.test(sql.trim())) return 'write';
	return 'read';
}

export function writeQueryMetric(
	env: { METRICS?: AnalyticsEngineDataset },
	clientId: string,
	tier: string,
	queryType: QueryType,
	durationMs: number,
	rowCount: number,
): void {
	try {
		if (!env.METRICS) {
			console.error(`[metrics] METRICS binding not available for ${clientId}`);
			return;
		}
		env.METRICS.writeDataPoint({
			blobs: [clientId, tier, queryType],
			doubles: [durationMs, rowCount],
		});
	} catch (err: any) {
		console.error(`[metrics] writeDataPoint failed: ${err.message}`);
	}
}
