# Podgres + Drizzle Demo

A minimal REST API using Podgres + Drizzle ORM + Hono.

**Status**: Fully functional — all CRUD operations working  
**Date**: 2026-07-22

## Setup

```bash
npm install
```

## Development

```bash
# Push schema to database
PODGRES_URL="postgres://..." npm run db:push

# Start dev server
PODGRES_URL="postgres://..." npm run dev
```

## API

| Method | Endpoint | Description | Status |
|--------|----------|-------------|--------|
| GET | `/` | Health check | ✅ Working |
| GET | `/users` | List all users | ✅ Working |
| GET | `/users/:id` | Get user by ID | ✅ Working |
| POST | `/users` | Create user | ✅ Working |
| PUT | `/users/:id` | Update user | ✅ Working |
| DELETE | `/users/:id` | Delete user | ✅ Working |
| GET | `/posts` | List all posts | ✅ Working |
| POST | `/posts` | Create post | ✅ Working |
| PUT | `/posts/:id` | Update post | ✅ Working |
| DELETE | `/posts/:id` | Delete post | ✅ Working |

## Project Structure

```
src/
├── db/
│   ├── index.ts      # Database connection (@podgres/client + drizzle-orm/pg-proxy)
│   └── schema.ts     # Drizzle schema (users, posts tables)
├── index.ts          # Hono app + routes
```

## Database Commands

```bash
# Push schema changes directly
npm run db:push

# Generate migration files
npm run db:generate

# Run pending migrations
npm run db:migrate

# Open Drizzle Studio
npm run db:studio
```

## Schema

```sql
users:
  id: serial PRIMARY KEY
  name: text NOT NULL
  email: text NOT NULL UNIQUE
  bio: text
  avatar_url: text
  phone: text
  verified: boolean DEFAULT false
  created_at: timestamp DEFAULT now()

posts:
  id: serial PRIMARY KEY
  title: text NOT NULL
  content: text
  published: boolean DEFAULT false
  author_id: integer REFERENCES users(id)
  slug: text UNIQUE
  created_at: timestamp DEFAULT now()
```

## Connection

```typescript
// src/db/index.ts
import { Podgres } from '@podgres/client';
import { drizzle } from 'drizzle-orm/pg-proxy';

const podgres = new Podgres({
  endpoint: 'https://podgres.lawalqozim.workers.dev',
  apiKey: 'pod_v1_...',
});

export const db = drizzle(
  async (sql, params) => {
    const result = await podgres.query(sql, params);
    return { rows: result.rows, fields: result.fields };
  },
  { schema }
);
```
