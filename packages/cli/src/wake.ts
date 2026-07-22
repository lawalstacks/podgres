import https from 'https';
import http from 'http';

/**
 * Wake a Podgres database via HTTP before connecting via WebSocket.
 * The HTTP request triggers DO wake + pgBackRest restore (~10s cold start).
 * By the time WS connects, the DB is ready.
 */
export async function wakeDatabase(connectionString: string): Promise<void> {
  const url = parsePodgresUrl(connectionString);
  if (!url) return; // Not a Podgres URL, skip wake

  const { host, database, apiKey } = url;
  const wakeUrl = `https://${host}/v1/databases/${database}/query`;

  try {
    await httpRequest(wakeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
    }, JSON.stringify({ sql: 'SELECT 1' }));
  } catch {
    // Ignore errors — DB might already be awake, or network issue
  }
}

function parsePodgresUrl(connectionString: string): { host: string; database: string; apiKey: string } | null {
  try {
    const url = new URL(connectionString);
    const host = url.hostname;
    const database = decodeURIComponent(url.pathname.replace(/^\//, '') || '');
    const apiKey = decodeURIComponent(url.password || '');

    if (!host || !database || !apiKey) return null;

    return { host, database, apiKey };
  } catch {
    return null;
  }
}

function httpRequest(url: string, options: any, body?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.request(url, { ...options, timeout: 30000 }, (res) => {
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    if (body) req.write(body);
    req.end();
  });
}
