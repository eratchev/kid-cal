import { differenceInCalendarDays, parseISO } from 'date-fns';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import { TELEGRAM_MAX_LENGTH } from '../reminders/telegram.js';
import type { ToddleAssignment, ToddleItemHistory, ToddleKind, ToddleRule } from '../types.js';

/** "Coming up" lists pending work due within this many days. */
const UPCOMING_DAYS = 5;

const KIND_LABELS: Record<ToddleKind, string> = {
  online_submission: 'online',
  in_class: 'handed in offline',
  unclear: 'kind unclear',
};

export type DigestResult =
  | { ok: false; reason: 'empty_read' }
  | { ok: true; text: string; numbers: { number: number; toddleId: string }[] };

interface DigestInput {
  assignments: ToddleAssignment[];
  history: Map<string, ToddleItemHistory>;
  rules: ToddleRule[];
  now: Date;
  timezone: string;
  /**
   * The short morning brief: only newly overdue items and what is due today. Still-overdue items
   * are counted, not listed; the full digest lists them.
   */
  morning?: boolean;
}

/** The calendar day (yyyy-MM-dd) an ISO date or date-time falls on in `timezone`. */
function localDay(iso: string, timezone: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : formatInTimeZone(new Date(iso), timezone, 'yyyy-MM-dd');
}

function showDay(day: string, timezone: string): string {
  return formatInTimeZone(fromZonedTime(`${day}T12:00:00`, timezone), timezone, 'EEE, MMM d');
}

function daysOverdue(item: ToddleAssignment, today: string, timezone: string): number {
  if (!item.dueDate) return 0;
  return differenceInCalendarDays(parseISO(today), parseISO(localDay(item.dueDate, timezone)));
}

/** The rule that hides an overdue item, if any. Kind rules never act on a guessed kind. */
function hidingRule(item: ToddleAssignment, rules: ToddleRule[], days: number): ToddleRule | undefined {
  return rules.find((rule) => {
    switch (rule.type) {
      case 'class':
        return item.className.trim().toLowerCase() === rule.value.trim().toLowerCase();
      case 'kind':
        // Rules only ever name a kind Toddle supplies, so a guessed ("unclear") kind never matches.
        return item.kind === rule.value;
      case 'min_days':
        return days < Number(rule.value);
    }
  });
}

/** Days from `today` until an item is due; negative once its due day has passed. */
function daysUntilDue(item: ToddleAssignment, today: string, timezone: string): number {
  return -daysOverdue(item, today, timezone);
}

/** Items in class order (alphabetical), then by due date and title within a class. */
function byClass(items: ToddleAssignment[]): ToddleAssignment[] {
  return [...items].sort((a, b) =>
    a.className.localeCompare(b.className)
    || (a.dueDate ?? '').localeCompare(b.dueDate ?? '')
    || a.title.localeCompare(b.title));
}

/**
 * Turn one successful Toddle read into the digest text and the item numbers it shows.
 *
 * A read with no assignments in any status is reported as a failure: an empty list far more
 * often means Toddle changed or the session loaded a blank page than that a child has no work,
 * and a false "nothing overdue" is the one outcome this digest must never produce.
 */
/** Room kept for each "…and N more" line when a list is cut short. */
const MORE_LINE_RESERVE = 80;

