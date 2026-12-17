import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/config.js', () => ({ getConfig: () => ({ LOG_LEVEL: 'error' }) }));
vi.mock('../../src/logger.js', () => ({
  getLogger: () => ({ info: () => {}, debug: () => {}, warn: () => {}, error: () => {} }),
}));

import { buildDigest } from '../../src/toddle/digest.js';
import { TELEGRAM_MAX_LENGTH } from '../../src/reminders/telegram.js';
import type { ToddleAssignment, ToddleItemHistory, ToddleRule } from '../../src/types.js';

const TZ = 'America/New_York';
// Wednesday 16 Dec 2026, 7pm in New York.
const NOW = new Date('2026-12-17T00:00:00.000Z');

function item(overrides: Partial<ToddleAssignment> = {}): ToddleAssignment {
  return {
    toddleId: 'a1',
    title: 'Essay draft',
    className: 'English',
    dueDate: '2026-12-14',
    status: 'overdue',
    kind: 'online_submission',
    ...overrides,
  };
}

function build(
  assignments: ToddleAssignment[],
  history: Map<string, ToddleItemHistory> = new Map(),
  rules: ToddleRule[] = [],
  morning = false,
) {
  return buildDigest({ assignments, history, rules, now: NOW, timezone: TZ, morning });
}

const SEEN_BEFORE: ToddleItemHistory = { lastStatus: 'overdue', firstSeenOverdueAt: '2026-12-13T23:00:00.000Z', dismissedAt: null };

function okText(result: ReturnType<typeof build>): string {
  if (!result.ok) throw new Error(`expected a digest, got ${result.reason}`);
  return result.text;
}

