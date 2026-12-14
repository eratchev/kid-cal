import { getLogger } from '../logger.js';
import { withRetry } from '../retry.js';
import { StateManager } from '../state/manager.js';
import { deleteCalendarEvent } from '../calendar/service.js';
import { classifyFeedback } from '../extraction/feedback.js';
import { handleToddleReply } from '../toddle/feedback.js';
import { fetchReplies, sendNotification } from './telegram.js';

/** app_state key holding the first Telegram update id not yet handled. */
const OFFSET_KEY = 'telegram_update_offset';

const HINT =
  'Reply directly to one of my reminders to tell me about it — "not for us", "wrong grade", ' +
  '"already done", "duplicate". I act on the reminder you reply to. ' +
  'For a Toddle digest, reply to it with an item number ("3 is done") or a rule ("ignore in-class work").';

/**
 * Read replies from Telegram and act on them.
 *
 * Each reply is anchored to the message it answers: the Telegram message id recorded when
 * the reminder was sent resolves back to exactly one event or action item. Replies to a Toddle
 * digest or rules list resolve the same way and go to the Toddle handler instead. Claude reads the
 * reply and decides whether to drop the item, and whether the parent has stated something
 * durable worth applying to future emails.
 *
 * The offset advances per message, not per batch, so one unhandleable reply can neither be
 * processed twice nor block the rest.
 *
 * Returns the number of replies acted on.
 */
export async function processFeedback(stateManager: StateManager): Promise<number> {
  const logger = getLogger();

  const storedOffset = stateManager.getAppState(OFFSET_KEY);
  const offset = storedOffset ? Number(storedOffset) : 0;

  // Safe to retry: nothing is acknowledged to Telegram until the stored offset advances.
  const replies = await withRetry(
    () => fetchReplies(Number.isFinite(offset) ? offset : 0),
    'Telegram getUpdates',
  );
  let handled = 0;

  for (const reply of replies) {
    try {
      if (!reply.text) {
        continue;
      }

      if (!reply.replyToMessageId) {
        await sendNotification(HINT);
        continue;
      }

      // A Toddle digest or rules list: numbered items, its own rules, never extraction rules.
      const toddleMessage = stateManager.findToddleMessage(reply.replyToMessageId);
      if (toddleMessage) {
        const outcome = await handleToddleReply(stateManager, reply.text, toddleMessage);
        stateManager.saveFeedback({
          updateId: reply.updateId,
          target: null,
          text: reply.text,
          dismissed: outcome.dismissed,
          rule: outcome.rule,
        });
        handled++;
        continue;
      }

      const target = stateManager.findFeedbackTarget(reply.replyToMessageId);
      if (!target) {
        logger.warn(
          { updateId: reply.updateId, replyToMessageId: reply.replyToMessageId },
          'Reply does not match a reminder kid-cal sent',
        );
        await sendNotification(`I could not match that message to a reminder. ${HINT}`);
        continue;
      }

      const verdict = await classifyFeedback(reply.text, target);
      if (!verdict) {
        await sendNotification(
          `I could not read that one — "${target.title}" is unchanged. Try again in different words.`,
        );
        continue;
      }

      // The DB dismissal is what actually stops the reminders, so it happens even when the
      // calendar delete fails; a stale calendar entry is the lesser failure, and the reply
      // below says so rather than claiming a deletion that did not happen.
      let calendarRemoved = true;
      if (verdict.dismiss && target.calendarEventId) {
        try {
          await deleteCalendarEvent(target.calendarEventId);
        } catch (error) {
          calendarRemoved = false;
          logger.error({ error, ...target }, 'Failed to delete calendar event for dismissed item');
        }
      }

      if (verdict.dismiss) {
        stateManager.dismiss(target.kind, target.id);
      }
      if (verdict.rule) {
        stateManager.saveExtractionRule(verdict.rule);
      }

      stateManager.saveFeedback({
        updateId: reply.updateId,
        target,
        text: reply.text,
        dismissed: verdict.dismiss,
        rule: verdict.rule,
      });

      const ruleNote = verdict.rule ? `\n📌 Learned: ${verdict.rule}` : '';
      const outcome = calendarRemoved
        ? verdict.reply
        : `Stopped reminders for "${target.title}", but could not remove it from the calendar.`;
      await sendNotification(`${outcome}${ruleNote}`);
      handled++;
    } catch (error) {
      logger.error({ error, updateId: reply.updateId }, 'Failed to handle Telegram reply');
    } finally {
      // Advance past this update whatever happened, so a reply that cannot be handled is
      // not retried on every cycle for the next 24 hours.
      stateManager.setAppState(OFFSET_KEY, String(reply.updateId + 1));
    }
  }

  if (handled > 0) {
    logger.info({ handled }, 'Processed Telegram feedback');
  }

  return handled;
}
