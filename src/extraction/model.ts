import Anthropic from '@anthropic-ai/sdk';
import { getConfig } from '../config.js';
import { getLogger } from '../logger.js';

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

// Answers that mean the configured model cannot be used until someone changes the config:
// 404 = model retired or misspelled, 401/403 = API key revoked or not allowed.
const DEFINITIVE_STATUSES = new Set([401, 403, 404]);

let _client: Anthropic | null = null;

function getClient(): Anthropic {
  if (!_client) {
    _client = new Anthropic({ apiKey: getConfig().ANTHROPIC_API_KEY });
  }
  return _client;
}

let lastCheckedAt: number | null = null;
let lastProblem: string | null = null;

/** Forget the cached result (used in tests). */
export function resetModelCheck(): void {
  lastCheckedAt = null;
  lastProblem = null;
}

/**
 * Confirm CLAUDE_MODEL still exists, independent of email traffic.
 *
 * Extraction failures only surface when a school email arrives, so a retired model can go
 * unnoticed for days. This asks the models endpoint at most once a day and returns a problem
 * description (or null). A definitive answer is cached, so a broken model is reported on every
 * cycle until the config is fixed and the daemon restarted. Transient failures (network, 5xx,
 * rate limits) are not cached and not reported — the next cycle simply asks again.
 */
export async function checkModelAvailable(now = Date.now()): Promise<string | null> {
  if (lastCheckedAt !== null && now - lastCheckedAt < CHECK_INTERVAL_MS) {
    return lastProblem;
  }

  const model = getConfig().CLAUDE_MODEL;

  try {
    await getClient().models.retrieve(model, undefined, { timeout: 10_000, maxRetries: 1 });
    lastProblem = null;
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status !== 'number' || !DEFINITIVE_STATUSES.has(status)) {
      getLogger().warn({ error, model }, 'Could not check Claude model availability');
      return null;
    }
    lastProblem = `Claude model ${model} unavailable (HTTP ${status}) — update CLAUDE_MODEL`;
    getLogger().error({ error, model }, 'Claude model unavailable');
  }

  lastCheckedAt = now;
  return lastProblem;
}
