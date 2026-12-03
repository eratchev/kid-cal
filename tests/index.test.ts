import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/config.js', () => ({
  getConfig: () => ({
    POLL_INTERVAL_MINUTES: 5,
    TIMEZONE: 'America/New_York',
    LOG_LEVEL: 'error',
  }),
}));
vi.mock('../src/logger.js', () => ({
  getLogger: () => ({
    info: () => {},
    debug: () => {},
    warn: () => {},
    error: () => {},
  }),
}));

// Mock all external services
const mockParseEmail = vi.fn();
vi.mock('../src/email/parser.js', () => ({
  parseEmail: (...args: unknown[]) => mockParseEmail(...args),
}));

const mockIsSchoolEmail = vi.fn();
vi.mock('../src/email/filter.js', () => ({
  isSchoolEmail: (...args: unknown[]) => mockIsSchoolEmail(...args),
  isBlockedSubject: () => false,
}));

const mockExtractFromEmail = vi.fn();
vi.mock('../src/extraction/extractor.js', () => ({
  extractFromEmail: (...args: unknown[]) => mockExtractFromEmail(...args),
}));

const mockFindDuplicate = vi.fn();
vi.mock('../src/extraction/dedup.js', () => ({
  findDuplicate: (...args: unknown[]) => mockFindDuplicate(...args),
}));

const mockCreateCalendarEvent = vi.fn();
const mockCreateActionItemReminder = vi.fn();
vi.mock('../src/calendar/service.js', () => ({
  createCalendarEvent: (...args: unknown[]) => mockCreateCalendarEvent(...args),
  createActionItemReminder: (...args: unknown[]) => mockCreateActionItemReminder(...args),
}));

const mockCheckAndSendReminders = vi.fn();
vi.mock('../src/reminders/scheduler.js', () => ({
  checkAndSendReminders: (...args: unknown[]) => mockCheckAndSendReminders(...args),
}));

const mockSendNotification = vi.fn();
vi.mock('../src/reminders/telegram.js', () => ({
  sendNotification: (...args: unknown[]) => mockSendNotification(...args),
}));

const mockCloseDatabase = vi.fn();
vi.mock('../src/state/database.js', () => ({
  getDatabase: vi.fn(),
  closeDatabase: () => mockCloseDatabase(),
  initializeSchema: vi.fn(),
}));
vi.mock('../src/state/migrations.js', () => ({
  runMigrations: vi.fn(),
}));

import { processEmails, clearSkippedNonSchoolIds, shutdown, resetShutdownState } from '../src/index.js';
import type { EmailPoller } from '../src/email/poller.js';
import type { StateManager } from '../src/state/manager.js';

function makePoller(overrides: Partial<EmailPoller> = {}): EmailPoller {
  return {
    connect: vi.fn(),
    fetchUnseen: vi.fn().mockResolvedValue([]),
    disconnect: vi.fn(),
    isConnected: vi.fn().mockReturnValue(true),
    ...overrides,
  } as unknown as EmailPoller;
}

function makeStateManager(overrides: Record<string, unknown> = {}): StateManager {
  return {
    isProcessed: vi.fn().mockReturnValue(false),
    saveProcessedEmail: vi.fn(),
    saveEvent: vi.fn().mockReturnValue({ id: 1 }),
    saveActionItem: vi.fn().mockReturnValue({ id: 1 }),
    updateEventCalendarId: vi.fn(),
    updateActionItemCalendarId: vi.fn(),
    getEventsOnDate: vi.fn().mockReturnValue([]),
    getActionItemsOnDate: vi.fn().mockReturnValue([]),
    getExtractionRules: vi.fn().mockReturnValue([]),
    ...overrides,
  } as unknown as StateManager;
}

const rawEmail = {
  uid: 1,
  messageId: 'msg-1',
  envelope: {
    from: [{ name: 'Teacher', address: 'teacher@school.org' }],
    subject: 'Field Trip',
    date: new Date('2025-04-01'),
  },
  source: Buffer.from('email source'),
};

const parsedEmail = {
  messageId: 'msg-1',
  from: 'teacher@school.org',
  fromDomain: 'school.org',
  subject: 'Field Trip',
  date: new Date('2025-04-01'),
  textBody: 'Field trip text',
  htmlBody: '',
  cleanText: 'Field trip text',
};

