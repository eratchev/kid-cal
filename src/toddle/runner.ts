import { formatInTimeZone } from 'date-fns-tz';
import { getConfig } from '../config.js';
import { getLogger } from '../logger.js';
import { sendNotification } from '../reminders/telegram.js';
import type { StateManager } from '../state/manager.js';
import type { ToddleAssignment, ToddleGrade } from '../types.js';
import { buildDigest } from './digest.js';
import { ToddleError } from './errors.js';
import type { ToddleErrorCode } from './errors.js';
import { buildGradeMessages, diffGrades, GRADE_SCHEME, gradeFingerprint } from './grades.js';
import { isDigestDue } from './schedule.js';
import type { Slot } from './schedule.js';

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

/**
 * Upper bound on the grade read, which runs after the digest in the same slot: the worst case
 * per slot is both limits, before the next email poll. The read pages through all completed
 * work, which grows over the school year; the logged `elapsedMs` shows how close it gets.
 */
const GRADE_STEP_TIMEOUT_MS = 3 * 60 * 1000;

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
 * Run the Toddle step if a digest slot is due: the digest, then the grade check. Returns the
 * health-check problems found (empty when all went well). Never throws.
 *
 * Each scheduled slot gets one digest attempt. On failure the parent is alerted at once and the
 * slot is marked done, so a broken read waits for the next slot instead of hammering Toddle every
 * poll cycle. The grade check runs only after the slot is settled, and only when the assignments
 * read succeeded, so neither step can cost the parent the other.
 */
export async function runToddleDigest(
  stateManager: StateManager,
  reader: ToddleReader,
  now: Date = new Date(),
  timeoutMs: number = TODDLE_STEP_TIMEOUT_MS,
  gradeTimeoutMs: number = GRADE_STEP_TIMEOUT_MS,
): Promise<string[]> {
  const config = getConfig();
  const hours = config.TODDLE_MORNING_HOUR === undefined
    ? [config.TODDLE_DIGEST_HOUR]
    : [config.TODDLE_DIGEST_HOUR, config.TODDLE_MORNING_HOUR];
  const due = isDigestDue(now, stateManager.getToddleLastSlot(), config.TODDLE_DIGEST_DAYS, hours, config.TIMEZONE);
  if (!due) return [];

  const digest = await runDigest(stateManager, reader, due, now, timeoutMs);
  const problems = digest.problem ? [digest.problem] : [];
  if (digest.readSucceeded) {
    const gradeProblem = await runGradeCheck(stateManager, reader, now, gradeTimeoutMs);
    if (gradeProblem) problems.push(gradeProblem);
  }
  return problems;
}

/** How a slot's digest went: its health-check problem, and whether Toddle was read successfully. */
interface DigestOutcome {
  problem: string | null;
  readSucceeded: boolean;
}

/** Read Toddle and send the digest for `due`. The slot is recorded or marked handled on every path. */
async function runDigest(
  stateManager: StateManager,
  reader: ToddleReader,
  due: Slot,
  now: Date,
  timeoutMs: number,
): Promise<DigestOutcome> {
  const config = getConfig();
  const logger = getLogger();
  const { slot } = due;

  let reason: FailureReason;
  let readSucceeded = false;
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
      readSucceeded = true;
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
          return { problem: 'Toddle digest sent but not saved', readSucceeded };
        }
        logger.info({ slot, hour: due.hour, flagged: digest.numbers.length }, 'Toddle digest sent');
        await warnIfSessionExpiring(sessionExpiresAt, now, config.TIMEZONE);
        return { problem: null, readSucceeded };
      }
    }
  } catch (error) {
    reason = logFailure(error, 'Toddle digest run failed');
  }

  markSlotHandled(stateManager, slot);
  await alert(`⚠️ kid-cal: No Toddle digest this time — ${FAILURE_TEXT[reason]}. I'll try again at the next scheduled digest.`);
  return { problem: `Toddle digest failed (${reason})`, readSucceeded };
}

