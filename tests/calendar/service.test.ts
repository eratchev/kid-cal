import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/config.js', () => ({
  getConfig: () => ({
    GOOGLE_CALENDAR_ID: 'test-calendar-id',
    TIMEZONE: 'America/New_York',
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

const mockEventsList = vi.fn();
const mockEventsInsert = vi.fn();
const mockEventsDelete = vi.fn();

vi.mock('../../src/calendar/auth.js', () => ({
  getCalendarClient: () => ({
    events: {
      list: mockEventsList,
      insert: mockEventsInsert,
      delete: mockEventsDelete,
      update: vi.fn(),
    },
  }),
}));

import { createCalendarEvent, createActionItemReminder, deleteCalendarEvent } from '../../src/calendar/service.js';
import type { ExtractedEvent, ExtractedActionItem } from '../../src/types.js';

function makeEvent(overrides: Partial<ExtractedEvent> = {}): ExtractedEvent {
  return {
    title: 'Field Trip',
    description: 'Zoo visit',
    startDate: '2025-04-15T09:00:00',
    endDate: '2025-04-15T14:00:00',
    allDay: false,
    location: 'City Zoo',
    sourceEmailId: 'email-1',
    sourceEmailSubject: 'Field Trip Permission',
    ...overrides,
  };
}

function makeActionItem(overrides: Partial<ExtractedActionItem> = {}): ExtractedActionItem {
  return {
    title: 'Permission Slip',
    description: 'Sign and return',
    deadline: '2025-04-10',
    priority: 'high',
    sourceEmailId: 'email-1',
    sourceEmailSubject: 'Permission Slip Due',
    ...overrides,
  };
}

describe('createCalendarEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('inserts new event and returns id', async () => {
    mockEventsList.mockResolvedValue({ data: { items: [] } });
    mockEventsInsert.mockResolvedValue({ data: { id: 'cal-event-123' } });

    const id = await createCalendarEvent(makeEvent());
    expect(id).toBe('cal-event-123');
    expect(mockEventsInsert).toHaveBeenCalled();
  });

  it('returns existing event id when found by iCalUID', async () => {
    mockEventsList.mockResolvedValue({
      data: { items: [{ id: 'existing-id' }] },
    });

    const id = await createCalendarEvent(makeEvent());
    expect(id).toBe('existing-id');
    expect(mockEventsInsert).not.toHaveBeenCalled();
  });

  it('uses date (not dateTime) for all-day events', async () => {
    mockEventsList.mockResolvedValue({ data: { items: [] } });
    mockEventsInsert.mockResolvedValue({ data: { id: 'allday-id' } });

    await createCalendarEvent(makeEvent({ allDay: true, startDate: '2025-04-15T00:00:00', endDate: null }));

    const insertCall = mockEventsInsert.mock.calls[0][0];
    expect(insertCall.requestBody.start).toEqual({ date: '2025-04-15' });
    expect(insertCall.requestBody.end.date).toBeDefined();
    // Should not have dateTime
    expect(insertCall.requestBody.start.dateTime).toBeUndefined();
  });

  it('all-day event with explicit end date uses end date', async () => {
    mockEventsList.mockResolvedValue({ data: { items: [] } });
    mockEventsInsert.mockResolvedValue({ data: { id: 'allday-end-id' } });

    await createCalendarEvent(makeEvent({
      allDay: true,
      startDate: '2025-04-15T00:00:00',
      endDate: '2025-04-17T00:00:00',
    }));

    const insertCall = mockEventsInsert.mock.calls[0][0];
    expect(insertCall.requestBody.start).toEqual({ date: '2025-04-15' });
    expect(insertCall.requestBody.end).toEqual({ date: '2025-04-17' });
  });

  it('timed event without end date defaults to 1 hour', async () => {
    mockEventsList.mockResolvedValue({ data: { items: [] } });
    mockEventsInsert.mockResolvedValue({ data: { id: 'no-end-id' } });

    await createCalendarEvent(makeEvent({
      allDay: false,
      startDate: '2025-04-15T09:00:00',
      endDate: null,
    }));

    const insertCall = mockEventsInsert.mock.calls[0][0];
    expect(insertCall.requestBody.start.dateTime).toBe('2025-04-15T09:00:00');
    expect(insertCall.requestBody.end).toEqual({
      dateTime: '2025-04-15T10:00:00',
      timeZone: 'America/New_York',
    });
  });

  it('throws when API returns no id', async () => {
    mockEventsList.mockResolvedValue({ data: { items: [] } });
    mockEventsInsert.mockResolvedValue({ data: { id: undefined } });

    await expect(createCalendarEvent(makeEvent())).rejects.toThrow('returned no event ID');
  });

  it('generates deterministic iCalUID for same inputs', async () => {
    mockEventsList.mockResolvedValue({ data: { items: [] } });
    mockEventsInsert.mockResolvedValue({ data: { id: 'id1' } });

    await createCalendarEvent(makeEvent());
    const firstUID = mockEventsList.mock.calls[0][0].iCalUID;

    vi.clearAllMocks();
    mockEventsList.mockResolvedValue({ data: { items: [] } });
    mockEventsInsert.mockResolvedValue({ data: { id: 'id2' } });

    await createCalendarEvent(makeEvent());
    const secondUID = mockEventsList.mock.calls[0][0].iCalUID;

    expect(firstUID).toBe(secondUID);
  });
});

