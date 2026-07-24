export interface DbClient {
  query: (sql: string, params?: any[]) => Promise<any>;
  release: () => void;
}

export async function connectDb(url: string): Promise<{ pool: any; client: DbClient }> {
  const { Pool } = await import('@podgres/pg');
  const pool = new Pool({ connectionString: url });
  const pgPool = pool as any;
  const client = await pgPool.connect();
  let ended = false;

  return {
    pool,
    client: {
      query: (sql: string, params?: any[]) => client.query(sql, params),
      release: () => {
        client.release();
        if (!ended) {
          ended = true;
          pgPool.end();
        }
      },
    },
  };
}

export async function withDb<T>(url: string, fn: (client: DbClient) => Promise<T>): Promise<T> {
  const { client } = await connectDb(url);
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}
