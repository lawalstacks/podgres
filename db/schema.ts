import { sqliteTable, text, integer, real } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

export const databases = sqliteTable('databases', {
	id: text('id').primaryKey(),
	clientId: text('client_id').notNull().unique(),
	region: text('region').notNull(),
	tier: text('tier').notNull().default('free'),
	status: text('status').notNull().default('provisioning'),
	connectionString: text('connection_string'),
	tunnelHostname: text('tunnel_hostname'),
	createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
	updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
	deletedAt: integer('deleted_at', { mode: 'timestamp' }),
});

export const backups = sqliteTable('backups', {
	id: text('id').primaryKey(),
	databaseId: text('database_id').notNull().references(() => databases.id),
	type: text('type').notNull(), // 'base' | 'wal'
	walPath: text('wal_path'),
	sizeBytes: integer('size_bytes').notNull(),
	createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});

export const credits = sqliteTable('credits', {
	id: text('id').primaryKey(),
	clientId: text('client_id').notNull().unique(),
	balanceUsd: real('balance_usd').notNull().default(0),
	totalSpent: real('total_spent').notNull().default(0),
	updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});

export const balances = sqliteTable('podgres_balances', {
	id: text('id').primaryKey(),
	clientId: text('client_id').notNull().unique(),
	balanceUsd: real('balance_usd').notNull().default(0),
	totalDeposited: real('total_deposited').notNull().default(0),
	totalSpent: real('total_spent').notNull().default(0),
	freeHoursUsed: integer('free_hours_used').notNull().default(0),
	freeHoursResetMonth: text('free_hours_reset_month').notNull().default(''),
	dayPassActive: integer('day_pass_active', { mode: 'number' }),
	tier: text('tier').notNull().default('free'),
	createdAt: integer('created_at', { mode: 'number' }).default(sql`(unixepoch())`),
	updatedAt: integer('updated_at', { mode: 'number' }).default(sql`(unixepoch())`),
});

export const computeHours = sqliteTable('podgres_compute_hours', {
	id: text('id').primaryKey(),
	clientId: text('client_id').notNull(),
	tier: text('tier').notNull(),
	startedAt: integer('started_at', { mode: 'number' }).notNull(),
	endedAt: integer('ended_at', { mode: 'number' }),
	durationMs: integer('duration_ms'),
	costUsd: real('cost_usd'),
	chargedToBalance: integer('charged_to_balance', { mode: 'number' }),
});

export const usageHourly = sqliteTable('podgres_usage_hourly', {
	id: text('id').primaryKey(),
	clientId: text('client_id').notNull(),
	hour: text('hour').notNull(),
	tier: text('tier').notNull(),
	cpuMs: integer('cpu_ms').default(0),
	queryCount: integer('query_count').default(0),
	errorCount: integer('error_count').default(0),
	readCount: integer('read_count').default(0),
	writeCount: integer('write_count').default(0),
	multiCount: integer('multi_count').default(0),
	storageBytes: integer('storage_bytes').default(0),
	rowCount: integer('row_count').default(0),
	createdAt: integer('created_at', { mode: 'number' }).default(sql`(unixepoch())`),
});

export const usageDaily = sqliteTable('podgres_usage_daily', {
	id: text('id').primaryKey(),
	clientId: text('client_id').notNull(),
	date: text('date').notNull(),
	tier: text('tier').notNull(),
	cpuMs: integer('cpu_ms').default(0),
	queryCount: integer('query_count').default(0),
	errorCount: integer('error_count').default(0),
	storageBytes: integer('storage_bytes').default(0),
	egressBytes: integer('egress_bytes').default(0),
	createdAt: integer('created_at', { mode: 'number' }).default(sql`(unixepoch())`),
});

/**
 * Read replica metadata.
 * Replicas are separate Container DOs that restore from the primary's R2 backup
 * and consume WAL events from Cloudflare Queue to stay in sync.
 */
export const replicas = sqliteTable('podgres_replicas', {
	id: text('id').primaryKey(),
	clientId: text('client_id').notNull(),
	replicaId: text('replica_id').notNull().unique(),
	region: text('region').notNull(),
	tier: text('tier').notNull(),
	status: text('status').notNull().default('provisioning'),
	mode: text('mode').notNull().default('read_only'),
	slotName: text('slot_name'),
	queueId: text('queue_id'),
	queueName: text('queue_name').notNull(),
	createdAt: integer('created_at', { mode: 'number' }).default(sql`(unixepoch())`),
	updatedAt: integer('updated_at', { mode: 'number' }).default(sql`(unixepoch())`),
	deletedAt: integer('deleted_at', { mode: 'number' }),
});

/**
 * Durable replication progress checkpoint for each replica.
 * Stored in D1 so replicas can resume from the last known LSN after restart/rebuild.
 */
export const replicaState = sqliteTable('podgres_replica_state', {
	id: text('id').primaryKey(),
	clientId: text('client_id').notNull(),
	replicaId: text('replica_id').notNull().unique(),
	appliedLsn: text('applied_lsn').notNull().default('0/0'),
	receivedLsn: text('received_lsn').notNull().default('0/0'),
	primaryClientId: text('primary_client_id').notNull(),
	lastHeartbeat: integer('last_heartbeat', { mode: 'number' }).default(sql`(unixepoch())`),
	updatedAt: integer('updated_at', { mode: 'number' }).default(sql`(unixepoch())`),
});