describe('createActionItemReminder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates todo with priority emoji', async () => {
    mockEventsList.mockResolvedValue({ data: { items: [] } });
    mockEventsInsert.mockResolvedValue({ data: { id: 'action-id' } });

    const id = await createActionItemReminder(makeActionItem({ priority: 'high' }));
    expect(id).toBe('action-id');

    const insertCall = mockEventsInsert.mock.calls[0][0];
    expect(insertCall.requestBody.summary).toContain('🔴');
    expect(insertCall.requestBody.summary).toContain('TODO:');
  });

  it('returns null for no-deadline items', async () => {
    const id = await createActionItemReminder(makeActionItem({ deadline: null }));
    expect(id).toBeNull();
    expect(mockEventsInsert).not.toHaveBeenCalled();
  });

  it('throws when API returns no id', async () => {
    mockEventsList.mockResolvedValue({ data: { items: [] } });
    mockEventsInsert.mockResolvedValue({ data: { id: undefined } });

    await expect(createActionItemReminder(makeActionItem())).rejects.toThrow('returned no event ID');
  });

  it('returns existing id when action item already exists', async () => {
    mockEventsList.mockResolvedValue({
      data: { items: [{ id: 'existing-action-id' }] },
    });

    const id = await createActionItemReminder(makeActionItem());
    expect(id).toBe('existing-action-id');
    expect(mockEventsInsert).not.toHaveBeenCalled();
  });

  it('uses medium priority emoji', async () => {
    mockEventsList.mockResolvedValue({ data: { items: [] } });
    mockEventsInsert.mockResolvedValue({ data: { id: 'med-id' } });

    await createActionItemReminder(makeActionItem({ priority: 'medium' }));

    const insertCall = mockEventsInsert.mock.calls[0][0];
    expect(insertCall.requestBody.summary).toContain('🟡');
  });

  it('uses low priority emoji', async () => {
    mockEventsList.mockResolvedValue({ data: { items: [] } });
    mockEventsInsert.mockResolvedValue({ data: { id: 'low-id' } });

    await createActionItemReminder(makeActionItem({ priority: 'low' }));

    const insertCall = mockEventsInsert.mock.calls[0][0];
    expect(insertCall.requestBody.summary).toContain('🟢');
  });
});

