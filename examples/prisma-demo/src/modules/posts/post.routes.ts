import { Hono } from 'hono';
import { PostService } from './post.service';
import { validateCreatePost } from './post.validator';

const posts = new Hono();

posts.get('/', async (c) => {
  return c.json(await PostService.list());
});

posts.get('/:slug', async (c) => {
  const row = await PostService.getBySlug(c.req.param('slug'));
  if (!row) return c.json({ error: 'Not found' }, 404);
  return c.json(row);
});

posts.post('/', async (c) => {
  const input = validateCreatePost(await c.req.json());
  if ('error' in input) return c.json({ error: input.error }, 400);
  const row = await PostService.create(input);
  return c.json(row, 201);
});

posts.put('/:id', async (c) => {
  const id = parseInt(c.req.param('id'));
  const row = await PostService.update(id, await c.req.json());
  return c.json(row);
});

posts.delete('/:id', async (c) => {
  await PostService.delete(parseInt(c.req.param('id')));
  return c.json({ ok: true });
});

export default posts;
