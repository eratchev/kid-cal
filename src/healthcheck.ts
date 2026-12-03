import { getConfig } from './config.js';
import { getLogger } from './logger.js';

const PING_TIMEOUT_MS = 10_000;

/**
 * Report the outcome of a poll cycle to healthchecks.io (or any compatible endpoint).
 *
 * A dead man's switch that lives off this machine: if pings stop — daemon dead, host down,
 * network gone — healthchecks.io alerts. That covers what the local watchdog cannot.
 * A cycle with problems pings `<url>/fail` with the problems as the body, so failures that
 * leave the daemon running (e.g. every extraction erroring) still raise an alert.
 *
 * No-op when HEALTHCHECK_PING_URL is unset. Never throws: monitoring must not break the daemon.
 */
export async function pingHealthcheck(problems: string[]): Promise<void> {
  const baseUrl = getConfig().HEALTHCHECK_PING_URL;
  if (!baseUrl) return;

  const url = problems.length > 0 ? `${baseUrl.replace(/\/+$/, '')}/fail` : baseUrl;

  try {
    const response = await fetch(url, {
      method: 'POST',
      body: problems.join('\n'),
      signal: AbortSignal.timeout(PING_TIMEOUT_MS),
    });
    if (!response.ok) {
      getLogger().warn({ status: response.status }, 'Healthcheck ping rejected');
    }
  } catch (error) {
    getLogger().warn({ error }, 'Healthcheck ping failed');
  }
}
