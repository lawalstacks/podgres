export interface RetryOptions {
	retries: number;
	delayMs: number;
}

export async function withRetry<T>(
	fn: () => Promise<T>,
	options: RetryOptions,
	shouldRetry: (err: any) => boolean,
): Promise<T> {
	let lastErr: any;
	for (let attempt = 0; attempt <= options.retries; attempt++) {
		try {
			return await fn();
		} catch (err: any) {
			lastErr = err;
			if (attempt < options.retries && shouldRetry(err)) {
				const delay = options.delayMs * Math.pow(2, attempt);
				await new Promise(r => setTimeout(r, delay));
				continue;
			}
			throw err;
		}
	}
	throw lastErr;
}
