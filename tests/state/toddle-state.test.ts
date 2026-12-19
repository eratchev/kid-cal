import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { initializeSchema } from '../../src/state/database.js';
import { runMigrations } from '../../src/state/migrations.js';
import { StateManager } from '../../src/state/manager.js';
import type { ToddleAssignment } from '../../src/types.js';

vi.mock('../../src/config.js', () => ({
  getConfig: () => ({ DB_PATH: ':memory:', LOG_LEVEL: 'error', TIMEZONE: 'America/New_York' }),
}));
vi.mock('../../src/logger.js', () => ({
  getLogger: () => ({ info: () => {}, debug: () => {}, warn: () => {}, error: () => {} }),
}));

function assignment(overrides: Partial<ToddleAssignment> = {}): ToddleAssignment {
  return {
    toddleId: 'a1',
    title: 'Essay draft',
    className: 'English',
    dueDate: '2026-12-10',
    status: 'overdue',
    kind: 'online_submission',
    ...overrides,
  };
}

describe('StateManager — Toddle', () => {
  let db: Database.Database;
  let manager: StateManager;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    initializeSchema(db);
    runMigrations(db);
    manager = new StateManager(db);
  });

  afterEach(() => {
    db.close();
  });

  describe('recordToddleDigest', () => {
    it('stores item history, the message numbers and the slot together', () => {
      manager.recordToddleDigest({
        telegramMessageId: '100',
        assignments: [assignment()],
        numbers: [{ number: 1, toddleId: 'a1' }],
        slot: '2026-12-13T00:00:00.000Z',
        now: '2026-12-13T00:01:00.000Z',
      });

      expect(manager.getToddleItemHistory().get('a1')).toEqual({
        lastStatus: 'overdue',
        firstSeenOverdueAt: '2026-12-13T00:01:00.000Z',
        dismissedAt: null,
      });
      const message = manager.findToddleMessage('100');
      expect(message?.type).toBe('digest');
      expect(message?.numbers.get(1)).toBe('a1');
      expect(manager.getToddleLastSlot()).toBe('2026-12-13T00:00:00.000Z');
    });

    it('keeps one row per Toddle id and the first time it was seen overdue', () => {
      const first = { telegramMessageId: '100', numbers: [{ number: 1, toddleId: 'a1' }], slot: 's1', now: '2026-12-13T00:00:00.000Z' };
      manager.recordToddleDigest({ ...first, assignments: [assignment()] });
      manager.recordToddleDigest({
        ...first, telegramMessageId: '101', slot: 's2', now: '2026-12-16T00:00:00.000Z',
        assignments: [assignment({ title: 'Essay draft (edited)' })],
      });

      const count = db.prepare('SELECT COUNT(*) AS n FROM toddle_items').get() as { n: number };
      expect(count.n).toBe(1);
      expect(manager.getToddleItemHistory().get('a1')?.firstSeenOverdueAt).toBe('2026-12-13T00:00:00.000Z');
    });

    it('clears the overdue start once the item is no longer overdue', () => {
      const base = { telegramMessageId: null, numbers: [], slot: 's', now: '2026-12-13T00:00:00.000Z' };
      manager.recordToddleDigest({ ...base, assignments: [assignment()] });
      manager.recordToddleDigest({ ...base, assignments: [assignment({ status: 'completed' })] });

      expect(manager.getToddleItemHistory().get('a1')).toMatchObject({
        lastStatus: 'completed',
        firstSeenOverdueAt: null,
      });
    });

    it('records nothing when a number mapping fails mid-way', () => {
      expect(() => manager.recordToddleDigest({
        telegramMessageId: '100',
        assignments: [assignment()],
        numbers: [{ number: 1, toddleId: 'a1' }, { number: 1, toddleId: 'a2' }],
        slot: 's1',
        now: '2026-12-13T00:00:00.000Z',
      })).toThrow();

      expect(manager.findToddleMessage('100')).toBeNull();
      expect(manager.getToddleItemHistory().size).toBe(0);
      expect(manager.getToddleLastSlot()).toBeNull();
    });

    it('can record a slot without a sent message', () => {
      manager.recordToddleDigest({
        telegramMessageId: null, assignments: [assignment()], numbers: [], slot: 's1', now: 'n',
      });
      expect(manager.getToddleLastSlot()).toBe('s1');
    });
  });

  it('marks a slot handled without touching item history', () => {
    manager.markToddleSlotHandled('s9');
    expect(manager.getToddleLastSlot()).toBe('s9');
    expect(manager.getToddleItemHistory().size).toBe(0);
  });

  it('returns null for a Telegram message it did not send', () => {
    expect(manager.findToddleMessage('999')).toBeNull();
  });

  it('dismisses items, keeping their rows', () => {
    manager.recordToddleDigest({
      telegramMessageId: null, assignments: [assignment(), assignment({ toddleId: 'a2' })],
      numbers: [], slot: 's', now: 'n',
    });

    manager.dismissToddleItems(['a2']);

    const history = manager.getToddleItemHistory();
    expect(history.get('a1')?.dismissedAt).toBeNull();
    expect(history.get('a2')?.dismissedAt).not.toBeNull();
  });

  describe('rules', () => {
    it('adds, lists in id order, and removes rules while keeping the row', () => {
      const first = manager.addToddleRule('kind', 'in_class', 'ignore in-class work');
      manager.addToddleRule('class', 'Art', "don't flag Art");

      expect(manager.getToddleRules()).toEqual([
        { id: first, type: 'kind', value: 'in_class' },
        expect.objectContaining({ type: 'class', value: 'Art' }),
      ]);

      expect(manager.removeToddleRule(first)).toBe(true);
      expect(manager.getToddleRules().map((r) => r.value)).toEqual(['Art']);
      const rows = db.prepare('SELECT COUNT(*) AS n FROM toddle_rules').get() as { n: number };
      expect(rows.n).toBe(2);
    });

    it('does not duplicate an identical active rule', () => {
      const a = manager.addToddleRule('class', 'Art', 'no art');
      const b = manager.addToddleRule('class', 'Art', 'skip art please');
      expect(b).toBe(a);
      expect(manager.getToddleRules()).toHaveLength(1);
    });

    it('reports removing an unknown or already removed rule as false', () => {
      const id = manager.addToddleRule('min_days', '2', 'only after 2 days');
      manager.removeToddleRule(id);
      expect(manager.removeToddleRule(id)).toBe(false);
      expect(manager.removeToddleRule(12345)).toBe(false);
    });

    it('records a rules list message so replies to it resolve to rule ids', () => {
      const id = manager.addToddleRule('class', 'Art', 'no art');
      manager.recordToddleRulesList('200', [id]);

      const message = manager.findToddleMessage('200');
      expect(message?.type).toBe('rules');
      expect(message?.numbers.get(1)).toBe(String(id));
    });
  });

  it('starts the overdue clock only for items a digest showed', () => {
    manager.recordToddleDigest({
      telegramMessageId: '300',
      assignments: [assignment({ toddleId: 'shown' }), assignment({ toddleId: 'hidden' })],
      numbers: [{ number: 1, toddleId: 'shown' }],
      slot: 's1',
      now: '2026-12-13T00:01:00.000Z',
    });

    const history = manager.getToddleItemHistory();
    expect(history.get('shown')?.firstSeenOverdueAt).toBe('2026-12-13T00:01:00.000Z');
    expect(history.get('hidden')?.firstSeenOverdueAt).toBeNull();
    expect(history.get('hidden')?.lastStatus).toBe('overdue');
  });

  it('lists the class names Toddle has sent', () => {
    manager.recordToddleDigest({
      telegramMessageId: null,
      assignments: [assignment({ toddleId: 'a', className: 'Visual Arts 7' }), assignment({ toddleId: 'b', className: 'English' }),
        assignment({ toddleId: 'c', className: 'English' })],
      numbers: [],
      slot: 's1',
      now: '2026-12-13T00:01:00.000Z',
    });
    expect(manager.getToddleClassNames()).toEqual(['English', 'Visual Arts 7']);
  });

  describe('grade fingerprints', () => {
    it('starts with no fingerprints, no scheme and no grade outage', () => {
      expect(manager.getToddleGradeFingerprints().size).toBe(0);
      expect(manager.getToddleGradeScheme()).toBeNull();
      expect(manager.isToddleGradeReadFailing()).toBe(false);
    });

    it('reads back recorded fingerprints and overwrites a changed one', () => {
      manager.recordToddleGrades([{ toddleId: 'g1', fingerprint: 'aaa' }, { toddleId: 'g2', fingerprint: 'bbb' }], '2026-12-19T15:00:00.000Z');
      manager.recordToddleGrades([{ toddleId: 'g1', fingerprint: 'ccc' }], '2026-12-20T15:00:00.000Z');

      expect(manager.getToddleGradeFingerprints()).toEqual(new Map([['g1', 'ccc'], ['g2', 'bbb']]));
    });

    it('records an empty baseline and sets the scheme, so later reads announce', () => {
      manager.baselineToddleGrades([], 'v1', '2026-12-19T15:00:00.000Z');

      expect(manager.getToddleGradeScheme()).toBe('v1');
      expect(manager.getToddleGradeFingerprints().size).toBe(0);
    });

    it('replaces every fingerprint and the scheme together on a re-baseline', () => {
      manager.baselineToddleGrades([{ toddleId: 'g1', fingerprint: 'old' }, { toddleId: 'gone', fingerprint: 'x' }], 'v1', 't1');
      manager.baselineToddleGrades([{ toddleId: 'g1', fingerprint: 'new' }], 'v2', 't2');

      expect(manager.getToddleGradeScheme()).toBe('v2');
      expect(manager.getToddleGradeFingerprints()).toEqual(new Map([['g1', 'new']]));
    });

    it('leaves fingerprints and scheme untouched when a baseline fails part-way', () => {
      manager.baselineToddleGrades([{ toddleId: 'g1', fingerprint: 'old' }], 'v1', 't1');

      // A fingerprint the column rejects (NOT NULL) aborts the whole transaction.
      expect(() => manager.baselineToddleGrades(
        [{ toddleId: 'g2', fingerprint: 'ok' }, { toddleId: 'g3', fingerprint: null as unknown as string }], 'v2', 't2',
      )).toThrow();

      expect(manager.getToddleGradeScheme()).toBe('v1');
      expect(manager.getToddleGradeFingerprints()).toEqual(new Map([['g1', 'old']]));
    });

    it('remembers whether grade reads are currently failing', () => {
      manager.setToddleGradeReadFailing(true);
      expect(manager.isToddleGradeReadFailing()).toBe(true);
      manager.setToddleGradeReadFailing(false);
      expect(manager.isToddleGradeReadFailing()).toBe(false);
    });
  });
});
