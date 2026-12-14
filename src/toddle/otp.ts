import { getConfig } from '../config.js';
import { isSenderAuthenticated } from '../email/filter.js';
import { parseEmail } from '../email/parser.js';
import type { EmailPoller } from '../email/poller.js';
import { getLogger } from '../logger.js';
import { ToddleError } from './errors.js';

/** A code email may carry an arrival time slightly before our request time on a skewed clock. */
export const CODE_CLOCK_TOLERANCE_MS = 60_000;

/** How often to look for the code email. */
const CHECK_INTERVAL_MS = 10_000;

/** How long a sign-in waits for its code before giving up, within the runner's overall limit. */
export const CODE_WAIT_MS = 2 * 60 * 1000;

/**
 * The sign-in code in an email body: the only standalone run of 4–8 digits. More than one
 * candidate, or none, returns null rather than a guess — a wrong code costs an attempt.
 */
export function extractSignInCode(text: string): string | null {
  const candidates = new Set(text.match(/(?<![\w-])\d{4,8}(?![\w-])/g) ?? []);
  return candidates.size === 1 ? [...candidates][0]! : null;
}

function fromToddle(fromDomain: string, senderDomain: string): boolean {
  return fromDomain === senderDomain || fromDomain.endsWith(`.${senderDomain}`);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}

/**
 * Wait for the sign-in code Toddle emails after a code request at `requestedAt`.
 *
 * Only mail that arrived after the request, comes from the configured Toddle domain and passes
 * the same DKIM/SPF check as school mail is trusted; the newest such code wins. `poller` should
 * be the Toddle step's own instance, so it never shares a session with the email step. The code
 * itself is never logged.
 */
export async function waitForSignInCode(
  poller: EmailPoller,
  requestedAt: Date,
  signal: AbortSignal,
  intervalMs: number = CHECK_INTERVAL_MS,
): Promise<string> {
  const logger = getLogger();
  const senderDomain = getConfig().TODDLE_SENDER_DOMAIN!;
  const since = new Date(requestedAt.getTime() - CODE_CLOCK_TOLERANCE_MS);

  while (!signal.aborted) {
    try {
      await poller.connect();
      try {
        const emails = await poller.fetchFromSince(senderDomain, since);
        for (const raw of [...emails].reverse()) {
          const email = await parseEmail(raw);
          if (!fromToddle(email.fromDomain, senderDomain) || !isSenderAuthenticated(email)) {
            logger.warn({ fromDomain: email.fromDomain }, 'Ignoring unauthenticated or off-domain Toddle code email');
            continue;
          }
          const code = extractSignInCode(email.cleanText);
          if (code) return code;
        }
      } finally {
        try { await poller.disconnect(); } catch { /* a failed logout must not lose the code */ }
      }
    } catch (error) {
      logger.warn({ errorName: error instanceof Error ? error.name : typeof error }, 'Checking for the Toddle code failed; will retry');
    }
    await sleep(intervalMs, signal);
  }
  throw new ToddleError('code_timeout');
}
