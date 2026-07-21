import { pgTable, serial, text, timestamp, integer, boolean } from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	email: text('email').notNull().unique(),
	age: integer('age'),
	isActive: boolean('is_active').default(true),
	createdAt: timestamp('created_at').defaultNow(),
});

export const posts = pgTable('posts', {
	id: serial('id').primaryKey(),
	title: text('title').notNull(),
	content: text('content'),
	authorId: integer('author_id').notNull().references(() => users.id),
	createdAt: timestamp('created_at').defaultNow(),
});
