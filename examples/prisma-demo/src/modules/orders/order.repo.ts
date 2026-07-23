import { prisma } from '../../db';

export const OrderRepo = {
  findAll(userId?: number) {
    return prisma.order.findMany({
      where: userId ? { userId } : {},
      include: { user: true, items: { include: { product: true } }, payment: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  },

  findById(id: number) {
    return prisma.order.findUnique({
      where: { id },
      include: { user: true, items: { include: { product: true } }, payment: true },
    });
  },

  create(data: {
    orderNumber: string;
    userId: number;
    totalAmount: number;
    shippingAddress?: Record<string, unknown>;
    notes?: string;
    items: { productId: number; quantity: number; unitPrice: number; total: number }[];
    payment?: { method: string; status: 'PENDING' | 'COMPLETED' | 'FAILED' | 'REFUNDED'; amount: number; transactionId: string };
  }) {
    return prisma.order.create({
      data: {
        orderNumber: data.orderNumber,
        userId: data.userId,
        totalAmount: data.totalAmount,
        shippingAddress: (data.shippingAddress as any) ?? undefined,
        notes: data.notes,
        items: { create: data.items },
        payment: data.payment ? { create: data.payment } : undefined,
      },
      include: { user: true, items: { include: { product: true } } },
    });
  },

  updateStatus(id: number, status: string) {
    return prisma.order.update({
      where: { id },
      data: { status: status as any },
      include: { user: true, items: { include: { product: true } } },
    });
  },

  delete(id: number) {
    return prisma.order.delete({ where: { id } });
  },

  findProductById(id: number) {
    return prisma.product.findUnique({ where: { id } });
  },
};
