import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/config.js', () => ({
  getConfig: () => ({
    TELEGRAM_BOT_TOKEN: 'test-bot-token',
    TELEGRAM_CHAT_ID: '123456789',
    LOG_LEVEL: 'error',
  }),
}));
vi.mock('../../src/logger.js', () => ({
  getLogger: () => ({
    info: () => {},
    debug: () => {},
    warn: () => {},
    error: () => {},
  }),
}));

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

import { sendNotification, fetchReplies } from '../../src/reminders/telegram.js';

describe('sendNotification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends successfully and returns message ID', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ result: { message_id: 42 } }),
    });

    const id = await sendNotification('Test message');

    expect(id).toBe('42');
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.telegram.org/bottest-bot-token/sendMessage',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: '123456789',
          text: 'Test message',
        }),
        signal: expect.any(AbortSignal),
      },
    );
  });

  it('throws on API error response', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 400,
      text: () => Promise.resolve('Bad Request: chat not found'),
    });

    await expect(sendNotification('Test')).rejects.toThrow('Telegram API error 400');
  });

  it('throws on network error', async () => {
    mockFetch.mockRejectedValue(new Error('Network error'));

    await expect(sendNotification('Test')).rejects.toThrow('Network error');
  });
});

describe('fetchReplies', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function respondWith(result: unknown[]): void {
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ result }) });
  }

  function message(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      update_id: 10,
      message: {
        text: 'not for us',
        chat: { id: 123456789 },
        reply_to_message: { message_id: 387 },
        ...overrides,
      },
    };
  }

  it('requests updates from the given offset without long-polling', async () => {
    respondWith([]);

    await fetchReplies(55);

    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.telegram.org/bottest-bot-token/getUpdates',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offset: 55, timeout: 0, allowed_updates: ['message'] }),
        signal: expect.any(AbortSignal),
      },
    );
  });

  it('returns the text and the reminder message id it replies to', async () => {
    respondWith([message()]);

    expect(await fetchReplies(0)).toEqual([
      { updateId: 10, text: 'not for us', replyToMessageId: '387' },
    ]);
  });

  it('trims the text and reports a standalone message as not a reply', async () => {
    respondWith([message({ text: '  hello  ', reply_to_message: undefined })]);

    expect(await fetchReplies(0)).toEqual([
      { updateId: 10, text: 'hello', replyToMessageId: null },
    ]);
  });

  // The bot token is the only thing keeping a stranger out, so a foreign chat id must not
  // be able to drive dismissals.
  it('drops messages from any other chat but still advances past them', async () => {
    respondWith([message({ chat: { id: 999 } })]);

    expect(await fetchReplies(0)).toEqual([
      { updateId: 10, text: '', replyToMessageId: null },
    ]);
  });

  it('keeps unusable updates so the offset can advance past them', async () => {
    respondWith([{ update_id: 11 }, message({ text: undefined })]);

    expect(await fetchReplies(0)).toEqual([
      { updateId: 11, text: '', replyToMessageId: null },
      { updateId: 10, text: '', replyToMessageId: null },
    ]);
  });

  it('returns an empty list when Telegram sends no result field', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    expect(await fetchReplies(0)).toEqual([]);
  });

  it('throws on a non-OK response', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 401,
      text: () => Promise.resolve('Unauthorized'),
    });

    await expect(fetchReplies(0)).rejects.toThrow('Telegram getUpdates error 401');
  });
});
