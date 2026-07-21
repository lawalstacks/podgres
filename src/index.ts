import { Hono } from 'hono';
import type { Env } from './types';
import type { MessageBatch } from '@cloudflare/workers-types';
import { PodgresDO } from './do/PodgresDO';
import {
	PodgresSandboxBase,
	PodgresSandboxFree,
	PodgresSandboxStarter,
	PodgresSandboxPro,
	PodgresSandboxBusiness,
	PodgresSandboxEnterprise,
} from './do/PodgresSandbox';
import { getSandboxStub } from './helpers';
import databaseRoutes from './routes/databases';
import adminRoutes from './routes/admin';
import ormProxyRoutes from './routes/orm-proxy';

const app = new Hono<{ Bindings: Env }>();

app.route('/v1', databaseRoutes);
app.route('/v1', adminRoutes);
app.route('/v1', ormProxyRoutes);

app.get('/health', (c) => c.json({ ok: true }));

export {
	PodgresDO,
	PodgresSandboxBase as PodgresSandbox,
	PodgresSandboxBase,
	PodgresSandboxFree,
	PodgresSandboxStarter,
	PodgresSandboxPro,
	PodgresSandboxBusiness,
	PodgresSandboxEnterprise,
};

export default {
	fetch: app.fetch,
	async queue(batch: MessageBatch, env: Env) {
		for (const msg of batch.messages) {
			const { clientId, db }: { clientId: string; db: string } = msg.body as any;
			try {
				const { stub } = await getSandboxStub(env, clientId);
				await stub.fetch('http://do/refresh-pg-stat', {
					method: 'POST',
					body: JSON.stringify({ db }),
				});
				msg.ack();
			} catch (err: any) {
				console.error(`[queue] refresh-pg-stat failed for ${clientId}: ${err.message}`);
				msg.retry({ delaySeconds: 10 });
			}
		}
	},
};
