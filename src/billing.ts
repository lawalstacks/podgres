import type { D1Database } from '@cloudflare/workers-types';
import { usageHourly, balances, computeHours } from '../db/schema';
import { drizzle } from 'drizzle-orm/d1';
import { eq, sql } from 'drizzle-orm';
import { PRICING, type Tier } from './tiers';

/**
 * Billing & Usage Tracking Module
 *
 * PURPOSE: Tracks compute usage, storage, and balances for pay-per-use billing.
 * All billing operations use D1 (SQLite) for ACID transactions and persistence.
 *
 * DATA MODEL:
 * - usageHourly: Per-hour query metrics (cpuMs, queryCount, readCount, writeCount, etc.)
 * - balances: User balance (balanceUsd, freeHoursUsed, dayPassActive)
 * - computeHours: Individual compute sessions (start, end, duration, cost)
 *
 * BILLING FLOW:
 * 1. Every query → recordUsage() → increment hourly counters in D1
 * 2. Every query → canRunQuery() → check balance/free hours/day pass
 * 3. Container start → recordComputeSession() → charge hourly rate
 * 4. Free hours deducted first, then balance, then day pass
 *
 * PRICING (per hour):
 * - Free: $0.008/hr, 50 free hours/month
 * - Starter: $0.015/hr
 * - Pro: $0.030/hr
 * - Business: $0.060/hr
 * - Enterprise: $0.120/hr
 *
 * DISK STORAGE:
 * - recordStorageUsage() tracks pg_database_size() after write queries
 * - Used for billing and monitoring (not enforcement — disk guard uses physical disk)
 */
export type QueryType = 'read' | 'write' | 'multi' | 'error';

export interface UsageRecord {
	clientId: string;
	tier: string;
	queryType: QueryType;
	durationMs: number;
	rowCount: number;
}

const MIN_TOPUP = 5;
const FREE_TIER: Tier = 'free';

