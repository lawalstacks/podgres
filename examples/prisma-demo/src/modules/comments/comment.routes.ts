import { Hono } from 'hono';
import { CommentService } from './comment.service';
import { validateCreateComment } from './comment.validator';

const comments = new Hono();

comments.get('/posts/:postId/comments', async (c) => {
  const postId = parseInt(c.req.param('postId'));
  return c.json(await CommentService.listByPost(postId));
});

comments.post('/posts/:postId/comments', async (c) => {
  const postId = parseInt(c.req.param('postId'));
  const input = validateCreateComment(await c.req.json());
  if ('error' in input) return c.json({ error: input.error }, 400);

  const row = await CommentService.create(postId, input);
  if (!row) return c.json({ error: 'Post not found' }, 404);
  return c.json(row, 201);
});

export default comments;
