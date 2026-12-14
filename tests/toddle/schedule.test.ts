import { describe, it, expect } from 'vitest';
import { latestSlot, isDigestDue } from '../../src/toddle/schedule.js';

const TZ = 'America/New_York';
const DAYS = [3, 0]; // Wednesday and Sunday
const HOUR = 19;

describe('latestSlot', () => {
  it('is the most recent configured day at the configured local hour', () => {
    // Thursday 17 Dec 2026, 10:00 New York → Wednesday 16 Dec 19:00 New York (00:00Z on the 17th)
    expect(latestSlot(new Date('2026-12-17T15:00:00Z'), DAYS, HOUR, TZ)).toBe('2026-12-17T00:00:00.000Z');
  });

  it('counts a slot from the instant it starts', () => {
    expect(latestSlot(new Date('2026-12-17T00:00:00Z'), DAYS, HOUR, TZ)).toBe('2026-12-17T00:00:00.000Z');
    // One minute earlier, the latest slot is the previous Sunday's.
    expect(latestSlot(new Date('2026-12-16T23:59:00Z'), DAYS, HOUR, TZ)).toBe('2026-12-14T00:00:00.000Z');
  });

  it('keeps the local hour across a daylight-saving change', () => {
    // Sunday 8 Mar 2026 (DST starts) 19:00 EDT = 23:00Z; Wednesday 4 Mar 19:00 EST = 00:00Z on the 5th
    expect(latestSlot(new Date('2026-03-09T12:00:00Z'), DAYS, HOUR, TZ)).toBe('2026-03-08T23:00:00.000Z');
    expect(latestSlot(new Date('2026-03-06T12:00:00Z'), DAYS, HOUR, TZ)).toBe('2026-03-05T00:00:00.000Z');
  });
});

describe('isDigestDue', () => {
  const now = new Date('2026-12-17T15:00:00Z');

  it('is due when the latest slot has not been run', () => {
    expect(isDigestDue(now, '2026-12-14T00:00:00.000Z', DAYS, HOUR, TZ)).toBe('2026-12-17T00:00:00.000Z');
  });

  it('is due on the very first run', () => {
    expect(isDigestDue(now, null, DAYS, HOUR, TZ)).toBe('2026-12-17T00:00:00.000Z');
  });

  it('is not due once the latest slot has run', () => {
    expect(isDigestDue(now, '2026-12-17T00:00:00.000Z', DAYS, HOUR, TZ)).toBeNull();
  });

  it('after downtime across several slots, runs only the latest one', () => {
    // Last run a week and a half ago: still exactly one due slot, the latest.
    expect(isDigestDue(now, '2026-12-07T00:00:00.000Z', DAYS, HOUR, TZ)).toBe('2026-12-17T00:00:00.000Z');
  });
});
