import { Hono } from 'hono';
import { prisma } from '../db.js';

const seed = new Hono();

seed.get('/', async (c) => {
  const user = await prisma.user.upsert({
    where: { email: 'alice@example.com' },
    update: {},
    create: {
      name: 'Alice Johnson',
      email: 'alice@example.com',
      role: 'admin',
      bio: 'Senior developer',
      phone: '+1-555-0100',
      verified: true,
      posts: {
        create: [
          { title: 'Getting Started with Prisma', content: 'Prisma is a great ORM...', slug: 'getting-started-prisma', published: 1 },
          { title: 'Prisma vs Drizzle', content: "Let's compare...", slug: 'prisma-vs-drizzle', published: 1 },
        ],
      },
    },
    include: { posts: true },
  });
  return c.json(user);
});

export default seed;
