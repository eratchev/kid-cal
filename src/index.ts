import { getConfig } from './config.js';
import { getLogger } from './logger.js';
import { getDatabase, closeDatabase, initializeSchema } from './state/database.js';
import { runMigrations } from './state/migrations.js';
import { StateManager, MAX_EMAIL_ATTEMPTS } from './state/manager.js';
import { EmailPoller } from './email/poller.js';
import type { RawEmail } from './email/poller.js';
import { parseEmail } from './email/parser.js';
import { isSchoolEmail, isBlockedSubject } from './email/filter.js';
import { extractFromEmail } from './extraction/extractor.js';
import { findDuplicate } from './extraction/dedup.js';
import type { DuplicateCandidate } from './extraction/dedup.js';
import { checkModelAvailable } from './extraction/model.js';
import { createCalendarEvent, createActionItemReminder } from './calendar/service.js';
import { checkAndSendReminders } from './reminders/scheduler.js';
import { processFeedback } from './reminders/feedback.js';
import { sendNotification } from './reminders/telegram.js';
import { writeHeartbeat } from './heartbeat.js';
import { pingHealthcheck } from './healthcheck.js';
import { withRetry } from './retry.js';
import { runToddleDigest } from './toddle/runner.js';
import type { ToddleReader } from './toddle/runner.js';
import { createToddleReader } from './toddle/client.js';
import { pathToFileURL } from 'url';

// Raw message IDs of unseen emails already skipped as non-school or blocked, so they are not
// re-parsed every cycle. Pruned to the current unseen set each cycle, which bounds its size.
const skippedNonSchoolIds = new Set<string>();

/** Clear the skipped non-school IDs cache (used in tests). */
export function clearSkippedNonSchoolIds(): void {
  skippedNonSchoolIds.clear();
}

/**
 * Record a failed attempt at an email. The email is retried on later cycles until it has
 * used up MAX_EMAIL_ATTEMPTS; only then is the parent alerted, so a brief outage that
 * resolves itself on the next cycle does not page anyone.
 */
async function recordFailedEmail(
  stateManager: StateManager,
  email: { messageId: string; from: string; subject: string },
  errorMessage: string,
): Promise<void> {
  const logger = getLogger();
  const attempts = stateManager.saveProcessedEmail({
    ...email,
    processedAt: new Date().toISOString(),
    status: 'failed',
    errorMessage,
    eventCount: 0,
    actionItemCount: 0,
  });

  if (attempts < MAX_EMAIL_ATTEMPTS) {
    logger.warn(
      { messageId: email.messageId, subject: email.subject, attempts, errorMessage },
      'Email failed — will retry next cycle',
    );
    return;
  }

  logger.error(
    { messageId: email.messageId, subject: email.subject, attempts, errorMessage },
    'Email failed on its last attempt — giving up',
  );
  try {
    await sendNotification(
      `⚠️ kid-cal: Giving up on "${email.subject}" (${email.from}) after ${attempts} failed attempts. Check logs.`
    );
  } catch {
    // Best effort alert
  }
}

/**
 * The items not already saved — from an earlier email, or earlier in this one. Items accepted
 * from this email are not in the database yet, so they join the candidates under negative ids
 * that cannot collide with row ids.
 */
async function dropDuplicates<T extends { title: string; description: string }>(
  items: T[],
  dateOf: (item: T) => string | null,
  savedOnSameDay: (item: T) => DuplicateCandidate[],
  kind: string,
): Promise<T[]> {
  const logger = getLogger();
  const dayOf = (item: T): string | null => dateOf(item)?.split('T')[0] ?? null;
  const accepted: T[] = [];

  for (const item of items) {
    const day = dayOf(item);
    const pending = day === null
      ? []
      : accepted
        .filter((other) => dayOf(other) === day)
        .map((other, index) => ({ id: -(index + 1), title: other.title, description: other.description }));

    const duplicate = await findDuplicate(item, [...savedOnSameDay(item), ...pending]);
    if (duplicate) {
      logger.info(
        { kind, title: item.title, date: dateOf(item), existingId: duplicate.id },
        'Skipping duplicate (already exists from this or another email)',
      );
      continue;
    }
    accepted.push(item);
  }

  return accepted;
}