const extraction = {
  events: [
    {
      title: 'Field Trip',
      description: 'Zoo visit',
      startDate: '2025-04-15T09:00:00',
      endDate: null,
      allDay: false,
      location: 'Zoo',
      sourceEmailId: 'msg-1',
      sourceEmailSubject: 'School Newsletter',
    },
  ],
  actionItems: [
    {
      title: 'Permission Slip',
      description: 'Sign and return',
      deadline: '2025-04-10',
      priority: 'high' as const,
      sourceEmailId: 'msg-1',
      sourceEmailSubject: 'School Newsletter',
    },
  ],
  summary: 'Field trip to zoo.',
};

describe('processEmails', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSkippedNonSchoolIds();
    mockFindDuplicate.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('full pipeline: poll → parse → filter → extract → save → calendar', async () => {
    const poller = makePoller({
      fetchUnseen: vi.fn().mockResolvedValue([rawEmail]),
    });
    const sm = makeStateManager();

    mockParseEmail.mockResolvedValue(parsedEmail);
    mockIsSchoolEmail.mockReturnValue(true);
    mockExtractFromEmail.mockResolvedValue(extraction);
    mockCreateCalendarEvent.mockResolvedValue('cal-id-1');
    mockCreateActionItemReminder.mockResolvedValue('cal-id-2');

    const failed = await processEmails(poller, sm);

    expect(failed).toBe(0);
    expect(mockParseEmail).toHaveBeenCalled();
    expect(mockIsSchoolEmail).toHaveBeenCalledWith(parsedEmail);
    expect(mockExtractFromEmail).toHaveBeenCalledWith(parsedEmail, []);
    expect(sm.saveProcessedEmail).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'msg-1',
      status: 'success',
    }));
    expect(sm.saveEvent).toHaveBeenCalled();
    expect(mockCreateCalendarEvent).toHaveBeenCalled();
    expect(sm.updateEventCalendarId).toHaveBeenCalledWith(1, 'cal-id-1');
    expect(sm.saveActionItem).toHaveBeenCalled();
    expect(mockCreateActionItemReminder).toHaveBeenCalled();
    expect(sm.updateActionItemCalendarId).toHaveBeenCalledWith(1, 'cal-id-2');
  });

  it('skips already-processed emails', async () => {
    const poller = makePoller({
      fetchUnseen: vi.fn().mockResolvedValue([rawEmail]),
    });
    const sm = makeStateManager({
      isProcessed: vi.fn().mockReturnValue(true),
    });

    mockParseEmail.mockResolvedValue(parsedEmail);

    await processEmails(poller, sm);

    expect(mockIsSchoolEmail).not.toHaveBeenCalled();
    expect(mockExtractFromEmail).not.toHaveBeenCalled();
  });

  it('skips non-school emails without marking them as read', async () => {
    const poller = makePoller({
      fetchUnseen: vi.fn().mockResolvedValue([rawEmail]),
    });
    const sm = makeStateManager();

    mockParseEmail.mockResolvedValue(parsedEmail);
    mockIsSchoolEmail.mockReturnValue(false);

    await processEmails(poller, sm);

    expect(mockExtractFromEmail).not.toHaveBeenCalled();
  });

  it('sends SMS alert on extraction failure', async () => {
    const poller = makePoller({
      fetchUnseen: vi.fn().mockResolvedValue([rawEmail]),
    });
    const sm = makeStateManager();

    mockParseEmail.mockResolvedValue(parsedEmail);
    mockIsSchoolEmail.mockReturnValue(true);
    mockExtractFromEmail.mockResolvedValue({
      events: [],
      actionItems: [],
      summary: '',
      extractionFailed: true,
    });

    const failed = await processEmails(poller, sm);

    expect(failed).toBe(1);
    expect(sm.saveProcessedEmail).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      errorMessage: 'Claude extraction returned no parsed output',
    }));
    expect(mockSendNotification).toHaveBeenCalledWith(expect.stringContaining('Failed to extract'));
  });

  // An IMAP session left open between cycles is dropped by the server while idle, and
  // imapflow then throws from its socket handler. Each cycle opens and closes its own session.
  it('disconnects from IMAP once the emails are processed', async () => {
    const poller = makePoller();

    await processEmails(poller, makeStateManager());

    expect(poller.disconnect).toHaveBeenCalledTimes(1);
  });

  it('disconnects from IMAP when fetching fails', async () => {
    vi.useFakeTimers();
    const poller = makePoller({
      fetchUnseen: vi.fn().mockRejectedValue(new Error('socket closed')),
    });

    const promise = processEmails(poller, makeStateManager());
    const assertion = expect(promise).rejects.toThrow('socket closed');
    await vi.advanceTimersByTimeAsync(50000);
    await assertion;

    expect(poller.disconnect).toHaveBeenCalledTimes(1);
  });

  it('does not fail the cycle when the IMAP logout fails', async () => {
    const poller = makePoller({
      fetchUnseen: vi.fn().mockResolvedValue([]),
      disconnect: vi.fn().mockRejectedValue(new Error('connection not available')),
    });

    await expect(processEmails(poller, makeStateManager())).resolves.toBe(0);
  });

  it('connects when not connected', async () => {
    const poller = makePoller({
      isConnected: vi.fn().mockReturnValue(false),
    });
    const sm = makeStateManager();

    await processEmails(poller, sm);

    expect(poller.connect).toHaveBeenCalled();
  });

  it('continues when calendar event creation fails', async () => {
    vi.useFakeTimers();

    const poller = makePoller({
      fetchUnseen: vi.fn().mockResolvedValue([rawEmail]),
    });
    const sm = makeStateManager();

    mockParseEmail.mockResolvedValue(parsedEmail);
    mockIsSchoolEmail.mockReturnValue(true);
    mockExtractFromEmail.mockResolvedValue(extraction);
    mockCreateCalendarEvent.mockRejectedValue(new Error('Google API error'));
    mockCreateActionItemReminder.mockResolvedValue('cal-id-2');

    const promise = processEmails(poller, sm);
    // Advance past all retry delays (1s + 4s + 16s = 21s) x2 for event + action item
    await vi.advanceTimersByTimeAsync(50000);
    await promise;

    // Event was saved to DB even though calendar creation failed
    expect(sm.saveEvent).toHaveBeenCalled();
    expect(sm.updateEventCalendarId).not.toHaveBeenCalled();
    // Action item still processed
    expect(sm.saveActionItem).toHaveBeenCalled();
  });

  it('records failure when parse throws', async () => {
    const poller = makePoller({
      fetchUnseen: vi.fn().mockResolvedValue([rawEmail]),
    });
    const sm = makeStateManager();

    mockParseEmail.mockRejectedValue(new Error('parse error'));

    const failed = await processEmails(poller, sm);

    expect(failed).toBe(1);
    expect(sm.saveProcessedEmail).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      errorMessage: 'parse error',
    }));
  });

  it('handles action item calendar failure gracefully', async () => {
    vi.useFakeTimers();

    const poller = makePoller({
      fetchUnseen: vi.fn().mockResolvedValue([rawEmail]),
    });
    const sm = makeStateManager();

    mockParseEmail.mockResolvedValue(parsedEmail);
    mockIsSchoolEmail.mockReturnValue(true);
    mockExtractFromEmail.mockResolvedValue(extraction);
    mockCreateCalendarEvent.mockResolvedValue('cal-id-1');
    mockCreateActionItemReminder.mockRejectedValue(new Error('Calendar error'));

    const promise = processEmails(poller, sm);
    await vi.advanceTimersByTimeAsync(50000);
    await promise;

    expect(sm.saveActionItem).toHaveBeenCalled();
    expect(sm.updateActionItemCalendarId).not.toHaveBeenCalled();
  });

  it('feeds learned extraction rules into the extractor', async () => {
    const poller = makePoller({ fetchUnseen: vi.fn().mockResolvedValue([rawEmail]) });
    const sm = makeStateManager({
      getExtractionRules: vi.fn().mockReturnValue(['Skip grade 7 events']),
    });

    mockParseEmail.mockResolvedValue(parsedEmail);
    mockIsSchoolEmail.mockReturnValue(true);
    mockExtractFromEmail.mockResolvedValue(extraction);
    mockCreateCalendarEvent.mockResolvedValue('cal-id-1');
    mockCreateActionItemReminder.mockResolvedValue('cal-id-2');

    await processEmails(poller, sm);

    expect(mockExtractFromEmail).toHaveBeenCalledWith(parsedEmail, ['Skip grade 7 events']);
  });

  it('skips duplicate events', async () => {
    const poller = makePoller({
      fetchUnseen: vi.fn().mockResolvedValue([rawEmail]),
    });
    const sm = makeStateManager();
    mockFindDuplicate.mockImplementation(async (incoming: { title: string }) =>
      incoming.title === 'Field Trip' ? { id: 99, title: 'Field Trip' } : null,
    );

    mockParseEmail.mockResolvedValue(parsedEmail);
    mockIsSchoolEmail.mockReturnValue(true);
    mockExtractFromEmail.mockResolvedValue(extraction);
    mockCreateActionItemReminder.mockResolvedValue('cal-id-2');

    await processEmails(poller, sm);

    expect(sm.saveEvent).not.toHaveBeenCalled();
    expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
    // Action items still processed
    expect(sm.saveActionItem).toHaveBeenCalled();
  });

  it('skips duplicate action items', async () => {
    const poller = makePoller({
      fetchUnseen: vi.fn().mockResolvedValue([rawEmail]),
    });
    const sm = makeStateManager();
    mockFindDuplicate.mockImplementation(async (incoming: { title: string }) =>
      incoming.title === 'Permission Slip' ? { id: 99, title: 'Permission Slip' } : null,
    );

    mockParseEmail.mockResolvedValue(parsedEmail);
    mockIsSchoolEmail.mockReturnValue(true);
    mockExtractFromEmail.mockResolvedValue(extraction);
    mockCreateCalendarEvent.mockResolvedValue('cal-id-1');

    await processEmails(poller, sm);

    expect(sm.saveActionItem).not.toHaveBeenCalled();
    expect(mockCreateActionItemReminder).not.toHaveBeenCalled();
    // Events still processed
    expect(sm.saveEvent).toHaveBeenCalled();
  });

  it('handles action item with null calendar id (no deadline)', async () => {
    const poller = makePoller({
      fetchUnseen: vi.fn().mockResolvedValue([rawEmail]),
    });
    const sm = makeStateManager();

    mockParseEmail.mockResolvedValue(parsedEmail);
    mockIsSchoolEmail.mockReturnValue(true);
    mockExtractFromEmail.mockResolvedValue(extraction);
    mockCreateCalendarEvent.mockResolvedValue('cal-id-1');
    mockCreateActionItemReminder.mockResolvedValue(null); // no deadline

    await processEmails(poller, sm);

    expect(sm.updateActionItemCalendarId).not.toHaveBeenCalled();
  });
});

