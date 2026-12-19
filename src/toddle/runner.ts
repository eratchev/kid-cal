import { formatInTimeZone } from 'date-fns-tz';
import { getConfig } from '../config.js';
import { getLogger } from '../logger.js';
import { sendNotification } from '../reminders/telegram.js';
import type { StateManager } from '../state/manager.js';
import type { ToddleAssignment, ToddleGrade } from '../types.js';
import { buildDigest } from './digest.js';
import { ToddleError } from './errors.js';
import type { ToddleErrorCode } from './errors.js';
import { isDigestDue } from './schedule.js';

/** One successful read of the child's assignments. */
export interface ToddleRead {
  assignments: ToddleAssignment[];
  /** When the saved sign-in stops working. */
  sessionExpiresAt: Date;
}

/** Reads the child's assignments and grades; each must stop work when `signal` aborts. */
export interface ToddleReader {
  readAssignments(signal: AbortSignal): Promise<ToddleRead>;
  /** Graded work the student can see. Rejects rather than returning a partial list. */
  readGrades(signal: AbortSignal): Promise<ToddleGrade[]>;
}

/** Start warning this long before the saved sign-in expires, so it never lapses silently. */
const SESSION_EXPIRY_WARNING_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Upper bound on one digest run: a few paged GraphQL reads. Keeps a stuck Toddle from holding
 * up the next poll cycle.
 */
const TODDLE_STEP_TIMEOUT_MS = 4 * 60 * 1000;

type FailureReason = ToddleErrorCode | 'empty_read' | 'send_failed' | 'unknown';

const FAILURE_TEXT: Record<FailureReason, string> = {
  auth: 'the Toddle sign-in has expired or was signed out. Sign in at web.toddleapp.com and run `npm run toddle:token`',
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
 * is marked done, so a broken read waits for the next slot instead of hammering Toddle every
 * poll cycle. Never throws.
 */
export async function runToddleDigest(
  stateManager: StateManager,
  reader: ToddleReader,
  now: Date = new Date(),
  timeoutMs: number = TODDLE_STEP_TIMEOUT_MS,
): Promise<string | null> {
  const config = getConfig();
  const logger = getLogger();

  const hours = config.TODDLE_MORNING_HOUR === undefined
    ? [config.TODDLE_DIGEST_HOUR]
    : [config.TODDLE_DIGEST_HOUR, config.TODDLE_MORNING_HOUR];
  const due = isDigestDue(now, stateManager.getToddleLastSlot(), config.TODDLE_DIGEST_DAYS, hours, config.TIMEZONE);
  if (!due) return null;
  const { slot } = due;

  let reason: FailureReason;
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const { assignments, sessionExpiresAt } = await untilAborted(reader.readAssignments(signal), signal);
    const digest = buildDigest({
      assignments,
      history: stateManager.getToddleItemHistory(),
      rules: stateManager.getToddleRules(),
      now,
      timezone: config.TIMEZONE,
      morning: due.hour === config.TODDLE_MORNING_HOUR,
    });

    if (!digest.ok) {
      reason = digest.reason;
    } else {
      // `undefined` marks a failed send. The message may or may not have reached the parent;
      // either way this slot is done: a second, differently numbered digest would be worse
      // than a missing one.
      const messageId = await sendNotification(digest.text).catch(() => undefined);
      if (messageId === undefined) {
        reason = 'send_failed';
      } else {
        try {
          stateManager.recordToddleDigest({
            telegramMessageId: messageId,
            assignments,
            numbers: digest.numbers,
            slot,
            now: now.toISOString(),
          });
        } catch (error) {
          // The parent has the digest; only replies to it are lost. Say exactly that.
          logger.error({ error }, 'Toddle digest sent but not saved');
          markSlotHandled(stateManager, slot);
          await alert("⚠️ kid-cal: The Toddle digest went out, but I couldn't save it, so replies to it won't be understood.");
          return 'Toddle digest sent but not saved';
        }
        logger.info({ slot, hour: due.hour, flagged: digest.numbers.length }, 'Toddle digest sent');
        await warnIfSessionExpiring(sessionExpiresAt, now, config.TIMEZONE);
        return null;
      }
    }
  } catch (error) {
    reason = error instanceof ToddleError ? error.code : 'unknown';
    // Only the code and name are logged: anything else may carry tokens or the child's data.
    logger.error({ reason, errorName: error instanceof Error ? error.name : typeof error }, 'Toddle digest run failed');
  }

  markSlotHandled(stateManager, slot);
  await alert(`⚠️ kid-cal: No Toddle digest this time — ${FAILURE_TEXT[reason]}. I'll try again at the next scheduled digest.`);
  return `Toddle digest failed (${reason})`;
}

/** Mark the slot done so it is not retried. Never throws: a slot that stays open retries next cycle. */
function markSlotHandled(stateManager: StateManager, slot: string): void {
  try {
    stateManager.markToddleSlotHandled(slot);
  } catch (error) {
    getLogger().error({ error }, 'Failed to mark Toddle digest slot handled');
  }
}

/** Tell the parent about a Toddle problem. Never throws. */
async function alert(text: string): Promise<void> {
  try {
    await sendNotification(text);
  } catch (error) {
    getLogger().error({ error }, 'Failed to send Toddle alert');
  }
}

/** A heads-up after the digest when the saved sign-in is about to expire. Never throws. */
async function warnIfSessionExpiring(expiresAt: Date, now: Date, timezone: string): Promise<void> {
  if (expiresAt.getTime() - now.getTime() > SESSION_EXPIRY_WARNING_MS) return;
  try {
    await sendNotification(
      `⚠️ kid-cal: the Toddle sign-in expires on ${formatInTimeZone(expiresAt, timezone, 'EEE, MMM d')}. `
      + 'Sign in at web.toddleapp.com and run `npm run toddle:token` before then to keep the digest going.',
    );
  } catch (error) {
    getLogger().error({ error }, 'Failed to send Toddle sign-in expiry warning');
  }
}
