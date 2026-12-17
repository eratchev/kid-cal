import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';

const DEFAULT_CONFIG = {
  LOG_LEVEL: 'error',
  TIMEZONE: 'America/New_York',
  TODDLE_ENABLED: true,
  TODDLE_DIGEST_DAYS: [3, 0],
  TODDLE_DIGEST_HOUR: 19,
  TODDLE_MORNING_HOUR: undefined as number | undefined,
};
const mockConfig = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../../src/config.js', () => ({ getConfig: () => mockConfig.current }));
vi.mock('../../src/logger.js', () => ({
  getLogger: () => ({ info: () => {}, debug: () => {}, warn: () => {}, error: () => {} }),
}));
const mockSendNotification = vi.fn();
vi.mock('../../src/reminders/telegram.js', () => ({
  TELEGRAM_MAX_LENGTH: 4096,
  sendNotification: (...args: unknown[]) => mockSendNotification(...args),
}));

import { initializeSchema } from '../../src/state/database.js';
import { runMigrations } from '../../src/state/migrations.js';
import { StateManager } from '../../src/state/manager.js';
import { runToddleDigest } from '../../src/toddle/runner.js';
import { ToddleError } from '../../src/toddle/errors.js';
import type { ToddleAssignment } from '../../src/types.js';

// Thursday 17 Dec 2026, 10:00 New York — the Wednesday 19:00 slot is due.
const NOW = new Date('2026-12-17T15:00:00Z');
const SLOT = '2026-12-17T00:00:00.000Z';

const overdue: ToddleAssignment = {
  toddleId: 'a1', title: 'Essay draft', className: 'English', dueDate: '2026-12-14',
  status: 'overdue', kind: 'online_submission',
};

const FAR_EXPIRY = new Date('2027-12-14T00:00:00Z');

function reader(result: () => Promise<ToddleAssignment[]>, sessionExpiresAt: Date = FAR_EXPIRY) {
  return {
    readAssignments: vi.fn(async (_signal: AbortSignal) => ({ assignments: await result(), sessionExpiresAt })),
  };
}