/** Process unseen emails. Returns how many school emails failed to process. */
export async function processEmails(
  poller: EmailPoller,
  stateManager: StateManager,
): Promise<number> {
  const logger = getLogger();
  let failedCount = 0;

  // One IMAP session per cycle, closed as soon as the emails are fetched. A session left idle
  // until the next cycle gets dropped by the server, and imapflow then throws from its socket
  // handler.
  let rawEmails: RawEmail[];
  try {
    if (!poller.isConnected()) {
      await withRetry(() => poller.connect(), 'IMAP connect');
    }
    rawEmails = await withRetry(() => poller.fetchUnseen(), 'IMAP fetch');
  } finally {
    try {
      await poller.disconnect();
    } catch (error) {
      logger.warn({ error }, 'IMAP disconnect failed');
    }
  }

  const unseenIds = new Set(rawEmails.map((raw) => raw.messageId));
  for (const id of skippedNonSchoolIds) {
    if (!unseenIds.has(id)) skippedNonSchoolIds.delete(id);
  }

  for (const raw of rawEmails) {
    // The parsed Message-ID once parsing succeeds; it keys the processed_emails row.
    let messageId = raw.messageId;
    try {
      // Skip non-school emails we've already seen
      if (skippedNonSchoolIds.has(raw.messageId)) {
        continue;
      }

      // Parse
      const parsed = await parseEmail(raw);
      messageId = parsed.messageId;

      // Dedup check
      if (stateManager.isProcessed(parsed.messageId)) {
        logger.info({ messageId: parsed.messageId }, 'Email already processed, skipping');
        continue;
      }

      // Filter — skip non-school emails without marking them as read
      if (!isSchoolEmail(parsed)) {
        skippedNonSchoolIds.add(raw.messageId);
        continue;
      }

      // Filter — skip school emails whose subject matches a blocked keyword
      if (isBlockedSubject(parsed)) {
        logger.info(
          { messageId: parsed.messageId, subject: parsed.subject },
          'Email skipped (blocked subject keyword)',
        );
        skippedNonSchoolIds.add(raw.messageId);
        continue;
      }

      logger.info(
        { messageId: parsed.messageId, from: parsed.from, subject: parsed.subject },
        'Processing school email',
      );

      // Extract events and action items
      const extraction = await withRetry(
        () => extractFromEmail(parsed, stateManager.getExtractionRules()),
        'Claude extraction',
      );

      if (extraction.extractionFailed) {
        failedCount++;
        await recordFailedEmail(
          stateManager,
          { messageId: parsed.messageId, from: parsed.from, subject: parsed.subject },
          'Claude extraction returned no parsed output',
        );
        continue;
      }

      // Cross-email dedup involves Claude calls, so it runs before the transaction below.
      const newEvents = await dropDuplicates(
        extraction.events,
        (event) => event.startDate,
        (event) => stateManager.getEventsOnDate(event.startDate),
        'event',
      );
      const newActionItems = await dropDuplicates(
        extraction.actionItems,
        (item) => item.deadline,
        (item) => stateManager.getActionItemsOnDate(item.deadline),
        'action item',
      );

      // The email record and its items commit together: marking the email processed before
      // its items were saved meant a crash in between lost them for good. Calendar writes
      // come after; any that fail are picked up by retryOrphanedCalendarEvents.
      const saved = stateManager.transaction(() => {
        stateManager.saveProcessedEmail({
          messageId: parsed.messageId,
          from: parsed.from,
          subject: parsed.subject,
          processedAt: new Date().toISOString(),
          status: 'success',
          errorMessage: null,
          eventCount: extraction.events.length,
          actionItemCount: extraction.actionItems.length,
        });
        return {
          events: newEvents.map((event) => ({ event, stored: stateManager.saveEvent(event) })),
          actionItems: newActionItems.map((item) => ({ item, stored: stateManager.saveActionItem(item) })),
        };
      });

      for (const { event, stored } of saved.events) {
        try {
          const calendarId = await withRetry(
            () => createCalendarEvent(event),
            'Google Calendar create event',
          );
          stateManager.updateEventCalendarId(stored.id, calendarId);
        } catch (calError) {
          logger.error({ error: calError, title: event.title, eventId: stored.id },
            'Failed to create calendar event (DB record saved without calendar ID)');
        }
      }

      for (const { item, stored } of saved.actionItems) {
        try {
          const calendarId = await withRetry(
            () => createActionItemReminder(item),
            'Google Calendar create action item',
          );
          if (calendarId) {
            stateManager.updateActionItemCalendarId(stored.id, calendarId);
          }
        } catch (calError) {
          logger.error({ error: calError, title: item.title, actionItemId: stored.id },
            'Failed to create action item calendar event (DB record saved without calendar ID)');
        }
      }

      logger.info(
        {
          messageId: parsed.messageId,
          events: extraction.events.length,
          actionItems: extraction.actionItems.length,
          summary: extraction.summary,
        },
        'Email processed successfully',
      );
    } catch (error) {
      failedCount++;
      logger.error({ error, uid: raw.uid, messageId }, 'Failed to process email');

      try {
        await recordFailedEmail(
          stateManager,
          {
            messageId,
            from: raw.envelope.from[0]?.address ?? 'unknown',
            subject: raw.envelope.subject,
          },
          error instanceof Error ? error.message : String(error),
        );
      } catch (recordError) {
        logger.error({ error: recordError, messageId }, 'Failed to record email failure');
      }
    }
  }

  return failedCount;
}

