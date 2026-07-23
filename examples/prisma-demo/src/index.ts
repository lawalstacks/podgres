import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { config } from 'dotenv';
import { prisma, checkDatabase } from './db.js';
import { logger } from './middleware/logger.js';
import users from './routes/users.js';
import posts from './routes/posts.js';
import seed from './routes/seed.js';

config();

const app = new Hono();

app.use('*', logger);

app.get('/', (c) => c.json({ service: 'prisma-demo', transport: 'pool (ws)' }));

app.route('/seed', seed);
app.route('/users', users);
app.route('/posts', posts);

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
