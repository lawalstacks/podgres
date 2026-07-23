import { Hono } from 'hono';
import { SearchService } from './search.service';

const search = new Hono();

search.post('/', async (c) => {
  const { query, source, limit = 10 } = await c.req.json();
  if (!query) return c.json({ error: 'query is required' }, 400);

  const results = await SearchService.textSearch(query, source, limit);
  return c.json({
    query,
    results,
    count: results.length,
    note: 'Text search fallback. Production uses pgvector cosine similarity with Workers AI embeddings.',
  });
});

search.post('/similar', async (c) => {
  const { embedding, source, limit = 10 } = await c.req.json();
  if (!embedding?.length) return c.json({ error: 'embedding array is required' }, 400);

  const results = await SearchService.vectorSearch(embedding, source, limit);
  return c.json({ results, count: (results as any[]).length });
});

export default search;
