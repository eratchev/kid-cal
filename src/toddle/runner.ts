import { getConfig } from '../config.js';
import { getLogger } from '../logger.js';
import { sendNotification } from '../reminders/telegram.js';
import type { StateManager } from '../state/manager.js';
import type { ToddleAssignment } from '../types.js';
import { buildDigest } from './digest.js';
import { ToddleError } from './errors.js';
import type { ToddleErrorCode } from './errors.js';
import { isDigestDue } from './schedule.js';

/** Reads the child's assignments; must stop work when `signal` aborts. */
export interface ToddleReader {
  readAssignments(signal: AbortSignal): Promise<ToddleAssignment[]>;
}

/**
 * Upper bound on one digest run. It covers a sign-in that waits up to two minutes for the
 * code email, plus the read, and keeps a stuck Toddle from holding up the next poll cycle.
 */
export const TODDLE_STEP_TIMEOUT_MS = 4 * 60 * 1000;

type FailureReason = ToddleErrorCode | 'empty_read' | 'send_failed' | 'unknown';

const FAILURE_TEXT: Record<FailureReason, string> = {
  auth: 'Toddle sign-in failed',
  code_timeout: 'the Toddle sign-in code email did not arrive',
  unexpected_response: 'Toddle returned something unexpected (its web app may have changed)',
  network: 'Toddle could not be reached',
  timeout: 'Toddle took too long',
  empty_read: 'Toddle showed no assignments at all, which usually means the page did not load properly',
  send_failed: 'the digest could not be sent to Telegram',
  unknown: 'something unexpected went wrong',
};

/** Settle with `promise`, or reject with a timeout as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(new ToddleError('timeout'));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/**
 * Send the Toddle digest if one is due. Returns a health-check problem string, or null.
 *
 * Each scheduled slot gets one attempt. On failure the parent is alerted at once and the slot
 * is marked done, so a broken sign-in waits for the next slot instead of requesting a new code
 * every poll cycle. Never throws.
 */
export async function runToddleDigest(
  stateManager: StateManager,
  reader: ToddleReader,
  now: Date = new Date(),
  timeoutMs: number = TODDLE_STEP_TIMEOUT_MS,
): Promise<string | null> {
  const config = getConfig();
  const logger = getLogger();

  const slot = isDigestDue(
    now, stateManager.getToddleLastSlot(), config.TODDLE_DIGEST_DAYS, config.TODDLE_DIGEST_HOUR, config.TIMEZONE,
  );
  if (!slot) return null;

  let reason: FailureReason;
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const assignments = await untilAborted(reader.readAssignments(signal), signal);
    const digest = buildDigest({
      assignments,
      history: stateManager.getToddleItemHistory(),
      rules: stateManager.getToddleRules(),
      now,
      timezone: config.TIMEZONE,
    });

    if (digest.ok) {
      let messageId: string | null;
      try {
        messageId = await sendNotification(digest.text);
      } catch {
        // The message may or may not have reached the parent. Either way this slot is done:
        // a second, differently numbered digest would be worse than a missing one.
        stateManager.markToddleSlotHandled(slot);
        return await fail('send_failed');
      }
      stateManager.recordToddleDigest({
        telegramMessageId: messageId,
        assignments,
        numbers: digest.numbers,
        slot,
        now: now.toISOString(),
      });
      logger.info({ slot, flagged: digest.numbers.length }, 'Toddle digest sent');
      return null;
    }
    reason = digest.reason;
  } catch (error) {
    reason = error instanceof ToddleError ? error.code : 'unknown';
    // Only the code and name are logged: anything else may carry tokens or the child's data.
    logger.error({ reason, errorName: error instanceof Error ? error.name : typeof error }, 'Toddle digest run failed');
  }

  stateManager.markToddleSlotHandled(slot);
  return fail(reason);

  async function fail(why: FailureReason): Promise<string> {
    try {
      await sendNotification(
        `⚠️ kid-cal: No Toddle digest this time — ${FAILURE_TEXT[why]}. I'll try again at the next scheduled digest.`,
      );
    } catch (alertError) {
      logger.error({ error: alertError }, 'Failed to send Toddle failure alert');
    }
    return `Toddle digest failed (${why})`;
  }
}
