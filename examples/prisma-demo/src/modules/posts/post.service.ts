import { PostRepo } from './post.repo';
import { CreatePostInput, slugify } from './post.validator';
import { notify, notifyMany } from '../../shared/notify';

export const PostService = {
  list() {
    return PostRepo.findAll();
  },

  getBySlug(slug: string) {
    return PostRepo.findBySlug(slug);
  },

  async create(input: CreatePostInput) {
    const slug = slugify(input.title);
    const row = await PostRepo.create({ ...input, slug });

    await notifyMany(['post_created', 'global_feed'], {
      type: 'post_created',
      id: row.id,
      title: row.title,
      authorName: row.author?.name || 'Unknown',
      slug: row.slug,
      createdAt: row.createdAt,
    });

    return row;
  },

  update(id: number, data: Record<string, unknown>) {
    return PostRepo.update(id, data);
  },

  delete(id: number) {
    return PostRepo.delete(id);
  },
};
