import 'dotenv/config';
import { Podgres } from '@podgres/client';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { sql } from 'drizzle-orm';
import * as schema from './schema';

const client = new Podgres({ connectionString: process.env.PODGRES_URL!, endpoint: 'orm-proxy' });

async function podgresQuery(sqlQuery: string, params: any[], method: string) {
  const result = await client.query(sqlQuery, params, { method });
  return { rows: result.rows };
}

export const db = drizzle(podgresQuery, { schema });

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
  // No persistent connection to close — HTTP is stateless
}
