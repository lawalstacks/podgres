import { pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { eq, sql } from 'drizzle-orm';

const DB_ID = 'test-drizzle-1';
const API_KEY = 'pod_v1_bQ2HS2UoTKhlRg9rraVvdEqPXQ2e3iV044YWDuyhOWk';
const BASE = 'https://podgres.lawalqozim.workers.dev';

const handler = (sql, params, method) =>
	fetch(`${BASE}/v1/databases/${DB_ID}/orm-proxy`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Authorization': `Bearer ${API_KEY}`,
			'X-ORM-Adapter': 'drizzle',
		},
		body: JSON.stringify({ sql, params, method }),
	}).then(async (r) => {
		const b = await r.json();
		if (!r.ok) throw new Error(b.error);
		return b;
	});

const users = pgTable('users_orm_test', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	email: text('email').notNull().unique(),
	createdAt: timestamp('created_at').defaultNow(),
});

const db = drizzle(handler, { schema: { users } });

async function main() {
	await db.execute(sql`
		CREATE TABLE IF NOT EXISTS users_orm_test (
			id SERIAL PRIMARY KEY,
			name TEXT NOT NULL,
			email TEXT NOT NULL UNIQUE,
			created_at TIMESTAMPTZ DEFAULT NOW()
		)
	`);
	console.log('1. Table created');

	const [inserted] = await db.insert(users).values({
		name: 'Alice',
		email: 'alice@test.com',
	}).returning();
	console.log('2. INSERT:', JSON.stringify(inserted));

	const batch = await db.insert(users).values([
		{ name: 'Bob', email: 'bob@test.com' },
		{ name: 'Charlie', email: 'charlie@test.com' },
	]).returning();
	console.log('3. Batch INSERT:', JSON.stringify(batch));

	const found = await db.select().from(users).where(eq(users.name, 'Alice'));
	console.log('4. SELECT WHERE:', JSON.stringify(found));

	const all = await db.select().from(users).orderBy(users.id);
	console.log('5. SELECT all:', JSON.stringify(all));

	const [updated] = await db.update(users)
		.set({ name: 'Alice Updated' })
		.where(eq(users.email, 'alice@test.com'))
		.returning();
	console.log('6. UPDATE:', JSON.stringify(updated));

	const [deleted] = await db.delete(users)
		.where(eq(users.email, 'bob@test.com'))
		.returning();
	console.log('7. DELETE:', JSON.stringify(deleted));

	const [countResult] = await db.select({ count: sql`count(*)` }).from(users);
	console.log('8. COUNT:', countResult);

	await db.execute(sql`DROP TABLE IF EXISTS users_orm_test`);
	console.log('9. Cleanup done');

	console.log('\n✅ All Drizzle ORM command tests passed!');
}

main().catch(console.error);
