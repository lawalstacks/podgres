import { Hono } from 'hono';
import { OrderService } from './order.service';
import { validateCreateOrder, validateOrderStatus } from './order.validator';

const orders = new Hono();

orders.get('/', async (c) => {
  const userId = c.req.query('userId') ? parseInt(c.req.query('userId')!) : undefined;
  return c.json(await OrderService.list(userId));
});

orders.get('/:id', async (c) => {
  const row = await OrderService.getById(parseInt(c.req.param('id')));
  if (!row) return c.json({ error: 'Not found' }, 404);
  return c.json(row);
});

orders.post('/', async (c) => {
  const input = validateCreateOrder(await c.req.json());
  if ('error' in input) return c.json({ error: input.error }, 400);
  try {
    const row = await OrderService.create(input);
    return c.json(row, 201);
  } catch (err: any) {
    return c.json({ error: err.message }, 400);
  }
});

orders.patch('/:id/status', async (c) => {
  const body = await c.req.json();
  const status = validateOrderStatus(body.status);
  if (typeof status === 'object' && 'error' in status) return c.json({ error: status.error }, 400);

  const row = await OrderService.updateStatus(parseInt(c.req.param('id')), status);
  if (!row) return c.json({ error: 'Not found' }, 404);
  return c.json(row);
});

orders.delete('/:id', async (c) => {
  await OrderService.delete(parseInt(c.req.param('id')));
  return c.json({ ok: true });
});

export default orders;
