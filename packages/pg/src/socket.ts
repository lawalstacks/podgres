// net module alias — used by esbuild plugin to replace Node's `net` module
// pg internally uses `new net.Socket()` for TCP connections.
// This module provides a WebSocket-based Socket that works with Podgres.

import { EventEmitter } from 'events';
import WebSocket from 'ws';

const WS_CONFIG: { url?: string; apiKey?: string } = {};
const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 500;

export function setWSConfig(url: string, apiKey: string): void {
	WS_CONFIG.url = url;
	WS_CONFIG.apiKey = apiKey;
}

export function getWSConfig(): { url: string; apiKey: string } {
	if (!WS_CONFIG.url || !WS_CONFIG.apiKey) {
		throw new Error('Podgres WebSocket config not set. Use Client with a connection string.');
	}
	return { url: WS_CONFIG.url, apiKey: WS_CONFIG.apiKey };
}

export class Socket extends EventEmitter {
	private ws: WebSocket | null = null;
	private wsUrl: string = '';
	private retryCount = 0;

	connecting: boolean = false;
	writable: boolean = false;
	destroyed: boolean = false;
	readable: boolean = true;
	allowHalfOpen: boolean = true;

	connect(port: number, host: string, callback?: () => void): this;
	connect(port: number, host: string, callback?: () => void): this {
		const config = getWSConfig();
		this.wsUrl = config.url;
		this.retryCount = 0;

		this.connecting = true;
		this.writable = false;
		this.destroyed = false;

		this.openWebSocket(config.url, config.apiKey, callback);
		return this;
	}

	private openWebSocket(url: string, apiKey: string, callback?: () => void): void {
		try {
			this.ws = new WebSocket(url, {
				headers: { Authorization: `Bearer ${apiKey}` },
			});
		} catch (err: any) {
			this.destroyed = true;
			this.connecting = false;
			process.nextTick(() => {
				this.emit('error', err);
				callback?.();
			});
			return;
		}

		this.ws.binaryType = 'nodebuffer';

		this.ws.on('open', () => {
			this.connecting = false;
			this.writable = true;
			this.destroyed = false;
			this.retryCount = 0;
			this.emit('connect');
			callback?.();
		});

		this.ws.on('message', (data: Buffer) => {
			this.emit('data', data);
		});

		this.ws.on('error', (err: Error) => {
			// On connection error, retry with backoff (handles cold start wake)
			if (this.connecting && this.retryCount < MAX_RETRIES) {
				this.retryCount++;
				const delay = RETRY_BASE_DELAY_MS * Math.pow(2, this.retryCount - 1);
				console.log(`[Podgres Socket] connection failed, retrying in ${delay}ms (${this.retryCount}/${MAX_RETRIES})...`);
				this.ws?.removeAllListeners();
				this.ws = null;
				setTimeout(() => this.openWebSocket(url, apiKey, callback), delay);
				return;
			}
			this.emit('error', err);
		});

		this.ws.on('close', () => {
			this.connecting = false;
			this.writable = false;
			this.emit('close');
		});
	}

	private reconnect(callback: (err?: Error) => void): void {
		this.connect(0, '127.0.0.1', () => callback());
	}

	write(buffer: Buffer | string, encoding?: string, callback?: (err?: Error) => void): boolean;
	write(buffer: Buffer | string, cb?: (err?: Error) => void): boolean;
	write(buffer: Buffer | string, encoding?: any, callback?: any): boolean {
		const buf = typeof buffer === 'string' ? Buffer.from(buffer, encoding || 'utf-8') : buffer;

		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			this.ws.send(buf, callback);
			return true;
		}

		// Socket dead — reconnect and retry once
		this.reconnect((err) => {
			if (err) return callback?.(err);
			if (this.ws && this.ws.readyState === WebSocket.OPEN) {
				this.ws.send(buf, callback);
			} else {
				callback?.(new Error('Reconnect failed'));
			}
		});
		return false;
	}

	end(data?: Buffer | string, encoding?: string, callback?: () => void): void {
		if (data) {
			this.write(data, encoding as string, callback);
		} else {
			callback?.();
		}
		this.ws?.close();
	}

	destroy(): void {
		this.destroyed = true;
		this.ws?.close();
	}

	setNoDelay(noDelay?: boolean): this {
		return this;
	}

	setKeepAlive(enable?: boolean, initialDelay?: number): this {
		return this;
	}

	ref(): this {
		return this;
	}

	unref(): this {
		return this;
	}

	address(): { port: number; family: string; address: string } {
		return { port: 0, family: 'IPv4', address: '127.0.0.1' };
	}

	toString(): string {
		return `Socket(WebSocket to ${this.wsUrl})`;
	}
}

export function connect(options: any, connectionListener?: () => void): Socket {
	const sock = new Socket();
	if (typeof options === 'object') {
		sock.connect(options.port || 0, options.host || '127.0.0.1', connectionListener);
	} else {
		process.nextTick(() => connectionListener?.());
	}
	return sock;
}

export function createConnection(options: any, connectionListener?: () => void): Socket {
	return connect(options, connectionListener);
}

export function isIP(input: string): number {
	if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(input)) return 4;
	return 0;
}

export default { Socket, connect, createConnection, isIP };
