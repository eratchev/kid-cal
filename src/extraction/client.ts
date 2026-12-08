import Anthropic from '@anthropic-ai/sdk';
import { getConfig } from '../config.js';

/**
 * Upper bound on a single Claude request. The SDK default is 10 minutes, which lets one hung
 * request stall the whole poll cycle; extraction (the largest output) finishes well inside this.
 */
const REQUEST_TIMEOUT_MS = 120_000;

/**
 * SDK-level retries, which honour the API's retry-after on 429/5xx. Calls already wrapped in
 * withRetry pass `{ maxRetries: 0 }` per request so the two do not multiply.
 */
const MAX_RETRIES = 2;

let _client: Anthropic | null = null;

/** The one Anthropic client shared by extraction, duplicate detection, feedback and the model check. */
export function getAnthropicClient(): Anthropic {
  if (!_client) {
    _client = new Anthropic({
      apiKey: getConfig().ANTHROPIC_API_KEY,
      timeout: REQUEST_TIMEOUT_MS,
      maxRetries: MAX_RETRIES,
    });
  }
  return _client;
}
