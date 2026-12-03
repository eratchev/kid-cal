import { getLogger } from './logger.js';

const MAX_RETRIES = 3;
const RETRY_BASE_MS = 1000;

export async function withRetry<T>(
  fn: () => Promise<T>,
  label: string,
  maxRetries = MAX_RETRIES,
): Promise<T> {
  const logger = getLogger();
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt < maxRetries) {
        const delay = RETRY_BASE_MS * Math.pow(4, attempt); // 1s, 4s, 16s
        logger.warn({ attempt: attempt + 1, maxRetries, delay, label, error }, 'Retrying after failure');
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  throw lastError;
}
