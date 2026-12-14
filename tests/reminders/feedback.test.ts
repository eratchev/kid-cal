import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/config.js', () => ({
  getConfig: () => ({ LOG_LEVEL: 'error' }),
}));
vi.mock('../../src/logger.js', () => ({
  getLogger: () => ({ info: () => {}, debug: () => {}, warn: () => {}, error: () => {} }),
}));

const mockFetchReplies = vi.fn();
const mockSendNotification = vi.fn();
vi.mock('../../src/reminders/telegram.js', () => ({
  fetchReplies: (...args: unknown[]) => mockFetchReplies(...args),
  sendNotification: (...args: unknown[]) => mockSendNotification(...args),
}));

const mockDeleteCalendarEvent = vi.fn();
vi.mock('../../src/calendar/service.js', () => ({
  deleteCalendarEvent: (...args: unknown[]) => mockDeleteCalendarEvent(...args),
}));

const mockClassifyFeedback = vi.fn();
vi.mock('../../src/extraction/feedback.js', () => ({
  classifyFeedback: (...args: unknown[]) => mockClassifyFeedback(...args),
}));

const mockHandleToddleReply = vi.fn();
vi.mock('../../src/toddle/feedback.js', () => ({
  handleToddleReply: (...args: unknown[]) => mockHandleToddleReply(...args),
}));

import { processFeedback } from '../../src/reminders/feedback.js';
import type { StateManager } from '../../src/state/manager.js';
import type { FeedbackTarget } from '../../src/types.js';

const eventTarget: FeedbackTarget = {
  kind: 'event',
  id: 196,
  title: 'Grade 7 Red Volleyball',
  date: '2026-11-05T17:00:00',
  calendarEventId: 'cal-196',
};

function makeStateManager(overrides: Record<string, unknown> = {}): StateManager {
  return {
    getAppState: vi.fn().mockReturnValue(null),
    setAppState: vi.fn(),
    findFeedbackTarget: vi.fn().mockReturnValue(eventTarget),
    findToddleMessage: vi.fn().mockReturnValue(null),
    dismiss: vi.fn(),
    saveFeedback: vi.fn(),
    saveExtractionRule: vi.fn(),
    ...overrides,
  } as unknown as StateManager;
}

const reply = { updateId: 10, text: 'my kid is not in grade 7', replyToMessageId: '387' };