export function buildDigest({ assignments, history, rules, now, timezone, morning = false }: DigestInput): DigestResult {
  if (assignments.length === 0) return { ok: false, reason: 'empty_read' };

  const today = formatInTimeZone(now, timezone, 'yyyy-MM-dd');
  const fresh: ToddleAssignment[] = [];
  const still: ToddleAssignment[] = [];
  const hidden: string[] = [];

  for (const item of assignments.filter((a) => a.status === 'overdue')) {
    const past = history.get(item.toddleId);
    if (past?.dismissedAt) {
      hidden.push(`${item.title} (dismissed)`);
    } else if (hidingRule(item, rules, daysOverdue(item, today, timezone))) {
      hidden.push(`${item.title} (rule)`);
    } else if (past?.firstSeenOverdueAt) {
      still.push(item);
    } else {
      fresh.push(item);
    }
  }

  const upcoming = assignments
    .filter((a) => {
      if (a.status !== 'pending' || !a.dueDate) return false;
      const ahead = daysUntilDue(a, today, timezone);
      return ahead >= 0 && ahead <= UPCOMING_DAYS;
    })
    .sort((a, b) =>
      localDay(a.dueDate!, timezone).localeCompare(localDay(b.dueDate!, timezone))
      || a.className.localeCompare(b.className)
      || a.title.localeCompare(b.title));

  // With no history (the first digest) there is nothing to compare against.
  let countsLine = '';
  if (morning) {
    if (still.length > 0) countsLine = `\n\nStill overdue: ${still.length} — listed in the full digest.`;
  } else if (history.size > 0) {
    const completedSince = assignments.filter((a) => {
      const before = history.get(a.toddleId)?.lastStatus;
      return a.status === 'completed' && before !== undefined && before !== 'completed';
    }).length;
    countsLine = `\n\nCompleted since last digest: ${completedSince}.`;
  }

  const flagged = morning ? fresh.length : fresh.length + still.length;
  const footer = flagged > 0
    ? '\nReply with a number to dismiss ("3 was handed in on paper") or a rule ("ignore in-class work"). Reply "rules" to see rules.'
    : '';

  // Items are listed until the message would outgrow Telegram's limit; the rest are counted, not
  // numbered, so the digest still sends and every number in it can be replied to. Overdue items
  // come first; upcoming ones get what is left, and each list keeps room for its "…and N more".
  const listLimit = TELEGRAM_MAX_LENGTH - countsLine.length - footer.length - MORE_LINE_RESERVE;
  const budget = listLimit - MORE_LINE_RESERVE;
  const numbers: { number: number; toddleId: string }[] = [];
  let body = morning
    ? (flagged > 0 ? `☀️ Toddle — ${flagged} newly overdue` : '☀️ Toddle — Nothing newly overdue.')
    : (flagged > 0 ? `📚 Toddle — ${flagged} overdue` : '✅ Toddle — Nothing overdue.');
  let full = false;

  const section = (heading: string, items: ToddleAssignment[]): void => {
    if (items.length === 0 || full) return;
    let chunk = `\n\n${heading}`;
    let currentClass: string | null = null;
    for (const item of byClass(items)) {
      const number = numbers.length + 1;
      const since = history.get(item.toddleId)?.firstSeenOverdueAt;
      const when = since
        ? `overdue since ${showDay(localDay(since, timezone), timezone)}`
        : item.dueDate ? `due ${showDay(localDay(item.dueDate, timezone), timezone)}` : 'no due date';
      const classLine = item.className !== currentClass ? `\n${item.className}` : '';
      const line = `${classLine}\n ${number}. ${item.title} — ${when} · ${KIND_LABELS[item.kind]}`;
      if (body.length + chunk.length + line.length > budget) {
        full = true;
        break;
      }
      chunk += line;
      currentClass = item.className;
      numbers.push({ number, toddleId: item.toddleId });
    }
    if (chunk.includes('\n ')) body += chunk;
  };

  if (morning) {
    section('Newly overdue:', fresh);
  } else {
    section('New since last digest:', fresh);
    section('Still overdue:', still);
  }
  const unlisted = flagged - numbers.length;
  if (unlisted > 0) body += `\n…and ${unlisted} more not shown — reply with a rule to narrow the list.`;

  if (morning) {
    const dueToday = upcoming.filter((a) => daysUntilDue(a, today, timezone) === 0);
    body += dueTodaySection(dueToday, listLimit - body.length);
    return { ok: true, text: `${body}${countsLine}${footer}`, numbers };
  }

  body += upcomingSection(upcoming, timezone, listLimit - body.length);
  body += countsLine;

  const text = `${body}${hiddenSection(hidden, TELEGRAM_MAX_LENGTH - body.length - footer.length)}${footer}`;
  return { ok: true, text, numbers };
}

/**
 * "Coming up" — pending items grouped under their due day, fitted into `room` characters plus
 * MORE_LINE_RESERVE for the closing "…and N more coming up." Unnumbered: there is nothing to dismiss.
 */
function upcomingSection(items: ToddleAssignment[], timezone: string, room: number): string {
  if (items.length === 0) return `\n\nComing up: nothing due in the next ${UPCOMING_DAYS} days.`;
  let text = `\n\nComing up (next ${UPCOMING_DAYS} days):`;
  let currentDay: string | null = null;
  let shown = 0;
  for (const item of items) {
    const day = localDay(item.dueDate!, timezone);
    const dayLine = day !== currentDay ? `\n${showDay(day, timezone)}` : '';
    const line = `${dayLine}\n • ${item.className} — ${item.title} · ${KIND_LABELS[item.kind]}`;
    if (text.length + line.length > room) break;
    text += line;
    currentDay = day;
    shown++;
  }
  const rest = items.length - shown;
  return rest > 0 ? `${text}\n…and ${rest} more coming up.` : text;
}

/** The morning brief's "Due today" list, fitted into `room` characters plus MORE_LINE_RESERVE. Unnumbered. */
function dueTodaySection(items: ToddleAssignment[], room: number): string {
  if (items.length === 0) return '\n\nDue today: nothing.';
  let text = '\n\nDue today:';
  let shown = 0;
  for (const item of items) {
    const line = `\n • ${item.className} — ${item.title} · ${KIND_LABELS[item.kind]}`;
    if (text.length + line.length > room) break;
    text += line;
    shown++;
  }
  const rest = items.length - shown;
  return rest > 0 ? `${text}\n…and ${rest} more due today.` : text;
}

/** "Hidden (N): a, b, …" fitted into `budget` characters, ending "and N more" when cut short. */
function hiddenSection(hidden: string[], budget: number): string {
  const head = `\n\nHidden (${hidden.length}): `;
  if (hidden.length === 0 || head.length + `and ${hidden.length} more`.length > budget) return '';
  let shown = 0;
  let text = head;
  for (const title of hidden) {
    const next = `${text}${shown > 0 ? ', ' : ''}${title}`;
    const rest = hidden.length - shown - 1;
    const tail = rest > 0 ? `, and ${rest} more` : '';
    if (next.length + tail.length > budget) break;
    text = next;
    shown++;
  }
  return shown < hidden.length ? `${text}${shown > 0 ? ', ' : ''}and ${hidden.length - shown} more` : text;
}
