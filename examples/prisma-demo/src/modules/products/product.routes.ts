import { Hono } from 'hono';
import { ProductService } from './product.service';
import { validateCreateProduct } from './product.validator';

const products = new Hono();

products.get('/', async (c) => {
  const category = c.req.query('category');
  return c.json(await ProductService.list(category));
});

products.get('/:id', async (c) => {
  const row = await ProductService.getById(parseInt(c.req.param('id')));
  if (!row) return c.json({ error: 'Not found' }, 404);
  return c.json(row);
});

products.post('/', async (c) => {
  const input = validateCreateProduct(await c.req.json());
  if ('error' in input) return c.json({ error: input.error }, 400);
  const row = await ProductService.create(input);
  return c.json(row, 201);
});

products.put('/:id', async (c) => {
  const id = parseInt(c.req.param('id'));
  const row = await ProductService.update(id, await c.req.json());
  return c.json(row);
});

products.delete('/:id', async (c) => {
  await ProductService.delete(parseInt(c.req.param('id')));
  return c.json({ ok: true });
});

export default products;
