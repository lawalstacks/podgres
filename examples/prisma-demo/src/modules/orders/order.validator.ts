const VALID_STATUSES = ['PENDING', 'CONFIRMED', 'SHIPPED', 'DELIVERED', 'CANCELLED', 'REFUNDED'];

export interface CreateOrderInput {
  userId: number;
  items: { productId: number; quantity?: number }[];
  shippingAddress?: unknown;
  notes?: string;
}

export function validateCreateOrder(body: unknown): CreateOrderInput | { error: string } {
  const { userId, items, shippingAddress, notes } = body as any;
  if (!userId || !items?.length) return { error: 'userId and items are required' };
  return { userId, items, shippingAddress, notes };
}

export function validateOrderStatus(status: unknown): string | { error: string } {
  if (typeof status !== 'string' || !VALID_STATUSES.includes(status)) {
    return { error: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}` };
  }
  return status;
}
