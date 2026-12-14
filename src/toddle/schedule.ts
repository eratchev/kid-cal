import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The start of the most recent digest slot at or before `now`, as an ISO instant.
 *
 * `days` are JavaScript day numbers (Sunday = 0) and `hour` is local to `timezone`, so a
 * daylight-saving change keeps the digest at the same wall-clock time.
 */
export function latestSlot(now: Date, days: number[], hour: number, timezone: string): string {
  // Look back over a full week plus today; at least one configured day falls in that span.
  for (let back = 0; back <= 7; back++) {
    const day = formatInTimeZone(new Date(now.getTime() - back * DAY_MS), timezone, 'yyyy-MM-dd');
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
    if (!days.includes(weekday)) continue;

    const slot = fromZonedTime(`${day}T${String(hour).padStart(2, '0')}:00:00`, timezone);
    if (slot.getTime() <= now.getTime()) return slot.toISOString();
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
  hour: number,
  timezone: string,
): string | null {
  const slot = latestSlot(now, days, hour, timezone);
  return lastSlot === null || slot > lastSlot ? slot : null;
}
