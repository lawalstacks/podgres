import { Hono } from 'hono';
import { prisma } from '../db.js';

const posts = new Hono();

posts.get('/', async (c) => {
  const rows = await prisma.post.findMany({ include: { author: true } });
  return c.json(rows);
});

posts.get('/:slug', async (c) => {
  const slug = c.req.param('slug');
  const row = await prisma.post.findUnique({ where: { slug }, include: { author: true } });
  if (!row) return c.json({ error: 'Not found' }, 404);
  return c.json(row);
});

export default posts;
