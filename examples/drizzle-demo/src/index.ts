/// <reference types="node" />
import { Hono } from 'hono';
import { logger } from 'hono/logger';
import { cors } from 'hono/cors';
import { serve } from '@hono/node-server';
import { db, checkConnection } from './db/index';
import { users, posts } from './db/schema';
import { eq } from 'drizzle-orm';

const app = new Hono();

app.use('*', logger());
app.use('*', cors());

app.get('/', (c) => c.json({ status: 'ok' }));

app.get('/users', async (c) => {
  const allUsers = await db.select().from(users);
  return c.json({ users: allUsers });
});

app.get('/users/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const [user] = await db.select().from(users).where(eq(users.id, id));
  if (!user) return c.json({ error: 'Not found' }, 404);
  return c.json({ user });
});

app.post('/users', async (c) => {
  const body = await c.req.json();
  const [user] = await db.insert(users).values(body).returning();
  return c.json({ user }, 201);
});

app.put('/users/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const body = await c.req.json();
  const [user] = await db.update(users)
    .set({ ...body, updatedAt: new Date() })
    .where(eq(users.id, id))
    .returning();
  if (!user) return c.json({ error: 'Not found' }, 404);
  return c.json({ user });
});

app.delete('/users/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const [user] = await db.delete(users).where(eq(users.id, id)).returning();
  if (!user) return c.json({ error: 'Not found' }, 404);
  return c.json({ message: 'Deleted' });
});

app.get('/posts', async (c) => {
  const allPosts = await db.select().from(posts);
  return c.json({ posts: allPosts });
});

app.get('/posts/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const [post] = await db.select().from(posts).where(eq(posts.id, id));
  if (!post) return c.json({ error: 'Not found' }, 404);
  return c.json({ post });
});

app.post('/posts', async (c) => {
  const body = await c.req.json();
  const [post] = await db.insert(posts).values(body).returning();
  return c.json({ post }, 201);
});

app.put('/posts/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const body = await c.req.json();
  const [post] = await db.update(posts)
    .set({ ...body, updatedAt: new Date() })
    .where(eq(posts.id, id))
    .returning();
  if (!post) return c.json({ error: 'Not found' }, 404);
  return c.json({ post });
});

app.delete('/posts/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const [post] = await db.delete(posts).where(eq(posts.id, id)).returning();
  if (!post) return c.json({ error: 'Not found' }, 404);
  return c.json({ message: 'Deleted' });
});

const port = Number(process.env.PORT) || 3000;

async function start() {
  const ok = await checkConnection();
  if (!ok) {
    console.error('Database unreachable. Set PODGRES_URL and try again.');
    process.exit(1);
  }
  console.log('Database connected');

  serve({ fetch: app.fetch, port }, () => {
    console.log(`Server running on http://localhost:${port}`);
  });
}

start();
