import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A scheduled run: when it starts (ISO instant) and its local hour, which says what to send. */
export interface Slot {
  slot: string;
  hour: number;
}

/**
 * The most recent slot at or before `now`.
 *
 * `days` are JavaScript day numbers (Sunday = 0) and every hour in `hours` is a slot on each of
 * those days, local to `timezone`, so a daylight-saving change keeps the same wall-clock time.
 */
export function latestSlot(now: Date, days: number[], hours: number[], timezone: string): Slot {
  const latestFirst = [...hours].sort((a, b) => b - a);
  // Look back over a full week plus today; at least one configured day falls in that span.
  for (let back = 0; back <= 7; back++) {
    const day = formatInTimeZone(new Date(now.getTime() - back * DAY_MS), timezone, 'yyyy-MM-dd');
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
    if (!days.includes(weekday)) continue;

    for (const hour of latestFirst) {
      const slot = fromZonedTime(`${day}T${String(hour).padStart(2, '0')}:00:00`, timezone);
      if (slot.getTime() <= now.getTime()) return { slot: slot.toISOString(), hour };
    }
  }
  throw new Error('No digest day configured');
}

/**
 * The slot to run now, or null if the latest slot has already been run. After downtime only
 * the latest missed slot is due — a backlog of old digests would say nothing new.
 */
export function isDigestDue(
  now: Date,
  lastSlot: string | null,
  days: number[],
  hours: number[],
  timezone: string,
): Slot | null {
  const latest = latestSlot(now, days, hours, timezone);
  return lastSlot === null || latest.slot > lastSlot ? latest : null;
}
