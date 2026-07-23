export interface CreateProductInput {
  name: string;
  description?: string;
  price: number;
  stock?: number;
  sku: string;
  category?: string;
  images?: string[];
  attributes?: Record<string, unknown>;
}

export function validateCreateProduct(body: unknown): CreateProductInput | { error: string } {
  const { name, description, price, stock, sku, category, images, attributes } = body as any;
  if (!name || !price || !sku) return { error: 'name, price, and sku are required' };
  return { name, description, price, stock, sku, category, images, attributes };
}

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}
