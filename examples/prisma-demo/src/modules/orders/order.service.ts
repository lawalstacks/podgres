import { OrderRepo } from './order.repo';
import { CreateOrderInput } from './order.validator';
import { notify } from '../../shared/notify';

export const OrderService = {
  list(userId?: number) {
    return OrderRepo.findAll(userId);
  },

  getById(id: number) {
    return OrderRepo.findById(id);
  },

  async create(input: CreateOrderInput) {
    const orderNumber = `ORD-${Date.now().toString(36).toUpperCase()}`;

    let totalAmount = 0;
    const orderItems = [];
    for (const item of input.items) {
      const product = await OrderRepo.findProductById(item.productId);
      if (!product) throw new Error(`Product ${item.productId} not found`);
      const unitPrice = Number(product.price);
      const total = unitPrice * (item.quantity || 1);
      totalAmount += total;
      orderItems.push({ productId: item.productId, quantity: item.quantity || 1, unitPrice, total });
    }

    const row = await OrderRepo.create({
      orderNumber,
      userId: input.userId,
      totalAmount,
      shippingAddress: input.shippingAddress as Record<string, unknown> | undefined,
      notes: input.notes,
      items: orderItems,
    });

    await notify('global_feed', {
      type: 'order_created',
      id: row.id,
      orderNumber: row.orderNumber,
      userId: row.userId,
      totalAmount: Number(row.totalAmount),
      status: row.status,
    });

    return row;
  },

  async updateStatus(id: number, status: string) {
    const old = await OrderRepo.findById(id);
    if (!old) return null;

    const row = await OrderRepo.updateStatus(id, status);

    await notify(`order_${row.userId}`, {
      type: 'order_status_changed',
      id: row.id,
      orderNumber: row.orderNumber,
      userId: row.userId,
      oldStatus: old.status,
      newStatus: row.status,
    });
    await notify('global_feed', {
      type: 'order_status_changed',
      id: row.id,
      orderNumber: row.orderNumber,
      userId: row.userId,
      oldStatus: old.status,
      newStatus: row.status,
    });

    return row;
  },

  delete(id: number) {
    return OrderRepo.delete(id);
  },
};
