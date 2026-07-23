export async function wakeDatabase(url: string): Promise<void> {
  const maxRetries = 5;
  const baseDelay = 500;

  // Format: postgres://podgres:token@host/db
  const match = url.match(/postgres:\/\/[^:]+:([^@]+)@([^/]+)\/(.+)/);
  if (!match) return;

  const [, apiKey, host, dbName] = match;
  const protocol = host.includes('localhost') ? 'http' : 'https';
  const wakeUrl = `${protocol}://${host}/v1/databases/${dbName}/query`;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(wakeUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ sql: 'SELECT 1' }),
      });

      if (response.ok) {
        console.log(`\x1b[32m[podgres]\x1b[0m database awake`);
        return;
      }

      // 404 = DB not provisioned yet, don't retry
      if (response.status === 404) {
        console.log(`\x1b[33m[podgres]\x1b[0m database not found (404)`);
        return;
      }

      // 401/403 = auth error, don't retry
      if (response.status === 401 || response.status === 403) {
        console.log(`\x1b[33m[podgres]\x1b[0m wake auth error (${response.status})`);
        return;
      }

      // Other errors — retry
      if (attempt < maxRetries) {
        const delay = baseDelay * Math.pow(2, attempt);
        console.log(`\x1b[33m[podgres]\x1b[0m wake returned ${response.status}, retrying in ${delay}ms (${attempt + 1}/${maxRetries})...`);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }

      console.log(`\x1b[33m[podgres]\x1b[0m wake failed after ${maxRetries} retries (last status: ${response.status})`);
      return;

    } catch (err: any) {
      // Network error — retry
      if (attempt < maxRetries) {
        const delay = baseDelay * Math.pow(2, attempt);
        console.log(`\x1b[33m[podgres]\x1b[0m wake failed: ${err.message}, retrying in ${delay}ms (${attempt + 1}/${maxRetries})...`);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }

      console.log(`\x1b[33m[podgres]\x1b[0m wake failed after ${maxRetries} retries: ${err.message}`);
      return;
    }
  }
}
