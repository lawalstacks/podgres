export async function withRetry(fn, options, shouldRetry) {
    let lastErr;
    for (let attempt = 0; attempt <= options.retries; attempt++) {
        try {
            return await fn();
        }
        catch (err) {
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
