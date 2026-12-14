import { getConfig } from '../config.js';
import { getLogger } from '../logger.js';
import type { TelegramReply } from '../types.js';

const logger = getLogger();

/** Upper bound on a Telegram API call; fetch otherwise has no timeout at all. */
const REQUEST_TIMEOUT_MS = 10_000;

/** Telegram rejects messages longer than this. */
export const TELEGRAM_MAX_LENGTH = 4096;

export async function sendNotification(body: string): Promise<string | null> {
  const config = getConfig();

  try {
    const response = await fetch(
      `https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: config.TELEGRAM_CHAT_ID,
          text: body,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Telegram API error ${response.status}: ${errorBody}`);
    }

    const data = (await response.json()) as { result: { message_id: number } };
    const messageId = String(data.result.message_id);

    logger.info({ messageId, bodyLength: body.length }, 'Telegram notification sent');
    return messageId;
  } catch (error) {
    logger.error({ error, bodyLength: body.length }, 'Failed to send Telegram notification');
    throw error;
  }
}

interface RawUpdate {
  update_id: number;
  message?: {
    text?: string;
    chat?: { id?: number | string };
    reply_to_message?: { message_id?: number };
  };
}

/**
 * Fetch inbound messages, starting at `offset` (the first update id not yet handled).
 *
 * Non-blocking: `timeout: 0` returns whatever is queued instead of long-polling, so this
 * adds no latency to the poll cycle. Telegram retains updates for 24 hours, so a message
 * sent between cycles is still delivered on the next one.
 *
 * Messages from any chat other than the configured one are dropped — the bot token is the
 * only thing stopping a stranger who finds the bot from editing this calendar.
 */
export async function fetchReplies(offset: number): Promise<TelegramReply[]> {
  const config = getConfig();

  const response = await fetch(
    `https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}/getUpdates`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        offset,
        timeout: 0,
        allowed_updates: ['message'],
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Telegram getUpdates error ${response.status}: ${errorBody}`);
  }

  const data = (await response.json()) as { result?: RawUpdate[] };
  const updates = data.result ?? [];

  const replies: TelegramReply[] = [];
  for (const update of updates) {
    const message = update.message;
    const text = message?.text?.trim();

    // Updates we cannot act on still have to advance the offset, or they would be
    // re-fetched forever. A reply with no text (a sticker, a photo) is one of those.
    if (!message || !text) {
      replies.push({ updateId: update.update_id, text: '', replyToMessageId: null });
      continue;
    }

    if (String(message.chat?.id) !== config.TELEGRAM_CHAT_ID) {
      logger.warn(
        { updateId: update.update_id, chatId: message.chat?.id },
        'Ignoring Telegram message from an unauthorized chat',
      );
      replies.push({ updateId: update.update_id, text: '', replyToMessageId: null });
      continue;
    }

    replies.push({
      updateId: update.update_id,
      text,
      replyToMessageId:
        message.reply_to_message?.message_id !== undefined
          ? String(message.reply_to_message.message_id)
          : null,
    });
  }

  if (replies.length > 0) {
    logger.info({ count: replies.length, offset }, 'Fetched Telegram updates');
  }

  return replies;
}
