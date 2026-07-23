import { Client } from '@podgres/pg';
import { prisma } from '../../db';

// pg Client — npm override creates circular type resolution, so we define
// the subset of the pg Client API we actually use for LISTEN/NOTIFY.
interface PgClient {
  connect(): Promise<void>;
  query(text: string): Promise<any>;
  end(): Promise<void>;
  on(event: 'notification', listener: (msg: { channel: string; payload: string | null }) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  removeListener(event: string, listener: (...args: any[]) => void): void;
}

const subscribers = new Map<string, Set<ReadableStreamDefaultController>>();
const listeners = new Map<string, PgClient>();

export async function ensureListener(channel: string): Promise<void> {
  if (listeners.has(channel)) return;

  const client = new Client({ connectionString: process.env.DATABASE_URL! }) as unknown as PgClient;
  await client.connect();

  client.on('notification', (msg) => {
    const controllers = subscribers.get(msg.channel);
    if (!controllers) return;

    const data = JSON.stringify({
      channel: msg.channel,
      payload: msg.payload ? JSON.parse(msg.payload) : null,
      timestamp: new Date().toISOString(),
    });

    for (const controller of controllers) {
      try {
        controller.enqueue(data);
      } catch {
        // Controller closed — cleanup happens in the SSE stream
      }
    }
  });

  client.on('error', (err) => {
    console.error(`\x1b[31m[realtime]\x1b[0m client error on "${channel}": ${err.message}`);
    listeners.delete(channel);
  });

  await client.query(`LISTEN ${channel}`);
  listeners.set(channel, client);
  console.log(`\x1b[36m[realtime]\x1b[0m listening on "${channel}"`);
}

export function removeListener(channel: string): void {
  const client = listeners.get(channel);
  if (!client) return;

  client.query(`UNLISTEN ${channel}`).catch(() => {});
  client.end().catch(() => {});
  listeners.delete(channel);
  console.log(`\x1b[33m[realtime]\x1b[0m stopped listening on "${channel}"`);
}

export function addSubscriber(channel: string, controller: ReadableStreamDefaultController): void {
  if (!subscribers.has(channel)) {
    subscribers.set(channel, new Set());
  }
  subscribers.get(channel)!.add(controller);
}

export function removeSubscriber(channel: string, controller: ReadableStreamDefaultController): void {
  subscribers.get(channel)?.delete(controller);
  if (subscribers.get(channel)?.size === 0) {
    subscribers.delete(channel);
    removeListener(channel);
  }
}

export function getActiveChannels(): { channels: Record<string, number>; listening: string[] } {
  const channels: Record<string, number> = {};
  for (const [ch, subs] of subscribers) {
    channels[ch] = subs.size;
  }
  return { channels, listening: Array.from(listeners.keys()) };
}

export async function publish(channel: string, payload: unknown): Promise<void> {
  const payloadStr = payload ? JSON.stringify(payload) : '';
  await prisma.$executeRawUnsafe(`SELECT pg_notify($1, $2)`, channel, payloadStr);
}
