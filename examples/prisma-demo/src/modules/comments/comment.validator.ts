export interface CreateCommentInput {
  body: string;
  authorId: number;
  parentId?: number;
}

export function validateCreateComment(body: unknown): CreateCommentInput | { error: string } {
  const { body: commentBody, authorId, parentId } = body as any;
  if (!commentBody || !authorId) return { error: 'body and authorId are required' };
  return { body: commentBody, authorId, parentId };
}
