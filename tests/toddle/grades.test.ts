import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/config.js', () => ({ getConfig: () => ({ LOG_LEVEL: 'error' }) }));
vi.mock('../../src/logger.js', () => ({
  getLogger: () => ({ info: () => {}, debug: () => {}, warn: () => {}, error: () => {} }),
}));
import { buildGradeMessages, diffGrades, gradeFingerprint } from '../../src/toddle/grades.js';
import { TELEGRAM_MAX_LENGTH } from '../../src/reminders/telegram.js';
import type { ToddleGrade } from '../../src/types.js';

function grade(overrides: Partial<ToddleGrade> = {}): ToddleGrade {
  return {
    toddleId: 'g1',
    title: 'Unit 2 test: forces',
    className: 'Sciences 7',
    criteria: [{ label: 'B', level: '6' }, { label: 'C', level: '7' }],
    comment: 'Clear method. Check your units.',
    ...overrides,
  };
}

describe('gradeFingerprint', () => {
  it('is the same for the same levels and comment, whatever the title or class', () => {
    expect(gradeFingerprint(grade())).toBe(gradeFingerprint(grade({ title: 'Renamed', className: 'Other' })));
  });

  it('changes when a level or the comment changes', () => {
    const base = gradeFingerprint(grade());
    expect(gradeFingerprint(grade({ criteria: [{ label: 'B', level: '7' }, { label: 'C', level: '7' }] }))).not.toBe(base);
    expect(gradeFingerprint(grade({ comment: 'Well done.' }))).not.toBe(base);
    expect(gradeFingerprint(grade({ comment: null }))).not.toBe(base);
  });

  it('does not mix up a level and a comment that read alike', () => {
    expect(gradeFingerprint(grade({ criteria: [{ label: 'A', level: '5' }], comment: null })))
      .not.toBe(gradeFingerprint(grade({ criteria: [], comment: 'A 5' })));
  });

  it('is a hash, not the grade itself', () => {
    const fp = gradeFingerprint(grade());
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(fp).not.toContain('Clear method');
  });
});

describe('diffGrades', () => {
  it('marks items with no stored fingerprint as new and changed ones as updated, skipping the rest', () => {
    const same = grade({ toddleId: 'same' });
    const changed = grade({ toddleId: 'changed', comment: 'New remark.' });
    const fresh = grade({ toddleId: 'fresh' });
    const stored = new Map([
      ['same', gradeFingerprint(same)],
      ['changed', gradeFingerprint(grade({ toddleId: 'changed' }))],
    ]);

    expect(diffGrades([same, changed, fresh], stored)).toEqual([
      { grade: changed, fingerprint: gradeFingerprint(changed), updated: true },
      { grade: fresh, fingerprint: gradeFingerprint(fresh), updated: false },
    ]);
  });

  it('finds nothing when every grade matches what was announced', () => {
    const g = grade();
    expect(diffGrades([g], new Map([['g1', gradeFingerprint(g)]]))).toEqual([]);
  });
});

describe('buildGradeMessages', () => {
  const change = (g: ToddleGrade, updated = false) => ({ grade: g, fingerprint: gradeFingerprint(g), updated });
  const ids = (m: { changes: { grade: ToddleGrade }[] }) => m.changes.map((c) => c.grade.toddleId);

  it('lists class, title, levels and the comment', () => {
    const [message] = buildGradeMessages([change(grade())]);

    expect(message.text).toBe('📝 Toddle — Newly graded\n\nSciences 7\n • Unit 2 test: forces — B 6 · C 7\n   “Clear method. Check your units.”');
    expect(ids(message)).toEqual(['g1']);
  });

  it('marks updated items and says when Toddle shows no level or comment', () => {
    const [message] = buildGradeMessages([
      change(grade({ toddleId: 'a', title: 'Essay', className: 'English 7', criteria: [{ label: 'A', level: '6' }], comment: null }), true),
      change(grade({ toddleId: 'b', title: 'Safety checklist', className: 'Design 7', criteria: [], comment: null })),
    ]);

    expect(message.text).toContain(' • Essay — A 6 (updated)');
    expect(message.text).toContain(' • Safety checklist — graded, no level or comment shown');
  });

  it('groups items by class, classes in alphabetical order', () => {
    const [message] = buildGradeMessages([
      change(grade({ toddleId: 'a', className: 'Sciences 7', title: 'Test' })),
      change(grade({ toddleId: 'b', className: 'English 7', title: 'Essay' })),
      change(grade({ toddleId: 'c', className: 'Sciences 7', title: 'Lab' })),
    ]);

    const lines = message.text.split('\n');
    expect(lines.indexOf('English 7')).toBeLessThan(lines.indexOf('Sciences 7'));
    expect(message.text.match(/Sciences 7/g)).toHaveLength(1);
    expect(ids(message)).toEqual(['b', 'a', 'c']);
  });

  it('shortens a long comment on a word boundary', () => {
    const long = 'word '.repeat(100).trim();
    const [message] = buildGradeMessages([change(grade({ comment: long }))]);

    const shown = /“(.*)”/.exec(message.text)![1];
    expect(shown.length).toBeLessThanOrEqual(301);
    expect(shown.endsWith('word…')).toBe(true);
  });

  it('builds nothing when there is nothing to announce', () => {
    expect(buildGradeMessages([])).toEqual([]);
  });

  it('splits a long announcement into parts under the Telegram limit, each item exactly once', () => {
    const changes = Array.from({ length: 40 }, (_, i) =>
      change(grade({ toddleId: `g${i}`, className: `Class ${i % 3}`, title: `Assignment ${i}`, comment: 'x'.repeat(250) })));

    const messages = buildGradeMessages(changes);

    expect(messages.length).toBeGreaterThan(1);
    for (const m of messages) expect(m.text.length).toBeLessThanOrEqual(TELEGRAM_MAX_LENGTH);
    expect(messages.slice(1).every((m) => m.text.startsWith('📝 Toddle — Newly graded (continued)'))).toBe(true);
    expect(messages.flatMap(ids).sort()).toEqual(changes.map((c) => c.grade.toddleId).sort());
  });
});
