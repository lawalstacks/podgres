import { Hono } from 'hono';
import { prisma } from '../db.js';

const users = new Hono();

users.get('/', async (c) => {
  const rows = await prisma.user.findMany({ include: { posts: true } });
  return c.json(rows);
});

users.post('/', async (c) => {
  const body = await c.req.json();
  const row = await prisma.user.create({ data: body });
  return c.json(row, 201);
});

users.put('/:id', async (c) => {
  const id = parseInt(c.req.param('id'));
  const body = await c.req.json();
  const row = await prisma.user.update({ where: { id }, data: body });
  return c.json(row);
});

users.delete('/:id', async (c) => {
  const id = parseInt(c.req.param('id'));
  await prisma.user.delete({ where: { id } });
  return c.json({ ok: true });
});

export default users;
