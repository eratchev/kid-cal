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
import { buildGradeMessages, diffGrades, gradeFingerprint, GRADE_SCHEME } from '../../src/toddle/grades.js';
import type { ToddleAssignment, ToddleGrade } from '../../src/types.js';

// Thursday 17 Dec 2026, 10:00 New York — the Wednesday 19:00 slot is due.
const NOW = new Date('2026-12-17T15:00:00Z');
const SLOT = '2026-12-17T00:00:00.000Z';

const overdue: ToddleAssignment = {
  toddleId: 'a1', title: 'Essay draft', className: 'English', dueDate: '2026-12-14',
  status: 'overdue', kind: 'online_submission',
};

const FAR_EXPIRY = new Date('2027-12-14T00:00:00Z');

const graded: ToddleGrade = {
  toddleId: 'g1', title: 'Unit test', className: 'Sciences', criteria: [{ label: 'B', level: '6' }], comment: 'Good work.',
};

function reader(
  result: () => Promise<ToddleAssignment[]>,
  sessionExpiresAt: Date = FAR_EXPIRY,
  grades: () => Promise<ToddleGrade[]> = async () => [],
) {
  return {
    readAssignments: vi.fn(async (_signal: AbortSignal) => ({ assignments: await result(), sessionExpiresAt })),
    readGrades: vi.fn(async (_signal: AbortSignal) => grades()),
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
    const problems = await runToddleDigest(state, reader(async () => [overdue]), NOW);

    expect(problems).toEqual([]);
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    expect(mockSendNotification.mock.calls[0][0]).toContain('1. Essay draft');
    expect(state.findToddleMessage('500')?.numbers.get(1)).toBe('a1');
    expect(state.getToddleLastSlot()).toBe(SLOT);
  });

  it('does nothing when the latest slot has already run', async () => {
    state.markToddleSlotHandled(SLOT);
    const r = reader(async () => [overdue]);

    expect(await runToddleDigest(state, r, NOW)).toEqual([]);
    expect(r.readAssignments).not.toHaveBeenCalled();
    expect(mockSendNotification).not.toHaveBeenCalled();
  });

  it('Covers AE2: alerts once, sends no digest, and waits for the next slot when the read fails', async () => {
    const problems = await runToddleDigest(state, reader(async () => {
      throw new ToddleError('unexpected_response');
    }), NOW);

    expect(problems).toEqual([expect.stringMatching(/Toddle digest failed/)]);
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    expect(mockSendNotification.mock.calls[0][0]).toMatch(/⚠️.*Toddle/);
    expect(mockSendNotification.mock.calls[0][0]).not.toContain('Nothing overdue');
    expect(state.getToddleLastSlot()).toBe(SLOT);
    expect(state.findToddleMessage('500')).toBeNull();

    // The next cycle in the same slot does not try again.
    mockSendNotification.mockClear();
    const again = reader(async () => [overdue]);
    expect(await runToddleDigest(state, again, NOW)).toEqual([]);
    expect(again.readAssignments).not.toHaveBeenCalled();
  });

  it('Covers AE6: an empty read is a failure, not an all-clear', async () => {
    const problems = await runToddleDigest(state, reader(async () => []), NOW);

    expect(problems).toEqual([expect.stringMatching(/Toddle digest failed/)]);
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    expect(mockSendNotification.mock.calls[0][0]).toMatch(/no assignments/i);
  });

  it('gives up on a read that outlasts the time limit and aborts it', async () => {
    let seenSignal: AbortSignal | undefined;
    const hanging = {
      readAssignments: vi.fn((signal: AbortSignal) => {
        seenSignal = signal;
        return new Promise<never>(() => {});
      }),
      readGrades: vi.fn(async () => []),
    };

    const problems = await runToddleDigest(state, hanging, NOW, 20);

    expect(problems).toEqual([expect.stringMatching(/Toddle digest failed/)]);
    expect(seenSignal?.aborted).toBe(true);
    expect(mockSendNotification.mock.calls[0][0]).toMatch(/too long/);
  });

  it('marks the slot done without recording a digest when sending it fails', async () => {
    mockSendNotification.mockRejectedValueOnce(new Error('Telegram down')).mockResolvedValue('501');

    const problems = await runToddleDigest(state, reader(async () => [overdue]), NOW);

    expect(problems).toEqual([expect.stringMatching(/Toddle digest failed/)]);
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

    const problems = await runToddleDigest(state, reader(async () => [overdue]), NOW);

    expect(problems).toEqual(['Toddle digest sent but not saved']);
    expect(mockSendNotification).toHaveBeenCalledTimes(2);
    expect(mockSendNotification.mock.calls[1][0]).toMatch(/replies to it won't be understood/);
    expect(mockSendNotification.mock.calls[1][0]).not.toMatch(/No Toddle digest/);
    expect(state.getToddleLastSlot()).toBe(SLOT);
  });

  it('still alerts and does not throw when the slot cannot be marked', async () => {
    vi.spyOn(state, 'markToddleSlotHandled').mockImplementation(() => { throw new Error('database is locked'); });

    const problems = await runToddleDigest(state, reader(async () => { throw new ToddleError('network'); }), NOW);

    expect(problems).toEqual(['Toddle digest failed (network)']);
    expect(mockSendNotification).toHaveBeenCalledWith(expect.stringMatching(/No Toddle digest this time/));
  });

  it('sends the short morning brief in the morning slot, and records it so replies resolve', async () => {
    // Thursday 10:00 New York: the Thursday 07:00 slot is the latest one.
    mockConfig.current = { ...DEFAULT_CONFIG, TODDLE_DIGEST_DAYS: [3, 0, 4], TODDLE_MORNING_HOUR: 7 };

    const problems = await runToddleDigest(state, reader(async () => [overdue]), NOW);

    expect(problems).toEqual([]);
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

  describe('grades', () => {
    /** Puts the grade baseline in place, as if an earlier slot had already read these grades. */
    function baseline(grades: ToddleGrade[] = []) {
      state.baselineToddleGrades(grades.map((g) => ({ toddleId: g.toddleId, fingerprint: gradeFingerprint(g) })), GRADE_SCHEME, SLOT);
    }
    const texts = () => mockSendNotification.mock.calls.map((c) => c[0] as string);

    it('Covers AE1: announces a new grade in its own message after the digest, and records it', async () => {
      baseline();

      const problems = await runToddleDigest(state, reader(async () => [overdue], FAR_EXPIRY, async () => [graded]), NOW);

      expect(problems).toEqual([]);
      expect(texts()).toHaveLength(2);
      expect(texts()[0]).toMatch(/^📚 Toddle/);
      expect(texts()[1]).toMatch(/^📝 Toddle — Newly graded[\s\S]*Unit test — B 6[\s\S]*Good work/);
      expect(state.getToddleGradeFingerprints().get('g1')).toBe(gradeFingerprint(graded));
    });

    it('announces each grade once: the next slot, with nothing changed, sends only the digest', async () => {
      baseline([graded]);

      await runToddleDigest(state, reader(async () => [overdue], FAR_EXPIRY, async () => [graded]), NOW);

      expect(texts()).toHaveLength(1);
    });

    it('Covers AE3: re-announces a changed grade, marked updated', async () => {
      baseline([graded]);
      const regraded = { ...graded, criteria: [{ label: 'B', level: '7' }] };

      await runToddleDigest(state, reader(async () => [overdue], FAR_EXPIRY, async () => [regraded]), NOW);

      expect(texts()[1]).toContain('Unit test — B 7 (updated)');
      expect(state.getToddleGradeFingerprints().get('g1')).toBe(gradeFingerprint(regraded));
    });

    it('Covers AE2: the first run records every grade silently and sets the scheme', async () => {
      const problems = await runToddleDigest(state, reader(async () => [overdue], FAR_EXPIRY, async () => [graded]), NOW);

      expect(problems).toEqual([]);
      expect(texts()).toHaveLength(1);
      expect(state.getToddleGradeScheme()).toBe(GRADE_SCHEME);
      expect(state.getToddleGradeFingerprints().get('g1')).toBe(gradeFingerprint(graded));
    });

    it('re-baselines silently when the fingerprint scheme changes', async () => {
      state.baselineToddleGrades([{ toddleId: 'g1', fingerprint: 'old-scheme' }], 'old', SLOT);

      await runToddleDigest(state, reader(async () => [overdue], FAR_EXPIRY, async () => [graded]), NOW);

      expect(texts()).toHaveLength(1);
      expect(state.getToddleGradeScheme()).toBe(GRADE_SCHEME);
    });

    it('a first run with no graded work still counts as the baseline', async () => {
      await runToddleDigest(state, reader(async () => [overdue]), NOW);
      expect(state.getToddleGradeScheme()).toBe(GRADE_SCHEME);
    });

    it('still checks grades when the digest send fails', async () => {
      baseline();
      mockSendNotification.mockRejectedValueOnce(new Error('Telegram down'));

      const problems = await runToddleDigest(state, reader(async () => [overdue], FAR_EXPIRY, async () => [graded]), NOW);

      expect(problems).toEqual([expect.stringMatching(/Toddle digest failed \(send_failed\)/)]);
      expect(texts().some((t) => t.startsWith('📝 Toddle — Newly graded'))).toBe(true);
    });

    it('skips the grade check when the assignments read fails, so one outage sends one alert', async () => {
      const r = reader(async () => { throw new ToddleError('network'); });

      await runToddleDigest(state, r, NOW);

      expect(r.readGrades).not.toHaveBeenCalled();
      expect(texts()).toHaveLength(1);
    });

    it('Covers AE4: a failed grade read alerts once per outage, keeps the digest, and says when it recovers', async () => {
      baseline();
      let messageId = 600;
      mockSendNotification.mockImplementation(async () => String(messageId++));
      const failing = () => reader(async () => [overdue], FAR_EXPIRY, async () => { throw new ToddleError('unexpected_response'); });

      expect(await runToddleDigest(state, failing(), NOW)).toEqual(['Toddle grade check failed (unexpected_response)']);
      expect(texts()[0]).toMatch(/^📚 Toddle/);
      expect(texts()[1]).toMatch(/Couldn't check Toddle grades/);

      // The next slot fails again: reported to the health check, no second alert.
      state.markToddleSlotHandled('2026-12-01T00:00:00.000Z');
      mockSendNotification.mockClear();
      expect(await runToddleDigest(state, failing(), NOW)).toEqual(['Toddle grade check failed (unexpected_response)']);
      expect(texts().filter((t) => t.includes('grades'))).toEqual([]);

      // Recovery: one line, then the new grade.
      state.markToddleSlotHandled('2026-12-01T00:00:00.000Z');
      mockSendNotification.mockClear();
      expect(await runToddleDigest(state, reader(async () => [overdue], FAR_EXPIRY, async () => [graded]), NOW)).toEqual([]);
      expect(texts()[1]).toMatch(/grades are being checked again/);
      expect(texts()[2]).toMatch(/^📝 Toddle — Newly graded/);
    });

    it('never puts grade or error details into the grade alert', async () => {
      baseline();
      await runToddleDigest(state, reader(async () => [overdue], FAR_EXPIRY, async () => { throw new Error('level 7 for Alex'); }), NOW);

      const alert = texts()[1];
      expect(alert).toMatch(/Couldn't check Toddle grades/);
      expect(alert).not.toContain('Alex');
      expect(alert).not.toContain('level 7');
    });

    it('gives up on a grade read that outlasts its own time limit, after the digest went out', async () => {
      baseline();
      let seen: AbortSignal | undefined;
      const r = reader(async () => [overdue]);
      r.readGrades.mockImplementation((signal: AbortSignal) => { seen = signal; return new Promise<never>(() => {}); });

      const problems = await runToddleDigest(state, r, NOW, 5000, 20);

      expect(problems).toEqual(['Toddle grade check failed (timeout)']);
      expect(seen?.aborted).toBe(true);
      expect(texts()[0]).toMatch(/^📚 Toddle/);
    });

    it('Covers AE5: records only grades whose message part was sent, so the rest come again next time', async () => {
      baseline();
      const many = Array.from({ length: 40 }, (_, i) => ({ ...graded, toddleId: `g${i}`, title: `Work ${i}`, comment: 'x'.repeat(250) }));
      // Digest sends, first grade part sends, second grade part fails.
      mockSendNotification.mockResolvedValueOnce('500').mockResolvedValueOnce('501').mockRejectedValueOnce(new Error('Telegram down'));

      const problems = await runToddleDigest(state, reader(async () => [overdue], FAR_EXPIRY, async () => many), NOW);

      expect(problems).toEqual(['Toddle grades message not sent']);
      const firstPart = buildGradeMessages(diffGrades(many, new Map()))[0].changes.map((c) => c.grade.toddleId);
      expect([...state.getToddleGradeFingerprints().keys()].sort()).toEqual([...firstPart].sort());

      // Next slot, Telegram working: only the grades that were not sent come again.
      state.markToddleSlotHandled('2026-12-01T00:00:00.000Z');
      mockSendNotification.mockReset().mockResolvedValueOnce('510').mockResolvedValue('511');
      await runToddleDigest(state, reader(async () => [overdue], FAR_EXPIRY, async () => many), NOW);
      const announced = mockSendNotification.mock.calls.slice(1).map((c) => c[0] as string).join('\n');
      expect(announced).not.toContain(`Work ${firstPart[0].slice(1)} —`);
      expect(state.getToddleGradeFingerprints().size).toBe(many.length);
    });

    it('says grades went out but were not saved, without calling it a read outage, when saving fails after a send', async () => {
      baseline();
      vi.spyOn(state, 'recordToddleGrades').mockImplementation(() => { throw new Error('disk I/O error'); });

      const problems = await runToddleDigest(state, reader(async () => [overdue], FAR_EXPIRY, async () => [graded]), NOW);

      expect(problems).toEqual(['Toddle grades sent but not saved']);
      expect(texts()[1]).toMatch(/^📝 Toddle — Newly graded/);
      expect(texts()[2]).toMatch(/grades went out, but I couldn't save that/);
      expect(texts().some((t) => t.includes("Couldn't check Toddle grades"))).toBe(false);
      expect(state.isToddleGradeReadFailing()).toBe(false);
    });

    it('reports a database failure after a good read to the health check only, not as a read outage', async () => {
      vi.spyOn(state, 'baselineToddleGrades').mockImplementation(() => { throw new Error('database is locked'); });

      const problems = await runToddleDigest(state, reader(async () => [overdue], FAR_EXPIRY, async () => [graded]), NOW);

      expect(problems).toEqual(['Toddle grade check failed (state)']);
      expect(texts()).toHaveLength(1);
      expect(state.isToddleGradeReadFailing()).toBe(false);
    });

    it('gives the grade read three minutes by default', async () => {
      baseline();
      const timeout = vi.spyOn(AbortSignal, 'timeout');
      const r = reader(async () => [overdue]);

      await runToddleDigest(state, r, NOW);

      const gradeSignal = r.readGrades.mock.calls[0][0];
      const index = timeout.mock.results.findIndex((result) => result.value === gradeSignal);
      expect(timeout.mock.calls[index]).toEqual([3 * 60 * 1000]);
      timeout.mockRestore();
    });
  });
});
