import { prisma } from '../../db';

export const PostRepo = {
  findAll() {
    return prisma.post.findMany({
      include: { author: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  },

  findBySlug(slug: string) {
    return prisma.post.findUnique({ where: { slug }, include: { author: true } });
  },

  findById(id: number) {
    return prisma.post.findUnique({ where: { id }, include: { author: true } });
  },

  create(data: { title: string; slug: string; content?: string; excerpt?: string; authorId: number; tags?: string[]; published?: boolean }) {
    return prisma.post.create({
      data: {
        ...data,
        tags: data.tags || [],
        published: data.published ?? false,
        publishedAt: data.published ? new Date() : null,
      },
      include: { author: true },
    });
  },

  update(id: number, data: Record<string, unknown>) {
    return prisma.post.update({ where: { id }, data, include: { author: true } });
  },

  delete(id: number) {
    return prisma.post.delete({ where: { id } });
  },
};
