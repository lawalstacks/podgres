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