describe('processFeedback', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockSendNotification.mockResolvedValue('1');
    mockDeleteCalendarEvent.mockResolvedValue(undefined);
  });

  it('starts from offset 0 when nothing has been handled yet', async () => {
    mockFetchReplies.mockResolvedValue([]);

    await processFeedback(makeStateManager());

    expect(mockFetchReplies).toHaveBeenCalledWith(0);
  });

  // A single dropped connection to Telegram must not fail the whole cycle (and page us).
  it('retries a transient failure to fetch replies', async () => {
    vi.useFakeTimers();
    mockFetchReplies
      .mockRejectedValueOnce(new TypeError('fetch failed: read ECONNRESET'))
      .mockResolvedValueOnce([]);

    const promise = processFeedback(makeStateManager());
    await vi.advanceTimersByTimeAsync(1000);
    await promise;

    expect(mockFetchReplies).toHaveBeenCalledTimes(2);
  });

  it('fails once fetching replies keeps failing', async () => {
    vi.useFakeTimers();
    mockFetchReplies.mockRejectedValue(new Error('Telegram getUpdates error 502'));

    const promise = processFeedback(makeStateManager());
    const assertion = expect(promise).rejects.toThrow('Telegram getUpdates error 502');
    await vi.advanceTimersByTimeAsync(21000);
    await assertion;
  });

  it('resumes from the stored offset', async () => {
    mockFetchReplies.mockResolvedValue([]);

    await processFeedback(makeStateManager({ getAppState: vi.fn().mockReturnValue('77') }));

    expect(mockFetchReplies).toHaveBeenCalledWith(77);
  });

  it('dismisses the item, deletes the calendar event and learns the rule', async () => {
    mockFetchReplies.mockResolvedValue([reply]);
    mockClassifyFeedback.mockResolvedValue({
      dismiss: true,
      rule: 'Child is in grade 6; skip other grades',
      reply: 'Removed it.',
    });
    const sm = makeStateManager();

    const handled = await processFeedback(sm);

    expect(handled).toBe(1);
    expect(mockDeleteCalendarEvent).toHaveBeenCalledWith('cal-196');
    expect(sm.dismiss).toHaveBeenCalledWith('event', 196);
    expect(sm.saveExtractionRule).toHaveBeenCalledWith('Child is in grade 6; skip other grades');
    expect(sm.saveFeedback).toHaveBeenCalledWith({
      updateId: 10,
      target: eventTarget,
      text: 'my kid is not in grade 7',
      dismissed: true,
      rule: 'Child is in grade 6; skip other grades',
    });
    expect(mockSendNotification).toHaveBeenCalledWith(
      'Removed it.\n📌 Learned: Child is in grade 6; skip other grades',
    );
    expect(sm.setAppState).toHaveBeenCalledWith('telegram_update_offset', '11');
  });

  it('records feedback without dismissing when the reply is only a note', async () => {
    mockFetchReplies.mockResolvedValue([{ ...reply, text: 'what time does it end?' }]);
    mockClassifyFeedback.mockResolvedValue({ dismiss: false, rule: null, reply: 'Noted.' });
    const sm = makeStateManager();

    await processFeedback(sm);

    expect(sm.dismiss).not.toHaveBeenCalled();
    expect(mockDeleteCalendarEvent).not.toHaveBeenCalled();
    expect(sm.saveExtractionRule).not.toHaveBeenCalled();
    expect(mockSendNotification).toHaveBeenCalledWith('Noted.');
  });

  it('dismisses an item that never got a calendar event', async () => {
    mockFetchReplies.mockResolvedValue([reply]);
    mockClassifyFeedback.mockResolvedValue({ dismiss: true, rule: null, reply: 'Removed it.' });
    const sm = makeStateManager({
      findFeedbackTarget: vi.fn().mockReturnValue({ ...eventTarget, calendarEventId: null }),
    });

    await processFeedback(sm);

    expect(mockDeleteCalendarEvent).not.toHaveBeenCalled();
    expect(sm.dismiss).toHaveBeenCalledWith('event', 196);
  });

  // Stopping the reminders is the part the parent feels, so it must survive a failed
  // calendar delete — and the confirmation must not claim the event was removed.
  it('still stops reminders when the calendar delete fails, and says so', async () => {
    mockFetchReplies.mockResolvedValue([reply]);
    mockClassifyFeedback.mockResolvedValue({ dismiss: true, rule: 'A rule', reply: 'Removed it.' });
    mockDeleteCalendarEvent.mockRejectedValue(new Error('403'));
    const sm = makeStateManager();

    const handled = await processFeedback(sm);

    expect(handled).toBe(1);
    expect(sm.dismiss).toHaveBeenCalledWith('event', 196);
    expect(sm.saveExtractionRule).toHaveBeenCalledWith('A rule');
    expect(mockSendNotification).toHaveBeenCalledWith(
      'Stopped reminders for "Grade 7 Red Volleyball", but could not remove it from the calendar.\n📌 Learned: A rule',
    );
  });

  it('leaves the item untouched when classification fails', async () => {
    mockFetchReplies.mockResolvedValue([reply]);
    mockClassifyFeedback.mockResolvedValue(null);
    const sm = makeStateManager();

    const handled = await processFeedback(sm);

    expect(handled).toBe(0);
    expect(sm.dismiss).not.toHaveBeenCalled();
    expect(mockDeleteCalendarEvent).not.toHaveBeenCalled();
    expect(sm.saveFeedback).not.toHaveBeenCalled();
    expect(mockSendNotification).toHaveBeenCalledWith(
      'I could not read that one — "Grade 7 Red Volleyball" is unchanged. Try again in different words.',
    );
    expect(sm.setAppState).toHaveBeenCalledWith('telegram_update_offset', '11');
  });

  it('sends a hint for a message that is not a reply, without classifying it', async () => {
    mockFetchReplies.mockResolvedValue([{ updateId: 10, text: 'hello', replyToMessageId: null }]);
    const sm = makeStateManager();

    await processFeedback(sm);

    expect(mockClassifyFeedback).not.toHaveBeenCalled();
    expect(mockSendNotification).toHaveBeenCalledWith(expect.stringContaining('Reply directly'));
    expect(sm.setAppState).toHaveBeenCalledWith('telegram_update_offset', '11');
  });

  it('sends a hint when the reply does not match a reminder kid-cal sent', async () => {
    mockFetchReplies.mockResolvedValue([reply]);
    const sm = makeStateManager({ findFeedbackTarget: vi.fn().mockReturnValue(null) });

    await processFeedback(sm);

    expect(mockClassifyFeedback).not.toHaveBeenCalled();
    expect(mockSendNotification).toHaveBeenCalledWith(
      expect.stringContaining('could not match that message'),
    );
  });

  it('skips textless updates silently but advances past them', async () => {
    mockFetchReplies.mockResolvedValue([{ updateId: 10, text: '', replyToMessageId: null }]);
    const sm = makeStateManager();

    await processFeedback(sm);

    expect(mockSendNotification).not.toHaveBeenCalled();
    expect(mockClassifyFeedback).not.toHaveBeenCalled();
    expect(sm.setAppState).toHaveBeenCalledWith('telegram_update_offset', '11');
  });

  // One poisonous reply must not wedge the queue or block the ones behind it.
  it('advances past a reply that throws and keeps handling the rest', async () => {
    mockFetchReplies.mockResolvedValue([
      reply,
      { updateId: 11, text: 'already done', replyToMessageId: '388' },
    ]);
    mockClassifyFeedback
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ dismiss: true, rule: null, reply: 'Done.' });
    const sm = makeStateManager();

    const handled = await processFeedback(sm);

    expect(handled).toBe(1);
    expect(sm.setAppState).toHaveBeenNthCalledWith(1, 'telegram_update_offset', '11');
    expect(sm.setAppState).toHaveBeenNthCalledWith(2, 'telegram_update_offset', '12');
  });

  describe('replies to a Toddle digest', () => {
    const digest = { type: 'digest' as const, numbers: new Map([[1, 'a1']]) };

    it('go to the Toddle handler, not the reminder path, and are logged', async () => {
      mockFetchReplies.mockResolvedValue([{ ...reply, text: '1 is done', replyToMessageId: '500' }]);
      mockHandleToddleReply.mockResolvedValue({ dismissed: true, rule: null });
      const sm = makeStateManager({ findToddleMessage: vi.fn().mockReturnValue(digest) });

      const handled = await processFeedback(sm);

      expect(handled).toBe(1);
      expect(mockHandleToddleReply).toHaveBeenCalledWith(sm, '1 is done', digest);
      expect(sm.findFeedbackTarget).not.toHaveBeenCalled();
      expect(mockClassifyFeedback).not.toHaveBeenCalled();
      expect(sm.saveExtractionRule).not.toHaveBeenCalled();
      expect(sm.saveFeedback).toHaveBeenCalledWith({
        updateId: 10, target: null, text: '1 is done', dismissed: true, rule: null,
      });
      expect(sm.setAppState).toHaveBeenCalledWith('telegram_update_offset', '11');
    });

    it('leave ordinary reminder replies on the existing path', async () => {
      mockFetchReplies.mockResolvedValue([reply]);
      mockClassifyFeedback.mockResolvedValue({ dismiss: false, rule: null, reply: 'Noted.' });

      await processFeedback(makeStateManager());

      expect(mockHandleToddleReply).not.toHaveBeenCalled();
      expect(mockClassifyFeedback).toHaveBeenCalled();
    });

    it('still advance the offset when the Toddle handler throws', async () => {
      mockFetchReplies.mockResolvedValue([{ ...reply, replyToMessageId: '500' }]);
      mockHandleToddleReply.mockRejectedValue(new Error('boom'));
      const sm = makeStateManager({ findToddleMessage: vi.fn().mockReturnValue(digest) });

      await processFeedback(sm);

      expect(sm.setAppState).toHaveBeenCalledWith('telegram_update_offset', '11');
    });
  });
});
