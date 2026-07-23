import { prisma } from '../../db';

export const CommentRepo = {
  findByPostId(postId: number) {
    return prisma.comment.findMany({
      where: { postId },
      include: { author: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  },

  create(data: { body: string; postId: number; authorId: number; parentId?: number }) {
    return prisma.comment.create({
      data,
      include: { author: true },
    });
  },

  findPostById(postId: number) {
    return prisma.post.findUnique({ where: { id: postId } });
  },
};
