export interface CreatePostInput {
  title: string;
  content?: string;
  excerpt?: string;
  authorId: number;
  tags?: string[];
  published?: boolean;
}

export function validateCreatePost(body: unknown): CreatePostInput | { error: string } {
  const { title, content, excerpt, authorId, tags, published } = body as any;
  if (!title || !authorId) return { error: 'title and authorId are required' };
  return { title, content, excerpt, authorId, tags, published };
}

export function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}