function getMonthKey(): string {
	const now = new Date();
	return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

function getHourKey(): string {
	const now = new Date();
	return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}-${String(now.getUTCHours()).padStart(2, '0')}`;
}

function generateId(clientId: string, hour: string): string {
	return `${clientId}_${hour}`;
}

const WRITE_PATTERN = /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|MERGE)\b/i;

export function classifyQuery(sql: string): QueryType {
	if (sql.includes(';') && sql.trim().split(';').filter(Boolean).length > 1) return 'multi';
	if (WRITE_PATTERN.test(sql.trim())) return 'write';
	return 'read';
}

export async function recordUsage(
	db: D1Database,
	record: UsageRecord,
): Promise<void> {
	try {
		const hour = getHourKey();
		const id = generateId(record.clientId, hour);
		const orm = drizzle(db);

		await orm.insert(usageHourly)
			.values({
				id,
				clientId: record.clientId,
				hour,
				tier: record.tier,
				cpuMs: Math.round(record.durationMs),
				queryCount: 1,
				errorCount: record.queryType === 'error' ? 1 : 0,
				readCount: record.queryType === 'read' ? 1 : 0,
				writeCount: record.queryType === 'write' ? 1 : 0,
				multiCount: record.queryType === 'multi' ? 1 : 0,
				rowCount: record.rowCount,
			})
			.onConflictDoUpdate({
				target: usageHourly.id,
				set: {
					cpuMs: sql`${usageHourly.cpuMs} + ${Math.round(record.durationMs)}`,
					queryCount: sql`${usageHourly.queryCount} + 1`,
					errorCount: sql`${usageHourly.errorCount} + ${record.queryType === 'error' ? 1 : 0}`,
					readCount: sql`${usageHourly.readCount} + ${record.queryType === 'read' ? 1 : 0}`,
					writeCount: sql`${usageHourly.writeCount} + ${record.queryType === 'write' ? 1 : 0}`,
					multiCount: sql`${usageHourly.multiCount} + ${record.queryType === 'multi' ? 1 : 0}`,
					rowCount: sql`${usageHourly.rowCount} + ${record.rowCount}`,
				},
			});
	} catch (err: any) {
		console.error(`[billing] recordUsage failed for ${record.clientId}: ${err.message}`);
	}
}

export async function recordUsageDirect(
	db: D1Database,
	clientId: string,
	tier: string,
	durationMs: number,
	queryType: QueryType,
	rowCount: number,
): Promise<void> {
	return recordUsage(db, { clientId, tier, queryType, durationMs, rowCount });
}

export async function recordStorageUsage(
	db: D1Database,
	clientId: string,
	tier: string,
	storageBytes: number,
): Promise<void> {
	try {
		const hour = getHourKey();
		const id = generateId(clientId, hour);
		const orm = drizzle(db);

		await orm.insert(usageHourly)
			.values({
				id,
				clientId,
				hour,
				tier,
				storageBytes,
				cpuMs: 0,
				queryCount: 0,
				errorCount: 0,
				readCount: 0,
				writeCount: 0,
				multiCount: 0,
				rowCount: 0,
			})
			.onConflictDoUpdate({
				target: usageHourly.id,
				set: { storageBytes },
			});
	} catch (err: any) {
		console.error(`[billing] recordStorageUsage failed for ${clientId}: ${err.message}`);
	}
}

export interface HourlyUsage {
	hour: string;
	queryCount: number;
	errorCount: number;
	cpuMs: number;
	readCount: number;
	writeCount: number;
	multiCount: number;
	rowCount: number;
}

export async function getUsage(
	db: D1Database,
	clientId: string,
	hours: number = 24,
): Promise<HourlyUsage[]> {
	const orm = drizzle(db);
	const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000);
	const cutoffKey = `${cutoff.getUTCFullYear()}-${String(cutoff.getUTCMonth() + 1).padStart(2, '0')}-${String(cutoff.getUTCDate()).padStart(2, '0')}-${String(cutoff.getUTCHours()).padStart(2, '0')}`;

	const rows = await orm
		.select()
		.from(usageHourly)
		.where(sql`${usageHourly.clientId} = ${clientId} AND ${usageHourly.hour} >= ${cutoffKey}`)
		.orderBy(usageHourly.hour)
		.all();

	return rows as unknown as HourlyUsage[];
}

export async function getUsageSummary(
	db: D1Database,
	clientId: string,
): Promise<{
	totalQueries: number;
	totalErrors: number;
	totalCpuMs: number;
	hourly: HourlyUsage[];
	disk?: { usedMB: number; totalMB: number; percent: number; limitMB: number; warning: string | null };
}> {
	const hourly = await getUsage(db, clientId, 168);
	const totalQueries = hourly.reduce((s, h) => s + h.queryCount, 0);
	const totalErrors = hourly.reduce((s, h) => s + h.errorCount, 0);
	const totalCpuMs = hourly.reduce((s, h) => s + h.cpuMs, 0);
	return { totalQueries, totalErrors, totalCpuMs, hourly };
}

// ─── Balance & Compute Hours ─────────────────────────────────────

export interface BalanceRow {
	clientId: string;
	balanceUsd: number;
	totalDeposited: number;
	totalSpent: number;
	freeHoursUsed: number;
	freeHoursResetMonth: string;
	dayPassActive: number | null;
	tier: string;
}

export async function getOrCreateBalance(
	db: D1Database,
	clientId: string,
	tier: string,
): Promise<BalanceRow> {
	const orm = drizzle(db);
	const existing = await orm
		.select()
		.from(balances)
		.where(eq(balances.clientId, clientId))
		.get();

	if (existing) return existing as unknown as BalanceRow;

	const month = getMonthKey();
	await orm.insert(balances).values({
		id: `bal_${clientId}`,
		clientId,
		tier,
		freeHoursResetMonth: month,
	});
	const created = await orm
		.select()
		.from(balances)
		.where(eq(balances.clientId, clientId))
		.get();
	return created as unknown as BalanceRow;
}

export async function topUpBalance(
	db: D1Database,
	clientId: string,
	amountUsd: number,
): Promise<BalanceRow> {
	const orm = drizzle(db);
	const balance = await getOrCreateBalance(db, clientId, 'free');
	const newBalance = (balance.balanceUsd ?? 0) + amountUsd;
	const newDeposited = (balance.totalDeposited ?? 0) + amountUsd;

	await orm
		.update(balances)
		.set({
			balanceUsd: newBalance,
			totalDeposited: newDeposited,
			updatedAt: sql`(unixepoch())`,
		})
		.where(eq(balances.clientId, clientId));

	return { ...balance, balanceUsd: newBalance, totalDeposited: newDeposited };
}

export async function getBalance(
	db: D1Database,
	clientId: string,
): Promise<BalanceRow | null> {
	const orm = drizzle(db);
	const row = await orm
		.select()
		.from(balances)
		.where(eq(balances.clientId, clientId))
		.get();
	return row as unknown as BalanceRow | null;
}

export async function deductBalance(
	db: D1Database,
	clientId: string,
	amountUsd: number,
): Promise<void> {
	const orm = drizzle(db);
	await orm
		.update(balances)
		.set({
			balanceUsd: sql`${balances.balanceUsd} - ${amountUsd}`,
			totalSpent: sql`${balances.totalSpent} + ${amountUsd}`,
			updatedAt: sql`(unixepoch())`,
		})
		.where(eq(balances.clientId, clientId));
}

export async function canRunQuery(
	db: D1Database,
	clientId: string,
	tier: string,
): Promise<{ allowed: boolean; reason?: string }> {
	try {
		const balance = await getOrCreateBalance(db, clientId, tier);
		const pricing = PRICING[tier as keyof typeof PRICING];
		if (!pricing) return { allowed: true };

		// Check day pass
		if (balance.dayPassActive) {
			const elapsed = Date.now() - balance.dayPassActive;
			if (elapsed < 86400000) return { allowed: true };
		}

		// Check free hours
		if (pricing.freeHoursPerMonth > 0) {
			const currentMonth = getMonthKey();
			if (balance.freeHoursResetMonth !== currentMonth) {
				const orm = drizzle(db);
				await orm
					.update(balances)
					.set({ freeHoursUsed: 0, freeHoursResetMonth: currentMonth })
					.where(eq(balances.clientId, clientId));
				balance.freeHoursUsed = 0;
			}
			if ((balance.freeHoursUsed ?? 0) < pricing.freeHoursPerMonth) {
				return { allowed: true };
			}
		}

		// Check balance
		if ((balance.balanceUsd ?? 0) > 0) return { allowed: true };

		return {
			allowed: false,
			reason: `Balance depleted. Top up $${MIN_TOPUP}+ to resume. Free tier includes ${pricing.freeHoursPerMonth || 0} hours/month.`,
		};
	} catch (err: any) {
		console.error(`[billing] canRunQuery failed for ${clientId}: ${err.message}`);
		return { allowed: true };
	}
}

export async function useFreeHour(
	db: D1Database,
	clientId: string,
	tier: string,
): Promise<boolean> {
	try {
		const pricing = PRICING[tier as keyof typeof PRICING];
		if (!pricing || pricing.freeHoursPerMonth === 0) return false;

		const orm = drizzle(db);
		const balance = await getOrCreateBalance(db, clientId, tier);
		const currentMonth = getMonthKey();

		if (balance.freeHoursResetMonth !== currentMonth) {
			await orm
				.update(balances)
				.set({ freeHoursUsed: 1, freeHoursResetMonth: currentMonth })
				.where(eq(balances.clientId, clientId));
			return true;
		}

		if ((balance.freeHoursUsed ?? 0) < pricing.freeHoursPerMonth) {
			await orm
				.update(balances)
				.set({ freeHoursUsed: sql`${balances.freeHoursUsed} + 1` })
				.where(eq(balances.clientId, clientId));
			return true;
		}
		return false;
	} catch {
		return false;
	}
}

/**
 * Uptime accrued in the current UTC calendar month, from real compute
 * session ledger rows — the same data that charges balances.
 */
export async function getUptimeSummary(
	db: D1Database,
	clientId: string,
): Promise<{ hours: number; costUsd: number }> {
	try {
		const now = new Date();
		const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
		const orm = drizzle(db);
		const rows = await orm
			.select({
				totalMs: sql<number>`COALESCE(SUM(${computeHours.durationMs}), 0)`,
				totalCost: sql<number>`COALESCE(SUM(${computeHours.costUsd}), 0)`,
			})
			.from(computeHours)
			.where(sql`${computeHours.clientId} = ${clientId} AND ${computeHours.startedAt} >= ${monthStart}`);
		const totalMs = Number(rows[0]?.totalMs ?? 0);
		const totalCost = Number(rows[0]?.totalCost ?? 0);
		return {
			hours: Math.round((totalMs / 3_600_000) * 100) / 100,
			costUsd: Math.round(totalCost * 1000) / 1000,
		};
	} catch {
		return { hours: 0, costUsd: 0 };
	}
}

export async function recordComputeSession(	db: D1Database,
	clientId: string,
	tier: string,
	startedAt: number,
	endedAt: number,
): Promise<{ durationMs: number; costUsd: number }> {
	const durationMs = endedAt - startedAt;
	if (durationMs < 60000) return { durationMs, costUsd: 0 };

	const pricing = PRICING[tier as keyof typeof PRICING];
	const hourlyRate = pricing?.hourlyUsd ?? 0.008;
	const hours = durationMs / 3600000;
	const costUsd = Math.round(hours * hourlyRate * 1000) / 1000;

	try {
		const orm = drizzle(db);
		const id = `ch_${clientId}_${startedAt}`;

		await orm.insert(computeHours).values({
			id,
			clientId,
			tier,
			startedAt,
			endedAt,
			durationMs,
			costUsd,
		});

		// Check if there are free hours to use first
		const usedFree = await useFreeHour(db, clientId, tier);
		if (!usedFree) {
			await deductBalance(db, clientId, costUsd);
			await orm
				.update(computeHours)
				.set({ chargedToBalance: sql`(unixepoch())` })
				.where(eq(computeHours.id, id));
		}
	} catch (err: any) {
		console.error(`[billing] recordComputeSession failed: ${err.message}`);
	}

	return { durationMs, costUsd };
}

export async function buyDayPass(
	db: D1Database,
	clientId: string,
	tier: string,
): Promise<{ ok: boolean; error?: string }> {
	const pricing = PRICING[tier as keyof typeof PRICING];
	if (!pricing) return { ok: false, error: 'Invalid tier' };

	const balance = await getOrCreateBalance(db, clientId, tier);
	if ((balance.balanceUsd ?? 0) < pricing.dayPassUsd) {
		return { ok: false, error: `Insufficient balance. Day pass costs $${pricing.dayPassUsd}. Top up $${MIN_TOPUP}+` };
	}

	const orm = drizzle(db);
	await deductBalance(db, clientId, pricing.dayPassUsd);
	await orm
		.update(balances)
		.set({ dayPassActive: Date.now() })
		.where(eq(balances.clientId, clientId));

	return { ok: true };
}

export async function upgradeTier(
	db: D1Database,
	clientId: string,
	newTier: string,
): Promise<void> {
	const orm = drizzle(db);
	await orm
		.update(balances)
		.set({ tier: newTier })
		.where(eq(balances.clientId, clientId));
}
