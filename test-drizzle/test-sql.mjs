import { pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';

const users = pgTable('users', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  createdAt: timestamp('created_at').defaultNow(),
});

// Check what drizzle generates
const { sql, params } = users.$injectInsert({
  name: 'Alice',
  email: 'alice@test.com',
});
console.log('INSERT SQL:', sql);
console.log('INSERT params:', params);

// For returning
console.log('\n---');
const query = users.insert();
console.log('query shape:', JSON.stringify(query));

// Actually, drizzle ORM generates the SQL internally during execution.
// Let me just try calling the handler directly with the generated SQL format
const handler = async (sql, params, method) => {
  console.log('Handler called:', { method, sql, params });
  return { rows: [{id: 1, name: 'Alice', email: 'alice@test.com'}], fields: ['id','name','email'] };
};

const { drizzle } = await import('drizzle-orm/pg-proxy');
const { eq, sql: drizzleSql } = await import('drizzle-orm');

const db = drizzle(handler, { schema: { users } });

// Insert with returning - this should call the handler
const result = await db.insert(users).values({ name: 'Test', email: 'test@test.com' }).returning();
console.log('Final INSERT result:', JSON.stringify(result));
