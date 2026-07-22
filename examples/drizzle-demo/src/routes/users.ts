import { Hono } from 'hono';
import { db } from '../db/index';
import { users, posts } from '../db/schema';
import { eq } from 'drizzle-orm';

const app = new Hono();

// Get all users
app.get('/', async (c) => {
  const allUsers = await db.select().from(users);
  return c.json({ users: allUsers });
});

// Get user by ID
app.get('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const [user] = await db.select().from(users).where(eq(users.id, id));
  
  if (!user) {
    return c.json({ error: 'User not found' }, 404);
  }
  
  return c.json({ user });
});

// Create user
app.post('/', async (c) => {
  const body = await c.req.json();
  const [user] = await db.insert(users).values(body).returning();
  return c.json({ user }, 201);
});

// Update user
app.put('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const body = await c.req.json();
  
  const [user] = await db.update(users)
    .set({ ...body, updatedAt: new Date() })
    .where(eq(users.id, id))
    .returning();
  
  if (!user) {
    return c.json({ error: 'User not found' }, 404);
  }
  
  return c.json({ user });
});

// Delete user
app.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  
  const [user] = await db.delete(users)
    .where(eq(users.id, id))
    .returning();
  
  if (!user) {
    return c.json({ error: 'User not found' }, 404);
  }
  
  return c.json({ message: 'User deleted' });
});

// Get user's posts
app.get('/:id/posts', async (c) => {
  const authorId = Number(c.req.param('id'));
  const userPosts = await db.select().from(posts).where(eq(posts.authorId, authorId));
  return c.json({ posts: userPosts });
});

export default app;