export async function retryOrphanedCalendarEvents(stateManager: StateManager): Promise<void> {
  const logger = getLogger();

  const orphanedEvents = stateManager.getOrphanedEvents();
  for (const event of orphanedEvents) {
    try {
      const calendarId = await withRetry(
        () => createCalendarEvent({
          title: event.title,
          description: event.description,
          startDate: event.start_date,
          endDate: event.end_date,
          allDay: event.all_day === 1,
          location: event.location,
          sourceEmailId: event.email_message_id,
          sourceEmailSubject: stateManager.getEmailSubject(event.email_message_id),
        }),
        'Google Calendar retry event',
      );
      stateManager.updateEventCalendarId(event.id, calendarId);
      logger.info({ eventId: event.id, title: event.title }, 'Retry: created calendar event');
    } catch (error) {
      logger.warn({ error, eventId: event.id, title: event.title }, 'Retry: still failed to create calendar event');
    }
  }

  const orphanedItems = stateManager.getOrphanedActionItems();
  for (const item of orphanedItems) {
    try {
      const calendarId = await withRetry(
        () => createActionItemReminder({
          title: item.title,
          description: item.description,
          deadline: item.deadline,
          priority: item.priority,
          sourceEmailId: item.email_message_id,
          sourceEmailSubject: stateManager.getEmailSubject(item.email_message_id),
        }),
        'Google Calendar retry action item',
      );
      if (calendarId) {
        stateManager.updateActionItemCalendarId(item.id, calendarId);
        logger.info({ actionItemId: item.id, title: item.title }, 'Retry: created action item calendar event');
      }
    } catch (error) {
      logger.warn({ error, actionItemId: item.id, title: item.title }, 'Retry: still failed to create action item calendar event');
    }
  }
}

let shutdownStarted = false;

/** Reset the shutdown guard (used in tests). */
export function resetShutdownState(): void {
  shutdownStarted = false;
}

/**
 * Release resources on the way out.
 *
 * Never throws. This runs from a signal handler, where an escaping rejection would exit
 * the process non-zero — which skips the database close (leaving an un-checkpointed WAL)
 * and makes launchd's KeepAlive treat a clean stop as a crash and restart us.
 */
export async function shutdown(poller: EmailPoller, signal: string): Promise<void> {
  const logger = getLogger();

  if (shutdownStarted) {
    logger.info({ signal }, 'Shutdown already in progress, ignoring signal');
    return;
  }
  shutdownStarted = true;
  logger.info({ signal }, 'Shutting down');

  try {
    await poller.disconnect();
  } catch (error) {
    logger.warn({ error, signal }, 'IMAP disconnect failed during shutdown');
  }

  try {
    closeDatabase();
  } catch (error) {
    logger.warn({ error, signal }, 'Database close failed during shutdown');
  }
}

/** What one poll cycle needs; the counter persists across cycles. */
export interface CycleContext {
  poller: EmailPoller;
  stateManager: StateManager;
  /** Null when the Toddle digest is not enabled. */
  toddleReader: ToddleReader | null;
  consecutiveImapFailures: number;
}

