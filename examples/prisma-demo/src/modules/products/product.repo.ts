import { prisma } from '../../db';

export const ProductRepo = {
  findAll(category?: string) {
    return prisma.product.findMany({
      where: category ? { category, active: true } : { active: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  },

  findById(id: number) {
    return prisma.product.findUnique({ where: { id } });
  },

  create(data: {
    name: string;
    slug: string;
    description?: string;
    price: number;
    stock?: number;
    sku: string;
    category?: string;
    images?: string[];
    attributes?: Record<string, unknown>;
  }) {
    const { attributes, ...rest } = data;
    return prisma.product.create({
      data: {
        ...rest,
        attributes: (attributes as any) ?? undefined,
      },
    });
  },

  update(id: number, data: Record<string, unknown>) {
    return prisma.product.update({ where: { id }, data });
  },

  delete(id: number) {
    return prisma.product.delete({ where: { id } });
  },
};
