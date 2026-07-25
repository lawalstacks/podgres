import type { AnalyticsEngineDataset } from '@cloudflare/workers-types';

/**
 * Analytics Engine Metrics Module
 *
 * PURPOSE: Records per-query metrics to Cloudflare Analytics Engine for
 * real-time monitoring, billing, and performance analysis.
 *
 * DATA MODEL:
 * Analytics Engine stores data points with indexed blobs and doubles:
 * - blobs[0]: clientId (indexed — filter by database)
 * - blobs[1]: tier (indexed — filter by pricing tier)
 * - blobs[2]: queryType (indexed — 'read', 'write', 'multi', 'error')
 * - blobs[3]: fingerprint (first 200 chars of normalized SQL)
 * - doubles[0]: durationMs (query execution time)
 * - doubles[1]: rowCount (rows returned/affected)
 *
 * QUERY PATTERNS:
 * - Slowest queries: Filter by clientId, sort by durationMs DESC
 * - Error rate: Filter by clientId + queryType='error'
 * - Read/write ratio: Filter by clientId, group by queryType
 * - Cost estimation: Sum durationMs × tier hourly rate
 *
 * USAGE: Called after every query execution in handleQuery().
 * Failures are logged but don't block query responses (best-effort).
 */
export type QueryType = 'read' | 'write' | 'multi' | 'error';

/**
 * Classifies SQL query type for metrics and billing.
 *
 * CLASSIFICATION RULES:
 * - 'multi': SQL contains ';' followed by non-whitespace (batch operations)
 * - 'write': Starts with INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, TRUNCATE, MERGE
 * - 'read': Everything else (SELECT, SHOW, EXPLAIN, etc.)
 *
 * NOTE: Classification is based on first statement only. Multi-statement
 * queries with mixed read/write are classified as 'multi'.
 */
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
	querySql?: string,
): void {
	try {
		if (!env.METRICS) {
			console.error(`[metrics] METRICS binding not available for ${clientId}`);
			return;
		}
		const fingerprint = querySql
			? querySql.replace(/\s+/g, ' ').trim().slice(0, 200)
			: '';
		env.METRICS.writeDataPoint({
			blobs: [clientId, tier, queryType, fingerprint],
			doubles: [durationMs, rowCount],
		});
	} catch (err: any) {
		console.error(`[metrics] writeQueryMetric failed: ${err.message}`);
	}
}
