import { prisma } from '../db';

export async function notify(channel: string, payload: Record<string, unknown>): Promise<void> {
  try {
    await prisma.$executeRawUnsafe(`SELECT pg_notify($1, $2)`, channel, JSON.stringify(payload));
  } catch (err: any) {
    console.error(`[realtime] NOTIFY on "${channel}" failed: ${err.message}`);
  }
}

export async function notifyMany(channels: string[], payload: Record<string, unknown>): Promise<void> {
  for (const ch of channels) {
    await notify(ch, payload);
  }
}
