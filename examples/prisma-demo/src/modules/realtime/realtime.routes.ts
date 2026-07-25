import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { ensureListener, addSubscriber, removeSubscriber, getActiveChannels, publish } from './realtime.service';

const CHANNEL_REGEX = /^[a-zA-Z0-9_]+$/;

const realtime = new Hono();

realtime.get('/stream', async (c) => {
  const channel = c.req.query('channel');
  if (!channel) return c.json({ error: 'channel query param required' }, 400);
  if (!CHANNEL_REGEX.test(channel)) {
    return c.json({ error: 'channel name must be alphanumeric + underscores' }, 400);
  }

  await ensureListener(channel);

  return streamSSE(c, async (stream) => {
    let controller: ReadableStreamDefaultController | null = null;

    const readable = new ReadableStream({
      start(ctrl) {
        controller = ctrl;
        addSubscriber(channel, ctrl);

        ctrl.enqueue(JSON.stringify({
          channel,
          payload: { type: 'connected', message: `Subscribed to "${channel}"` },
          timestamp: new Date().toISOString(),
        }));
      },
      cancel() {
        if (controller) removeSubscriber(channel, controller);
      },
    });

    const reader = readable.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        await stream.writeSSE({
          data: value,
          event: 'notification',
          id: String(Date.now()),
        });
      }
    } catch {
      // Client disconnected
    } finally {
      reader.cancel().catch(() => {});
      if (controller) removeSubscriber(channel, controller);
    }
  });
});

realtime.post('/publish', async (c) => {
  const { channel, payload } = await c.req.json();
  if (!channel) return c.json({ error: 'channel is required' }, 400);
  if (!CHANNEL_REGEX.test(channel)) {
    return c.json({ error: 'channel name must be alphanumeric + underscores' }, 400);
  }

  await publish(channel, payload);
  return c.json({ ok: true, channel, payload });
});

realtime.get('/channels', (c) => {
  return c.json(getActiveChannels());
});

export default realtime;
