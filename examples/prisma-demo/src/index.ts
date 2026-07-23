import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { config } from 'dotenv';
import { checkDatabase } from './db.js';
import { logger } from './middleware/logger.js';
import { cors } from './middleware/cors.js';
import users from './modules/users/user.routes.js';
import posts from './modules/posts/post.routes.js';
import comments from './modules/comments/comment.routes.js';
import orders from './modules/orders/order.routes.js';
import products from './modules/products/product.routes.js';
import realtime from './modules/realtime/realtime.routes.js';
import search from './modules/search/search.routes.js';
import seed from './modules/seed/seed.routes.js';

config();

const app = new Hono();

app.use('*', cors);
app.use('*', logger);

app.get('/', (c) => c.json({
  service: 'prisma-demo',
  transport: 'pool (ws)',
  features: ['crud', 'listen-notify', 'sse', 'pgvector'],
}));

app.route('/seed', seed);
app.route('/users', users);
app.route('/posts', posts);
app.route('/orders', orders);
app.route('/products', products);
app.route('/comments', comments);
app.route('/realtime', realtime);
app.route('/search', search);

async function main() {
  console.log('\x1b[36m[Prisma Demo]\x1b[0m checking database connection...');
  const db = await checkDatabase();

  if (!db.ok) {
    console.error(`\x1b[31m[Prisma Demo]\x1b[0m database unreachable: ${db.error}`);
    console.error('\x1b[33m[Prisma Demo]\x1b[0m starting anyway (will wake on first request)');
  } else {
    console.log(`\x1b[32m[Prisma Demo]\x1b[0m database connected in ${db.latencyMs}ms`);
  }

  serve({ fetch: app.fetch, port: 3002 }, (info) => {
    console.log(`\x1b[32m[Prisma Demo]\x1b[0m listening on http://localhost:${info.port}`);
  });
}

main();
