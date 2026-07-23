import { prisma } from '../../db';

export const SeedService = {
  async seed() {
    const user = await prisma.user.upsert({
      where: { email: 'alice@example.com' },
      update: {},
      create: {
        name: 'Alice Johnson',
        email: 'alice@example.com',
        password: 'hashed_password_placeholder',
        role: 'ADMIN',
        profile: {
          create: {
            bio: 'Senior developer and Podgres enthusiast',
            website: 'https://alice.dev',
            location: 'San Francisco',
          },
        },
        posts: {
          create: [
            {
              title: 'Getting Started with Prisma',
              content: 'Prisma is a great ORM for TypeScript that provides type-safe database access...',
              slug: 'getting-started-prisma',
              published: true,
              tags: ['prisma', 'typescript', 'database'],
            },
            {
              title: 'Prisma vs Drizzle',
              content: "Let's compare Prisma and Drizzle ORM for Postgres...",
              slug: 'prisma-vs-drizzle',
              published: true,
              tags: ['prisma', 'drizzle', 'orm'],
            },
            {
              title: 'Real-time with LISTEN/NOTIFY',
              content: 'Postgres LISTEN/NOTIFY enables real-time pub/sub without Redis...',
              slug: 'listen-notify-realtime',
              published: true,
              tags: ['postgres', 'realtime', 'pubsub'],
            },
          ],
        },
      },
      include: { posts: true, profile: true },
    });

    const bob = await prisma.user.upsert({
      where: { email: 'bob@example.com' },
      update: {},
      create: {
        name: 'Bob Smith',
        email: 'bob@example.com',
        password: 'hashed_password_placeholder',
        role: 'USER',
        profile: {
          create: {
            bio: 'Full-stack developer',
            location: 'New York',
          },
        },
      },
      include: { profile: true },
    });

    const products = await Promise.all([
      prisma.product.upsert({
        where: { sku: 'POD-001' },
        update: {},
        create: {
          name: 'Podgres Free Tier',
          slug: 'podgres-free',
          description: 'Perfect for side projects and experiments. 50 free hours/month.',
          price: 0,
          stock: 999,
          sku: 'POD-001',
          category: 'database',
        },
      }),
      prisma.product.upsert({
        where: { sku: 'POD-002' },
        update: {},
        create: {
          name: 'Podgres Starter',
          slug: 'podgres-starter',
          description: 'For small production apps. 0.5 vCPU, 4GB RAM.',
          price: 9,
          stock: 999,
          sku: 'POD-002',
          category: 'database',
        },
      }),
      prisma.product.upsert({
        where: { sku: 'POD-003' },
        update: {},
        create: {
          name: 'Podgres Pro',
          slug: 'podgres-pro',
          description: 'For growing apps. 1 vCPU, 6GB RAM, always-on option.',
          price: 25,
          stock: 999,
          sku: 'POD-003',
          category: 'database',
        },
      }),
    ]);

    const existingOrders = await prisma.order.findMany({ take: 1 });
    if (existingOrders.length === 0) {
      await prisma.order.create({
        data: {
          orderNumber: 'ORD-SEED-001',
          userId: bob.id,
          totalAmount: 25,
          status: 'DELIVERED',
          items: {
            create: {
              productId: products[2].id,
              quantity: 1,
              unitPrice: 25,
              total: 25,
            },
          },
          payment: {
            create: {
              method: 'card',
              status: 'COMPLETED',
              amount: 25,
              transactionId: 'txn_seed_001',
            },
          },
        },
      });
    }

    return {
      users: [user.email, bob.email],
      products: products.length,
      message: 'Seed complete',
    };
  },
};
