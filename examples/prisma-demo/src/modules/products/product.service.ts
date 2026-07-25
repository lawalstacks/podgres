import { ProductRepo } from './product.repo';
import { CreateProductInput, slugify } from './product.validator';

export const ProductService = {
  list(category?: string) {
    return ProductRepo.findAll(category);
  },

  getById(id: number) {
    return ProductRepo.findById(id);
  },

  create(input: CreateProductInput) {
    const slug = slugify(input.name);
    return ProductRepo.create({
      ...input,
      slug,
      stock: input.stock || 0,
      images: input.images || [],
    });
  },

  update(id: number, data: Record<string, unknown>) {
    return ProductRepo.update(id, data);
  },

  delete(id: number) {
    return ProductRepo.delete(id);
  },
};