/**
 * Announce grades released since the last announcement. Returns a health-check problem, or null.
 * Never throws.
 *
 * The first run, and any run after GRADE_SCHEME changes, records every grade silently instead.
 * Fingerprints are recorded only for message parts that were sent, so an unsent grade is
 * announced at the next read (it may then repeat, which beats losing it). A failed read alerts
 * once per outage; the health check reports every one.
 */
async function runGradeCheck(
  stateManager: StateManager,
  reader: ToddleReader,
  now: Date,
  timeoutMs: number,
): Promise<string | null> {
  const logger = getLogger();
  const started = Date.now();
  let grades: ToddleGrade[];
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    grades = await untilAborted(reader.readGrades(signal), signal);
  } catch (error) {
    return reportGradeReadFailure(stateManager, error);
  }
  // Counts only: the grades themselves never reach the log.
  logger.info({ graded: grades.length, elapsedMs: Date.now() - started }, 'Toddle grades read');

  // From here on Toddle has answered; a failure is kid-cal's own (the database), not a read outage.
  try {
    if (stateManager.isToddleGradeReadFailing()) {
      stateManager.setToddleGradeReadFailing(false);
      await alert('✅ kid-cal: Toddle grades are being checked again.');
    }

    const at = now.toISOString();
    if (stateManager.getToddleGradeScheme() !== GRADE_SCHEME) {
      stateManager.baselineToddleGrades(
        grades.map((g) => ({ toddleId: g.toddleId, fingerprint: gradeFingerprint(g) })), GRADE_SCHEME, at,
      );
      logger.info({ graded: grades.length }, 'Toddle grades recorded as baseline');
      return null;
    }

    const changes = diffGrades(grades, stateManager.getToddleGradeFingerprints());
    for (const message of buildGradeMessages(changes)) {
      const sent = await sendNotification(message.text).then(() => true, () => false);
      // Telegram is the alert channel too, so a failed send is only reported to the health check.
      if (!sent) return 'Toddle grades message not sent';
      try {
        stateManager.recordToddleGrades(
          message.changes.map(({ grade, fingerprint }) => ({ toddleId: grade.toddleId, fingerprint })), at,
        );
      } catch (error) {
        // The parent has these grades; they may only come again next time. Say exactly that.
        logger.error({ error }, 'Toddle grades sent but not saved');
        await alert("⚠️ kid-cal: Toddle grades went out, but I couldn't save that, so they may be sent again next time.");
        return 'Toddle grades sent but not saved';
      }
    }
    if (changes.length > 0) logger.info({ announced: changes.length }, 'Toddle grades sent');
    return null;
  } catch (error) {
    logger.error({ error }, 'Toddle grade check failed after reading');
    return 'Toddle grade check failed (state)';
  }
}

/**
 * A failed grade read: alerts once per outage (the health check reports every one). Never throws.
 */
async function reportGradeReadFailure(stateManager: StateManager, error: unknown): Promise<string> {
  const reason = logFailure(error, 'Toddle grade check failed');
  let alreadyReported = false;
  try {
    alreadyReported = stateManager.isToddleGradeReadFailing();
    if (!alreadyReported) stateManager.setToddleGradeReadFailing(true);
  } catch (stateError) {
    getLogger().error({ error: stateError }, 'Failed to record Toddle grade outage');
  }
  if (!alreadyReported) {
    await alert(`⚠️ kid-cal: Couldn't check Toddle grades — ${FAILURE_TEXT[reason]}. The digest is unaffected; I'll keep trying at each digest and tell you when grades are back.`);
  }
  return `Toddle grade check failed (${reason})`;
}

/**
 * Log a failed Toddle step and return why it failed. Only the code and the error's name are
 * logged: anything else may carry the token, the child's assignments or their grades.
 */
function logFailure(error: unknown, message: string): FailureReason {
  const reason: FailureReason = error instanceof ToddleError ? error.code : 'unknown';
  getLogger().error({ reason, errorName: error instanceof Error ? error.name : typeof error }, message);
  return reason;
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