describe('shutdown', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetShutdownState();
  });

  it('disconnects IMAP and closes the database', async () => {
    const poller = makePoller();

    await shutdown(poller, 'SIGTERM');

    expect(poller.disconnect).toHaveBeenCalled();
    expect(mockCloseDatabase).toHaveBeenCalled();
  });

  // Regression: a SIGTERM against an already-dead IMAP socket made logout() throw.
  // The rejection escaped the signal handler, so the process exited 1 with the DB
  // still open (leaving an un-checkpointed WAL) and launchd restarted it.
  it('still closes the database when IMAP disconnect throws', async () => {
    const poller = makePoller({
      disconnect: vi.fn().mockRejectedValue(new Error('Connection not available')),
    });

    await expect(shutdown(poller, 'SIGTERM')).resolves.toBeUndefined();
    expect(mockCloseDatabase).toHaveBeenCalled();
  });

  it('does not reject when closing the database throws', async () => {
    const poller = makePoller();
    mockCloseDatabase.mockImplementationOnce(() => {
      throw new Error('db close failed');
    });

    await expect(shutdown(poller, 'SIGINT')).resolves.toBeUndefined();
  });

  it('is idempotent when a second signal arrives mid-shutdown', async () => {
    const poller = makePoller();

    await Promise.all([shutdown(poller, 'SIGTERM'), shutdown(poller, 'SIGINT')]);

    expect(poller.disconnect).toHaveBeenCalledTimes(1);
    expect(mockCloseDatabase).toHaveBeenCalledTimes(1);
  });
});