describe('buildDigest', () => {
  it('Covers AE6: treats a read with no assignments at all as a failure, not an all-clear', () => {
    expect(build([])).toEqual({ ok: false, reason: 'empty_read' });
  });

  it('numbers overdue items, newly overdue first, grouped by class', () => {
    const result = build(
      [
        item({ toddleId: 'old', title: 'Lab report', className: 'Science', kind: 'in_class' }),
        item({ toddleId: 'new1', title: 'Worksheet 4', className: 'Math' }),
        item({ toddleId: 'new2', title: 'Essay draft', className: 'English' }),
      ],
      new Map([['old', { lastStatus: 'overdue', firstSeenOverdueAt: '2026-12-13T23:00:00.000Z', dismissedAt: null }]]),
    );

    const text = okText(result);
    expect(text.indexOf('New since last digest')).toBeLessThan(text.indexOf('Still overdue'));
    expect(text.indexOf('English')).toBeLessThan(text.indexOf('Math'));
    expect(result.ok && result.numbers).toEqual([
      { number: 1, toddleId: 'new2' },
      { number: 2, toddleId: 'new1' },
      { number: 3, toddleId: 'old' },
    ]);
    expect(text).toContain('1. Essay draft');
    expect(text).toContain('3. Lab report');
  });

  it('Covers AE1: shows an item seen overdue at an earlier digest as still overdue since that date', () => {
    const text = okText(build(
      [item()],
      new Map([['a1', { lastStatus: 'overdue', firstSeenOverdueAt: '2026-12-13T23:00:00.000Z', dismissedAt: null }]]),
    ));
    expect(text).toContain('Still overdue');
    expect(text).toContain('overdue since Sun, Dec 13');
  });

  it('Covers AE3: a kind rule hides only items whose kind came from Toddle, and lists them as hidden', () => {
    const rules: ToddleRule[] = [{ id: 1, type: 'kind', value: 'in_class' }];
    const result = build([
      item({ toddleId: 'c1', title: 'Map quiz', kind: 'in_class' }),
      item({ toddleId: 'c2', title: 'Poster', kind: 'in_class' }),
      item({ toddleId: 'c3', title: 'Group talk', kind: 'in_class' }),
      item({ toddleId: 'g1', title: 'Reading notes', kind: 'unclear' }),
      item({ toddleId: 'o1', title: 'Online essay' }),
    ], new Map(), rules);

    const text = okText(result);
    expect(result.ok && result.numbers.map((n) => n.toddleId)).toEqual(['o1', 'g1']);
    expect(text).toContain('Hidden (3)');
    for (const title of ['Map quiz', 'Poster', 'Group talk']) expect(text).toContain(title);
    expect(text).toMatch(/Reading notes.*unclear/);
  });

  it('hides by class, case-insensitively, and by minimum days overdue', () => {
    const result = build(
      [
        item({ toddleId: 'art', title: 'Sketch', className: 'Art' }),
        item({ toddleId: 'recent', title: 'Due yesterday', dueDate: '2026-12-15' }),
        item({ toddleId: 'late', title: 'Due last week', dueDate: '2026-12-09' }),
      ],
      new Map(),
      [{ id: 1, type: 'class', value: 'art' }, { id: 2, type: 'min_days', value: '2' }],
    );

    expect(result.ok && result.numbers.map((n) => n.toddleId)).toEqual(['late']);
    expect(okText(result)).toContain('Hidden (2)');
  });

  it('Covers AE5: a dismissed item is not numbered and appears only in the hidden section', () => {
    const result = build(
      [item({ toddleId: 'd1', title: 'Paper essay' }), item({ toddleId: 'k1', title: 'Kept' })],
      new Map([['d1', { lastStatus: 'overdue', firstSeenOverdueAt: '2026-12-13T23:00:00.000Z', dismissedAt: '2026-12-14 10:00:00' }]]),
    );
    expect(result.ok && result.numbers.map((n) => n.toddleId)).toEqual(['k1']);
    expect(okText(result)).toMatch(/Hidden \(1\)[\s\S]*Paper essay \(dismissed\)/);
  });

  it('sends an explicit all-clear when the read had items but none are overdue', () => {
    const text = okText(build([
      item({ toddleId: 'p1', status: 'pending', dueDate: '2026-12-18' }),
      item({ toddleId: 'p2', status: 'pending', dueDate: '2027-01-20' }),
      item({ toddleId: 'c1', status: 'completed' }),
    ]));
    expect(text).toContain('Nothing overdue');
    expect(text).toContain('Coming up (next 5 days)');
  });

  it('lists each pending item due in the next 5 days by date, unnumbered, leaving out later and undated ones', () => {
    const result = build([
      item({ toddleId: 'o1', title: 'Late essay' }),
      item({ toddleId: 'p1', title: 'Fractions sheet', className: 'Math', status: 'pending', dueDate: '2026-12-18' }),
      item({ toddleId: 'p2', title: 'Poem', className: 'English', status: 'pending', dueDate: '2026-12-18', kind: 'in_class' }),
      item({ toddleId: 'p3', title: 'Lab notes', className: 'Science', status: 'pending', dueDate: '2026-12-16T22:00:00.000Z' }),
      item({ toddleId: 'p4', title: 'Last day in window', className: 'Art', status: 'pending', dueDate: '2026-12-21' }),
      item({ toddleId: 'p5', title: 'Day after window', className: 'Art', status: 'pending', dueDate: '2026-12-22' }),
      item({ toddleId: 'far', title: 'Project next month', status: 'pending', dueDate: '2027-01-20' }),
      item({ toddleId: 'nodate', title: 'Whenever reading', status: 'pending', dueDate: null }),
    ]);

    const text = okText(result);
    expect(result.ok && result.numbers.map((n) => n.toddleId)).toEqual(['o1']);
    const upcoming = text.slice(text.indexOf('Coming up (next 5 days):'));
    // 22:00Z on Dec 16 is 5pm Wednesday in New York: today, so it is still coming up.
    expect(upcoming).toMatch(
      /Wed, Dec 16\n • Science — Lab notes · online\nFri, Dec 18\n • English — Poem · handed in offline\n • Math — Fractions sheet · online\nMon, Dec 21\n • Art — Last day in window · online/,
    );
    expect(text).not.toContain('Day after window');
    expect(text).not.toContain('Project next month');
    expect(text).not.toContain('Whenever reading');
  });

  it('says so when nothing is due in the next 5 days', () => {
    const text = okText(build([item()]));
    expect(text).toContain('Coming up: nothing due in the next 5 days.');
  });

  it('counts items completed since the last digest, but not on the first digest', () => {
    const completed = [item({ toddleId: 'c1', status: 'completed' }), item({ toddleId: 'o1' })];
    expect(okText(build(completed))).not.toContain('Completed since last digest');

    const text = okText(build(
      completed,
      new Map([['c1', { lastStatus: 'overdue', firstSeenOverdueAt: '2026-12-13T23:00:00.000Z', dismissedAt: null }]]),
    ));
    expect(text).toContain('Completed since last digest: 1');
  });

  it('keeps a digest within Telegram limits by shortening only the hidden list', () => {
    const hidden = Array.from({ length: 400 }, (_, i) =>
      item({ toddleId: `h${i}`, title: `Hidden assignment number ${i}`, className: 'Art' }));
    const result = build([item({ toddleId: 'keep', title: 'Must show' }), ...hidden], new Map(),
      [{ id: 1, type: 'class', value: 'Art' }]);

    const text = okText(result);
    expect(text.length).toBeLessThanOrEqual(TELEGRAM_MAX_LENGTH);
    expect(text).toContain('1. Must show');
    expect(text).toMatch(/and \d+ more/);
  });

  it('keeps a long overdue list within Telegram limits, numbering only what it shows', () => {
    const overdue = Array.from({ length: 120 }, (_, i) => item({
      toddleId: `o${i}`, title: `Overdue assignment with a fairly long title number ${i}`, className: `Class ${i % 7}`,
    }));

    const result = build(overdue);
    if (!result.ok) throw new Error('expected a digest');

    expect(result.text.length).toBeLessThanOrEqual(TELEGRAM_MAX_LENGTH);
    const shown = result.numbers.length;
    expect(shown).toBeGreaterThan(10);
    expect(shown).toBeLessThan(120);
    expect(result.text).toContain(`${shown}. `);
    expect(result.text).not.toContain(`${shown + 1}. `);
    expect(result.text).toContain(`…and ${120 - shown} more not shown`);
    expect(result.text).toContain('Reply with a number');
  });

  it('keeps long overdue and upcoming lists within Telegram limits, counting what it leaves out', () => {
    const long = 'with a fairly long title so the message fills up quickly';
    const overdue = Array.from({ length: 120 }, (_, i) => item({ toddleId: `o${i}`, title: `Overdue ${i} ${long}` }));
    const upcoming = Array.from({ length: 120 }, (_, i) => item({
      toddleId: `p${i}`, title: `Upcoming ${i} ${long}`, status: 'pending', dueDate: '2026-12-18',
    }));

    const both = okText(build([...overdue, ...upcoming]));
    expect(both.length).toBeLessThanOrEqual(TELEGRAM_MAX_LENGTH);
    expect(both).toMatch(/…and \d+ more not shown/);
    expect(both).toMatch(/…and \d+ more coming up\./);

    const onlyUpcoming = okText(build([item(), ...upcoming]));
    expect(onlyUpcoming.length).toBeLessThanOrEqual(TELEGRAM_MAX_LENGTH);
    expect(onlyUpcoming).toContain('Upcoming 0 ');
    expect(onlyUpcoming).toMatch(/…and \d+ more coming up\./);
    expect(onlyUpcoming).toContain('Reply with a number');
  });
});

