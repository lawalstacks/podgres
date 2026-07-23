import { CommentRepo } from './comment.repo';
import { CreateCommentInput } from './comment.validator';
import { notifyMany } from '../../shared/notify';

export const CommentService = {
  listByPost(postId: number) {
    return CommentRepo.findByPostId(postId);
  },

  async create(postId: number, input: CreateCommentInput) {
    const post = await CommentRepo.findPostById(postId);
    if (!post) return null;

    const row = await CommentRepo.create({ ...input, postId });

    await notifyMany([`post_${postId}`, 'global_feed'], {
      type: 'comment_created',
      commentId: row.id,
      postId,
      postSlug: post.slug,
      authorName: row.author?.name || 'Unknown',
      body: row.body.substring(0, 200),
      createdAt: row.createdAt,
    });

    return row;
  },
};
