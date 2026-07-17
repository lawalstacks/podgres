import { drizzle } from 'drizzle-orm/d1';
import type { D1Database } from '@cloudflare/workers-types';
import * as schema from './schema';

export * from './schema';
export { eq, and, or, sql, desc, asc, inArray, gte, lt, ne } from 'drizzle-orm';

export function createDb(d1: D1Database) {
	return drizzle(d1, { schema });
}
