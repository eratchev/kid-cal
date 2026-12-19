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

const mockProcessFeedback = vi.fn();
vi.mock('../src/reminders/feedback.js', () => ({
  processFeedback: (...args: unknown[]) => mockProcessFeedback(...args),
}));

vi.mock('../src/extraction/model.js', () => ({
  checkModelAvailable: async () => null,
}));

const mockRunToddleDigest = vi.fn();
vi.mock('../src/toddle/runner.js', () => ({
  runToddleDigest: (...args: unknown[]) => mockRunToddleDigest(...args),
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

import Database from 'better-sqlite3';
import { processEmails, clearSkippedNonSchoolIds, shutdown, resetShutdownState, runCycle } from '../src/index.js';
import type { CycleContext } from '../src/index.js';
import type { EmailPoller } from '../src/email/poller.js';
import { StateManager, MAX_EMAIL_ATTEMPTS } from '../src/state/manager.js';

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
    saveProcessedEmail: vi.fn().mockReturnValue(1),
    transaction: vi.fn((fn: () => unknown) => fn()),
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

  it('does not re-parse a non-school email it has already seen', async () => {
    const poller = makePoller({ fetchUnseen: vi.fn().mockResolvedValue([rawEmail]) });
    mockParseEmail.mockResolvedValue(parsedEmail);
    mockIsSchoolEmail.mockReturnValue(false);

    await processEmails(poller, makeStateManager());
    await processEmails(poller, makeStateManager());

    expect(mockParseEmail).toHaveBeenCalledTimes(1);
  });

  // The cache would otherwise grow for the life of the process. Only emails still unseen in
  // the inbox can come back, so anything that has left the unseen set is forgotten.
  it('forgets skipped emails once they are no longer unseen', async () => {
    const fetchUnseen = vi.fn()
      .mockResolvedValueOnce([rawEmail])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([rawEmail]);
    const poller = makePoller({ fetchUnseen });
    mockParseEmail.mockResolvedValue(parsedEmail);
    mockIsSchoolEmail.mockReturnValue(false);

    for (let cycle = 0; cycle < 3; cycle++) {
      await processEmails(poller, makeStateManager());
    }

    expect(mockParseEmail).toHaveBeenCalledTimes(2);
  });

  it('caches a skipped email under the id it is looked up by', async () => {
    const poller = makePoller({ fetchUnseen: vi.fn().mockResolvedValue([rawEmail]) });
    mockParseEmail.mockResolvedValue({ ...parsedEmail, messageId: '<parsed-id@school.org>' });
    mockIsSchoolEmail.mockReturnValue(false);

    await processEmails(poller, makeStateManager());
    await processEmails(poller, makeStateManager());

    expect(mockParseEmail).toHaveBeenCalledTimes(1);
  });

  const failedExtraction = {
    events: [],
    actionItems: [],
    summary: '',
    extractionFailed: true,
  };

  it('records a failed extraction for retry without alerting', async () => {
    const poller = makePoller({
      fetchUnseen: vi.fn().mockResolvedValue([rawEmail]),
    });
    const sm = makeStateManager();

    mockParseEmail.mockResolvedValue(parsedEmail);
    mockIsSchoolEmail.mockReturnValue(true);
    mockExtractFromEmail.mockResolvedValue(failedExtraction);

    const failed = await processEmails(poller, sm);

    expect(failed).toBe(1);
    expect(sm.saveProcessedEmail).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      errorMessage: 'Claude extraction returned no parsed output',
    }));
    expect(mockSendNotification).not.toHaveBeenCalled();
  });

  it('alerts when an extraction fails on its last allowed attempt', async () => {
    const poller = makePoller({
      fetchUnseen: vi.fn().mockResolvedValue([rawEmail]),
    });
    const sm = makeStateManager({
      saveProcessedEmail: vi.fn().mockReturnValue(MAX_EMAIL_ATTEMPTS),
    });

    mockParseEmail.mockResolvedValue(parsedEmail);
    mockIsSchoolEmail.mockReturnValue(true);
    mockExtractFromEmail.mockResolvedValue(failedExtraction);

    await processEmails(poller, sm);

    expect(mockSendNotification).toHaveBeenCalledWith(expect.stringContaining('Giving up'));
    expect(mockSendNotification).toHaveBeenCalledWith(expect.stringContaining('Field Trip'));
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

  it('alerts when an email throws on its last allowed attempt', async () => {
    const poller = makePoller({
      fetchUnseen: vi.fn().mockResolvedValue([rawEmail]),
    });
    const sm = makeStateManager({
      saveProcessedEmail: vi.fn().mockReturnValue(MAX_EMAIL_ATTEMPTS),
    });

    mockParseEmail.mockRejectedValue(new Error('parse error'));

    await processEmails(poller, sm);

    expect(mockSendNotification).toHaveBeenCalledWith(expect.stringContaining('Giving up'));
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

// Runs the pipeline against a real database, so the atomicity of the email record and its
// items is checked against SQLite rather than against a mock's idea of a transaction.
describe('processEmails persistence', () => {
  let db: Database.Database;
  let sm: StateManager;

  beforeEach(async () => {
    vi.clearAllMocks();
    clearSkippedNonSchoolIds();
    mockFindDuplicate.mockResolvedValue(null);
    mockParseEmail.mockResolvedValue(parsedEmail);
    mockIsSchoolEmail.mockReturnValue(true);
    mockExtractFromEmail.mockResolvedValue(extraction);
    mockCreateCalendarEvent.mockResolvedValue('cal-id-1');
    mockCreateActionItemReminder.mockResolvedValue('cal-id-2');

    const { initializeSchema } = await vi.importActual<typeof import('../src/state/database.js')>(
      '../src/state/database.js',
    );
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    initializeSchema(db);
    sm = new StateManager(db);
  });

  afterEach(() => {
    db.close();
  });

  function count(table: string): number {
    return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  }

  it('saves the email record together with its events and action items', async () => {
    await processEmails(makePoller({ fetchUnseen: vi.fn().mockResolvedValue([rawEmail]) }), sm);

    expect(sm.isProcessed('msg-1')).toBe(true);
    expect(count('events')).toBe(1);
    expect(count('action_items')).toBe(1);
  });

  // Marking the email processed before its items were saved meant a crash in between lost
  // them for good: the next cycle skipped the email as already processed.
  it('leaves the email retryable when saving one of its items fails', async () => {
    vi.spyOn(sm, 'saveActionItem').mockImplementation(() => {
      throw new Error('disk I/O error');
    });

    const failed = await processEmails(
      makePoller({ fetchUnseen: vi.fn().mockResolvedValue([rawEmail]) }),
      sm,
    );

    expect(failed).toBe(1);
    expect(count('events')).toBe(0);
    expect(sm.isProcessed('msg-1')).toBe(false);
    expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
  });

  it('does not save the same event twice when one email lists it twice', async () => {
    const event = extraction.events[0]!;
    mockExtractFromEmail.mockResolvedValue({ ...extraction, events: [event, { ...event }] });
    mockFindDuplicate.mockImplementation(
      async (incoming: { title: string }, candidates: { title: string }[]) =>
        candidates.find((c) => c.title === incoming.title) ?? null,
    );

    await processEmails(makePoller({ fetchUnseen: vi.fn().mockResolvedValue([rawEmail]) }), sm);

    expect(count('events')).toBe(1);
  });

  it('retries a failed email on the next cycle, then gives up', async () => {
    mockExtractFromEmail.mockRejectedValue(new Error('Claude API timeout'));
    vi.useFakeTimers();
    const poller = makePoller({ fetchUnseen: vi.fn().mockResolvedValue([rawEmail]) });

    for (let attempt = 1; attempt <= MAX_EMAIL_ATTEMPTS + 1; attempt++) {
      const cycle = processEmails(poller, sm);
      await vi.advanceTimersByTimeAsync(50000);
      await cycle;
    }
    vi.useRealTimers();

    // withRetry makes four calls per attempt; the cycle after the last attempt makes none.
    expect(mockExtractFromEmail).toHaveBeenCalledTimes(MAX_EMAIL_ATTEMPTS * 4);
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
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

describe('runCycle', () => {
  const toddleReader = { readAssignments: vi.fn() };

  function makeContext(overrides: Partial<CycleContext> = {}): CycleContext {
    return {
      poller: makePoller(),
      stateManager: makeStateManager({ getOrphanedEvents: vi.fn().mockReturnValue([]), getOrphanedActionItems: vi.fn().mockReturnValue([]) }),
      toddleReader,
      consecutiveImapFailures: 0,
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    clearSkippedNonSchoolIds();
    mockProcessFeedback.mockResolvedValue(0);
    mockCheckAndSendReminders.mockResolvedValue(undefined);
    mockRunToddleDigest.mockResolvedValue([]);
  });

  it('runs the Toddle digest after replies, email and reminders', async () => {
    const order: string[] = [];
    mockProcessFeedback.mockImplementation(async () => { order.push('feedback'); return 0; });
    const poller = makePoller({ fetchUnseen: vi.fn(async () => { order.push('email'); return []; }) });
    mockCheckAndSendReminders.mockImplementation(async () => { order.push('reminders'); });
    mockRunToddleDigest.mockImplementation(async () => { order.push('toddle'); return []; });

    expect(await runCycle(makeContext({ poller }))).toEqual([]);
    expect(order).toEqual(['feedback', 'email', 'reminders', 'toddle']);
  });

  it('a throwing Toddle step leaves email and reminders done and reports one problem', async () => {
    mockRunToddleDigest.mockRejectedValue(new Error('boom'));
    const poller = makePoller();

    const problems = await runCycle(makeContext({ poller }));

    expect(poller.fetchUnseen).toHaveBeenCalled();
    expect(mockCheckAndSendReminders).toHaveBeenCalled();
    expect(problems).toEqual(['Toddle digest step failed']);
  });

  it('passes every Toddle problem through to the health check', async () => {
    mockRunToddleDigest.mockResolvedValue(['Toddle digest failed (send_failed)', 'Toddle grade check failed (network)']);
    expect(await runCycle(makeContext())).toEqual(['Toddle digest failed (send_failed)', 'Toddle grade check failed (network)']);
  });

  it('skips the Toddle step entirely when it is not enabled', async () => {
    await runCycle(makeContext({ toddleReader: null }));
    expect(mockRunToddleDigest).not.toHaveBeenCalled();
  });

  it('counts consecutive IMAP failures, alerts on the eighth and starts counting again', async () => {
    // IMAP calls are retried with backoff; fake timers skip the waits.
    vi.useFakeTimers();
    const poller = makePoller({ fetchUnseen: vi.fn().mockRejectedValue(new Error('IMAP down')) });
    const context = makeContext({ poller, consecutiveImapFailures: 6 });
    const cycle = async () => {
      const run = runCycle(context);
      await vi.advanceTimersByTimeAsync(50000);
      return run;
    };

    expect(await cycle()).toContain('Email processing cycle failed (7 in a row)');
    expect(mockSendNotification).not.toHaveBeenCalled();

    await cycle();
    vi.useRealTimers();
    expect(mockSendNotification).toHaveBeenCalledWith(expect.stringContaining('8 consecutive IMAP failures'));
    expect(context.consecutiveImapFailures).toBe(0);
  });

  it('resets the IMAP failure count after a successful fetch', async () => {
    const context = makeContext({ consecutiveImapFailures: 5 });
    await runCycle(context);
    expect(context.consecutiveImapFailures).toBe(0);
  });
});
