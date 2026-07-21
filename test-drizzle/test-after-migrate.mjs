import { pgTable, serial, text, integer, boolean, timestamp } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { sql } from 'drizzle-orm';

const DB_ID = 'test-drizzle-1';
const API_KEY = 'pod_v1_bQ2HS2UoTKhlRg9rraVvdEqPXQ2e3iV044YWDuyhOWk';
const BASE = 'https://podgres.lawalqozim.workers.dev';

const handler = (sql, params, method) =>
	fetch(`${BASE}/v1/databases/${DB_ID}/orm-proxy`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API_KEY}`, 'X-ORM-Adapter': 'drizzle' },
		body: JSON.stringify({ sql, params, method }),
	}).then(async r => { const b = await r.json(); if (!r.ok) throw new Error(b.error); return b; });

const users = pgTable('users', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	email: text('email').notNull().unique(),
	age: integer('age'),
	isActive: boolean('is_active').default(true),
	createdAt: timestamp('created_at').defaultNow(),
});

const posts = pgTable('posts', {
	id: serial('id').primaryKey(),
	title: text('title').notNull(),
	content: text('content'),
	authorId: integer('author_id').notNull(),
	createdAt: timestamp('created_at').defaultNow(),
});

const db = drizzle(handler, { schema: { users, posts } });

// Insert user
const [user] = await db.insert(users).values({ name: 'Alice', email: 'alice@test.com', age: 30 }).returning();
console.log('User created:', JSON.stringify(user));

// Insert post
const [post] = await db.insert(posts).values({ title: 'My First Post', content: 'Hello world!', authorId: user.id }).returning();
console.log('Post created:', JSON.stringify(post));

// Query with join
const result = await db.select({
	userName: users.name,
	postTitle: posts.title,
	postContent: posts.content,
}).from(users).innerJoin(posts, sql`${users.id} = ${posts.authorId}`);
console.log('Join result:', JSON.stringify(result));

// Cleanup
await db.execute(sql`DROP TABLE IF EXISTS posts`);
await db.execute(sql`DROP TABLE IF EXISTS users`);
console.log('Cleanup done');
console.log('\n✅ Full migration + ORM workflow passed!');