/**
 * One poll cycle. Each step is isolated: a failure is logged, reported as a problem for the
 * health check, and never stops the steps after it. Returns the problems found.
 */
export async function runCycle(context: CycleContext): Promise<string[]> {
  const logger = getLogger();
  const { poller, stateManager } = context;
  const problems: string[] = [];

  // Catches a retired model or revoked key even on days with no school email. Never throws.
  const modelProblem = await checkModelAvailable();
  if (modelProblem) {
    problems.push(modelProblem);
  }

  // Handle Telegram replies before anything else: a dismissal that arrived overnight
  // must suppress this morning's reminder, not arrive after it.
  try {
    await processFeedback(stateManager);
  } catch (error) {
    logger.error({ error }, 'Telegram feedback processing failed');
    problems.push('Telegram feedback processing failed');
  }

  // Process emails
  try {
    const failedEmails = await processEmails(poller, stateManager);
    context.consecutiveImapFailures = 0;
    if (failedEmails > 0) {
      problems.push(`${failedEmails} email(s) failed to process`);
    }
  } catch (error) {
    context.consecutiveImapFailures++;
    logger.error(
      { error, consecutiveFailures: context.consecutiveImapFailures },
      'Email processing cycle failed',
    );
    problems.push(`Email processing cycle failed (${context.consecutiveImapFailures} in a row)`);

    // Alert after 8 consecutive IMAP failures
    if (context.consecutiveImapFailures >= 8) {
      context.consecutiveImapFailures = 0;
      try {
        await sendNotification(
          `⚠️ kid-cal: 8 consecutive IMAP failures. Check credentials and connectivity.`
        );
      } catch (alertError) {
        logger.error({ error: alertError }, 'Failed to send IMAP failure alert');
      }
    }
  }

  // Retry orphaned calendar events (missing calendar_event_id)
  try {
    await retryOrphanedCalendarEvents(stateManager);
  } catch (error) {
    logger.error({ error }, 'Orphaned calendar event retry failed');
    problems.push('Orphaned calendar event retry failed');
  }

  // Check and send reminders
  try {
    await checkAndSendReminders(stateManager);
  } catch (error) {
    logger.error({ error }, 'Reminder check failed');
    problems.push('Reminder check failed');
  }

  // Toddle digest last: a slow Toddle can hold this step for up to its time limit, and nothing
  // above should wait on it. It still runs after the replies above, so dismissals already apply.
  if (context.toddleReader) {
    try {
      const toddleProblem = await runToddleDigest(stateManager, context.toddleReader);
      if (toddleProblem) problems.push(toddleProblem);
    } catch (error) {
      logger.error({ error }, 'Toddle digest step failed');
      problems.push('Toddle digest step failed');
    }
  }

  return problems;
}

async function main(): Promise<void> {
  const config = getConfig();
  const logger = getLogger();

  logger.info('kid-cal starting up');

  // Initialize database
  const db = getDatabase();
  initializeSchema(db);
  runMigrations(db);
  const stateManager = new StateManager(db);

  logger.info('Database initialized');

  // Initialize email poller
  const poller = new EmailPoller();

  let running = true;

  // Graceful shutdown
  const handleSignal = (signal: string): void => {
    running = false;
    shutdown(poller, signal).then(
      () => process.exit(0),
      (error) => {
        // shutdown() swallows its own failures; this is a last-resort guard so that a
        // signal handler can never terminate the process with an unhandled rejection.
        console.error('Shutdown failed:', error);
        process.exit(1);
      },
    );
  };

  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));

  // Main polling loop
  const context: CycleContext = {
    poller,
    stateManager,
    toddleReader: createToddleReader(),
    consecutiveImapFailures: 0,
  };
  while (running) {
    const problems = await runCycle(context);

    // Record liveness for the watchdog, whatever happened above: the daemon is cycling.
    // Failures within a cycle have their own alerting.
    writeHeartbeat();
    await pingHealthcheck(problems);

    // Wait for next poll cycle
    if (running) {
      const waitMs = config.POLL_INTERVAL_MINUTES * 60 * 1000;
      logger.debug({ waitMs }, 'Waiting for next poll cycle');
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  main().catch((error) => {
    console.error('Fatal error:', error);
    process.exit(1);
  });
}
