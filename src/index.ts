import { Hono } from 'hono';
import type { Env } from './types';
import { PodgresDO } from './do/PodgresDO';
import { PodgresSandbox } from './do/PodgresSandbox';
import databaseRoutes from './routes/databases';

const app = new Hono<{ Bindings: Env }>();

app.route('/v1', databaseRoutes);

app.get('/health', (c) => c.json({ ok: true }));

export { PodgresDO, PodgresSandbox };

export default {
	fetch: app.fetch,
};