describe('deleteCalendarEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('deletes the event from the configured calendar', async () => {
    mockEventsDelete.mockResolvedValue({});

    await deleteCalendarEvent('cal-196');

    expect(mockEventsDelete).toHaveBeenCalledWith({
      calendarId: 'test-calendar-id',
      eventId: 'cal-196',
    });
  });

  // An event the parent already deleted by hand must not block the dismissal that
  // asked for it.
  it.each([404, 410])('treats a %i from Google as already deleted', async (status) => {
    mockEventsDelete.mockRejectedValue(Object.assign(new Error('gone'), { status }));

    await expect(deleteCalendarEvent('cal-196')).resolves.toBeUndefined();
  });

  it('treats a 404 reported as a code rather than a status as already deleted', async () => {
    mockEventsDelete.mockRejectedValue(Object.assign(new Error('gone'), { code: 404 }));

    await expect(deleteCalendarEvent('cal-196')).resolves.toBeUndefined();
  });

  it('propagates any other failure', async () => {
    mockEventsDelete.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }));

    await expect(deleteCalendarEvent('cal-196')).rejects.toThrow('forbidden');
  });
});

// The host's timezone must not leak into calendar dates. Adding a day with local setDate()
// to a UTC-parsed date gave a zero-length all-day event on a spring-forward day under
// America/New_York, and a timed event's default end was computed in host time.
describe('calendar dates do not depend on the host timezone', () => {
  const originalTz = process.env.TZ;

  function useHostTimezone(tz: string): void {
    process.env.TZ = tz;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockEventsList.mockResolvedValue({ data: { items: [] } });
    mockEventsInsert.mockResolvedValue({ data: { id: 'cal-id' } });
  });

  afterEach(() => {
    if (originalTz === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = originalTz;
    }
  });

  it.each(['America/New_York', 'Pacific/Auckland', 'UTC'])(
    'an all-day event on a DST change day ends the next day (host %s)',
    async (tz) => {
      useHostTimezone(tz);

      await createCalendarEvent(makeEvent({ allDay: true, startDate: '2026-03-08', endDate: null }));

      const insertCall = mockEventsInsert.mock.calls[0][0];
      expect(insertCall.requestBody.start).toEqual({ date: '2026-03-08' });
      expect(insertCall.requestBody.end).toEqual({ date: '2026-03-09' });
    },
  );

  it.each(['America/New_York', 'Pacific/Auckland', 'UTC'])(
    'an action item due on a DST change day ends the next day (host %s)',
    async (tz) => {
      useHostTimezone(tz);

      await createActionItemReminder(makeActionItem({ deadline: '2026-03-08' }));

      const insertCall = mockEventsInsert.mock.calls[0][0];
      expect(insertCall.requestBody.start).toEqual({ date: '2026-03-08' });
      expect(insertCall.requestBody.end).toEqual({ date: '2026-03-09' });
    },
  );

  it('an all-day event at the end of a month ends on the 1st of the next', async () => {
    useHostTimezone('America/New_York');

    await createCalendarEvent(makeEvent({ allDay: true, startDate: '2026-02-28T00:00:00', endDate: null }));

    expect(mockEventsInsert.mock.calls[0][0].requestBody.end).toEqual({ date: '2026-03-01' });
  });

  it('a timed event without an end defaults to one hour in the school timezone (host UTC)', async () => {
    useHostTimezone('UTC');

    await createCalendarEvent(makeEvent({ startDate: '2025-04-15T09:00:00', endDate: null }));

    expect(mockEventsInsert.mock.calls[0][0].requestBody.end).toEqual({
      dateTime: '2025-04-15T10:00:00',
      timeZone: 'America/New_York',
    });
  });

  it('a timed event starting just before spring-forward lasts one real hour', async () => {
    useHostTimezone('UTC');

    await createCalendarEvent(makeEvent({ startDate: '2026-03-08T01:30:00', endDate: null }));

    // 01:30 EST + 1h = 03:30 EDT; the 02:00-03:00 wall-clock hour does not exist that night.
    expect(mockEventsInsert.mock.calls[0][0].requestBody.end.dateTime).toBe('2026-03-08T03:30:00');
  });
});
