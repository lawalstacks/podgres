# Podgres + Drizzle Demo

A minimal REST API using Podgres + Drizzle ORM + Hono.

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

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/` | Health check |
| GET | `/users` | List all users |
| GET | `/users/:id` | Get user by ID |
| POST | `/users` | Create user |
| PUT | `/users/:id` | Update user |
| DELETE | `/users/:id` | Delete user |
| GET | `/posts` | List all posts |
| POST | `/posts` | Create post |

## Project Structure

```
src/
├── db/
│   ├── index.ts      # Database connection
│   └── schema.ts     # Drizzle schema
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