describe('buildDigest — morning brief', () => {
  const morning = (assignments: ToddleAssignment[], history = new Map<string, ToddleItemHistory>(), rules: ToddleRule[] = []) =>
    build(assignments, history, rules, true);

  it('lists only newly overdue items (numbered) and what is due today, and counts the rest', () => {
    const result = morning(
      [
        item({ toddleId: 'new', title: 'Worksheet 4', className: 'Math' }),
        item({ toddleId: 'old1', title: 'Lab report', className: 'Science' }),
        item({ toddleId: 'old2', title: 'Map quiz', className: 'Geography' }),
        item({ toddleId: 'today', title: 'Poem', className: 'English', status: 'pending', dueDate: '2026-12-16', kind: 'in_class' }),
        item({ toddleId: 'soon', title: 'Fractions sheet', className: 'Math', status: 'pending', dueDate: '2026-12-18' }),
        item({ toddleId: 'done', title: 'Old reading', status: 'completed' }),
      ],
      new Map([['old1', SEEN_BEFORE], ['old2', SEEN_BEFORE], ['done', SEEN_BEFORE]]),
    );

    const text = okText(result);
    expect(text).toMatch(/^☀️ Toddle — 1 newly overdue\n\nNewly overdue:\nMath\n 1\. Worksheet 4 — due Mon, Dec 14 · online/);
    expect(text).toContain('Due today:\n • English — Poem · handed in offline');
    expect(text).toContain('Still overdue: 2 — listed in the full digest.');
    expect(text).toContain('Reply with a number');
    expect(result.ok && result.numbers).toEqual([{ number: 1, toddleId: 'new' }]);
    expect(text).not.toContain('Lab report');
    expect(text).not.toContain('Fractions sheet');
    expect(text).not.toContain('Coming up');
    expect(text).not.toContain('Completed since last digest');
  });

  it('still sends a message when nothing is new and nothing is due today', () => {
    const text = okText(morning([item({ toddleId: 'p1', status: 'pending', dueDate: '2026-12-18' })]));
    expect(text).toBe('☀️ Toddle — Nothing newly overdue.\n\nDue today: nothing.');
  });

  it('applies dismissals and rules to newly overdue items without listing what it hid', () => {
    const text = okText(morning(
      [
        item({ toddleId: 'gone', title: 'Dismissed thing' }),
        item({ toddleId: 'art', title: 'Sketch', className: 'Art' }),
      ],
      new Map([['gone', { ...SEEN_BEFORE, firstSeenOverdueAt: null, dismissedAt: '2026-12-15T00:00:00.000Z' }]]),
      [{ id: 1, type: 'class', value: 'art' }],
    ));
    expect(text).toContain('Nothing newly overdue');
    expect(text).not.toContain('Hidden');
    expect(text).not.toContain('Reply with a number');
  });

  it('treats an empty read as a failure', () => {
    expect(morning([])).toEqual({ ok: false, reason: 'empty_read' });
  });
});