describe('runToddleDigest', () => {
  let db: Database.Database;
  let state: StateManager;

  beforeEach(() => {
    db = new Database(':memory:');
    initializeSchema(db);
    runMigrations(db);
    state = new StateManager(db);
    mockConfig.current = { ...DEFAULT_CONFIG };
    mockSendNotification.mockReset().mockResolvedValue('500');
  });

  afterEach(() => db.close());

  it('sends the digest and records it with its numbers and slot', async () => {
    const problem = await runToddleDigest(state, reader(async () => [overdue]), NOW);

    expect(problem).toBeNull();
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    expect(mockSendNotification.mock.calls[0][0]).toContain('1. Essay draft');
    expect(state.findToddleMessage('500')?.numbers.get(1)).toBe('a1');
    expect(state.getToddleLastSlot()).toBe(SLOT);
  });

  it('does nothing when the latest slot has already run', async () => {
    state.markToddleSlotHandled(SLOT);
    const r = reader(async () => [overdue]);

    expect(await runToddleDigest(state, r, NOW)).toBeNull();
    expect(r.readAssignments).not.toHaveBeenCalled();
    expect(mockSendNotification).not.toHaveBeenCalled();
  });

  it('Covers AE2: alerts once, sends no digest, and waits for the next slot when the read fails', async () => {
    const problem = await runToddleDigest(state, reader(async () => {
      throw new ToddleError('unexpected_response');
    }), NOW);

    expect(problem).toMatch(/Toddle digest failed/);
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    expect(mockSendNotification.mock.calls[0][0]).toMatch(/⚠️.*Toddle/);
    expect(mockSendNotification.mock.calls[0][0]).not.toContain('Nothing overdue');
    expect(state.getToddleLastSlot()).toBe(SLOT);
    expect(state.findToddleMessage('500')).toBeNull();

    // The next cycle in the same slot does not try again.
    mockSendNotification.mockClear();
    const again = reader(async () => [overdue]);
    expect(await runToddleDigest(state, again, NOW)).toBeNull();
    expect(again.readAssignments).not.toHaveBeenCalled();
  });

  it('Covers AE6: an empty read is a failure, not an all-clear', async () => {
    const problem = await runToddleDigest(state, reader(async () => []), NOW);

    expect(problem).toMatch(/Toddle digest failed/);
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    expect(mockSendNotification.mock.calls[0][0]).toMatch(/no assignments/i);
  });

  it('gives up on a read that outlasts the time limit and aborts it', async () => {
    let seenSignal: AbortSignal | undefined;
    const hanging = { readAssignments: vi.fn((signal: AbortSignal) => {
      seenSignal = signal;
      return new Promise<never>(() => {});
    }) };

    const problem = await runToddleDigest(state, hanging, NOW, 20);

    expect(problem).toMatch(/Toddle digest failed/);
    expect(seenSignal?.aborted).toBe(true);
    expect(mockSendNotification.mock.calls[0][0]).toMatch(/too long/);
  });

  it('marks the slot done without recording a digest when sending it fails', async () => {
    mockSendNotification.mockRejectedValueOnce(new Error('Telegram down')).mockResolvedValue('501');

    const problem = await runToddleDigest(state, reader(async () => [overdue]), NOW);

    expect(problem).toMatch(/Toddle digest failed/);
    expect(state.getToddleLastSlot()).toBe(SLOT);
    expect(state.getToddleItemHistory().size).toBe(0);
  });

  it('never puts error details into the alert', async () => {
    await runToddleDigest(state, reader(async () => {
      throw new Error('token=SECRET123 child=Alex');
    }), NOW);

    const alert = mockSendNotification.mock.calls[0][0] as string;
    expect(alert).not.toContain('SECRET123');
    expect(alert).not.toContain('Alex');
  });

  it('warns after the digest when the saved sign-in expires within two weeks', async () => {
    await runToddleDigest(state, reader(async () => [overdue], new Date('2026-12-24T12:00:00Z')), NOW);

    expect(mockSendNotification).toHaveBeenCalledTimes(2);
    expect(mockSendNotification.mock.calls[1][0]).toMatch(/expires on Thu, Dec 24[\s\S]*toddle:token/);
  });

  it('says nothing about the sign-in while it has months left', async () => {
    await runToddleDigest(state, reader(async () => [overdue]), NOW);
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
  });

  it('tells the parent how to fix an expired sign-in', async () => {
    await runToddleDigest(state, reader(async () => { throw new ToddleError('auth'); }), NOW);
    expect(mockSendNotification.mock.calls[0][0]).toContain('npm run toddle:token');
  });

  it('says replies will not work, instead of "no digest", when a sent digest cannot be saved', async () => {
    vi.spyOn(state, 'recordToddleDigest').mockImplementation(() => { throw new Error('disk I/O error'); });

    const problem = await runToddleDigest(state, reader(async () => [overdue]), NOW);

    expect(problem).toBe('Toddle digest sent but not saved');
    expect(mockSendNotification).toHaveBeenCalledTimes(2);
    expect(mockSendNotification.mock.calls[1][0]).toMatch(/replies to it won't be understood/);
    expect(mockSendNotification.mock.calls[1][0]).not.toMatch(/No Toddle digest/);
    expect(state.getToddleLastSlot()).toBe(SLOT);
  });

  it('still alerts and does not throw when the slot cannot be marked', async () => {
    vi.spyOn(state, 'markToddleSlotHandled').mockImplementation(() => { throw new Error('database is locked'); });

    const problem = await runToddleDigest(state, reader(async () => { throw new ToddleError('network'); }), NOW);

    expect(problem).toBe('Toddle digest failed (network)');
    expect(mockSendNotification).toHaveBeenCalledWith(expect.stringMatching(/No Toddle digest this time/));
  });

  it('sends the short morning brief in the morning slot, and records it so replies resolve', async () => {
    // Thursday 10:00 New York: the Thursday 07:00 slot is the latest one.
    mockConfig.current = { ...DEFAULT_CONFIG, TODDLE_DIGEST_DAYS: [3, 0, 4], TODDLE_MORNING_HOUR: 7 };

    const problem = await runToddleDigest(state, reader(async () => [overdue]), NOW);

    expect(problem).toBeNull();
    const text = mockSendNotification.mock.calls[0][0] as string;
    expect(text).toMatch(/^☀️ Toddle — 1 newly overdue/);
    expect(text).not.toContain('Coming up');
    expect(state.findToddleMessage('500')?.numbers.get(1)).toBe('a1');
    expect(state.getToddleLastSlot()).toBe('2026-12-17T12:00:00.000Z');
  });

  it('sends the full digest in the digest slot when a morning hour is also set', async () => {
    mockConfig.current = { ...DEFAULT_CONFIG, TODDLE_MORNING_HOUR: 7 };

    await runToddleDigest(state, reader(async () => [overdue]), NOW);

    const text = mockSendNotification.mock.calls[0][0] as string;
    expect(text).toMatch(/^📚 Toddle — 1 overdue/);
    expect(text).toContain('Coming up');
  });
});
