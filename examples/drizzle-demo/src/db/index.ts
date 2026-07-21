import 'dotenv/config';
import { Pool } from '@podgres/pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import * as schema from './schema';

const pool = new Pool({
  connectionString: process.env.PODGRES_URL,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

export const db = drizzle(pool, { schema });

export async function checkConnection(): Promise<boolean> {
  try {
    await db.execute(sql`SELECT 1`);
    return true;
  } catch (err: any) {
    console.error('Connection error:', err.message);
    return false;
  }
}

export async function closePool() {
  await pool.end();
}
