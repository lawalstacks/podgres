import { pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { eq } from 'drizzle-orm';

const users = pgTable('users', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  createdAt: timestamp('created_at').defaultNow(),
});

const calls = [];
const handler = (sql, params, method) => {
  calls.push({ method, sql, params });
  return Promise.resolve({ rows: [], fields: [] });
};

const db = drizzle(handler, { schema: { users } });

await db.insert(users).values({ name: 'Alice', email: 'a@b.com' }).returning();
await db.select().from(users).where(eq(users.name, 'Alice'));
await db.select({ count: db.$count(users) }).from(users);

for (const c of calls) {
  console.log('method:', c.method);
  console.log('sql:', c.sql);
  console.log('params:', JSON.stringify(c.params));
  console.log('---');
}
