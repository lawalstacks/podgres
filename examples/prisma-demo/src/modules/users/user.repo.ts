import { prisma } from '../../db';

export const UserRepo = {
  findAll() {
    return prisma.user.findMany({
      include: { profile: true, posts: true },
      orderBy: { createdAt: 'desc' },
    });
  },

  findById(id: number) {
    return prisma.user.findUnique({
      where: { id },
      include: { profile: true, posts: true, orders: true },
    });
  },

  findByEmail(email: string) {
    return prisma.user.findUnique({ where: { email } });
  },

  create(data: { email: string; name?: string; password: string; role?: string; bio?: string; website?: string; location?: string }) {
    return prisma.user.create({
      data: {
        email: data.email,
        name: data.name,
        password: data.password,
        role: (data.role as any) || 'USER',
        profile: data.bio || data.website || data.location ? {
          create: { bio: data.bio, website: data.website, location: data.location },
        } : undefined,
      },
      include: { profile: true },
    });
  },

  update(id: number, data: Record<string, unknown>) {
    return prisma.user.update({ where: { id }, data, include: { profile: true } });
  },

  delete(id: number) {
    return prisma.user.delete({ where: { id } });
  },
};
