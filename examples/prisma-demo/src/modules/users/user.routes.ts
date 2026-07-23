import { Hono } from 'hono';
import { UserService } from './user.service';
import { validateCreateUser } from './user.validator';

const users = new Hono();

users.get('/', async (c) => {
  return c.json(await UserService.list());
});

users.get('/:id', async (c) => {
  const id = parseInt(c.req.param('id'));
  const row = await UserService.getById(id);
  if (!row) return c.json({ error: 'Not found' }, 404);
  return c.json(row);
});

users.post('/', async (c) => {
  const input = validateCreateUser(await c.req.json());
  if ('error' in input) return c.json({ error: input.error }, 400);
  const row = await UserService.create(input);
  return c.json(row, 201);
});

users.put('/:id', async (c) => {
  const id = parseInt(c.req.param('id'));
  const row = await UserService.update(id, await c.req.json());
  return c.json(row);
});

users.delete('/:id', async (c) => {
  const id = parseInt(c.req.param('id'));
  await UserService.delete(id);
  return c.json({ ok: true });
});

export default users;
