import { Hono } from 'hono';
import { SeedService } from './seed.service';

const seed = new Hono();

seed.get('/', async (c) => {
  const result = await SeedService.seed();
  return c.json(result);
});

export default seed;
