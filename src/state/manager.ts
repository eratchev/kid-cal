import type Database from 'better-sqlite3';
import type {
  ExtractedEvent,
  ExtractedActionItem,
  StoredEvent,
  StoredActionItem,
  StoredProcessedEmail,
  ReminderType,
  DueReminder,
  FeedbackTarget,
  ToddleAssignment,
  ToddleItemHistory,
  ToddleMessage,
  ToddleRule,
  ToddleRuleType,
  ToddleStatus,
} from '../types.js';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import { getLogger } from '../logger.js';

/**
 * How many times an email is attempted before kid-cal gives up on it. A failure is usually
 * transient (an API outage, a timeout), so a failed email is picked up again on the next poll
 * cycle; the bound stops a permanently unprocessable email from burning API calls forever.
 */
export const MAX_EMAIL_ATTEMPTS = 3;

/** app_state key holding the last Toddle digest slot that was run (sent or failed). */
const TODDLE_LAST_SLOT_KEY = 'toddle_last_slot';

/**
 * app_state key holding the grade fingerprint scheme the stored fingerprints were made with.
 * Unset means no grade baseline yet; a value other than the code's means the fingerprints are
 * stale. Either way the next grade read re-baselines silently instead of announcing.
 */
const TODDLE_GRADE_SCHEME_KEY = 'toddle_grade_scheme';

/** app_state key set while grade reads are failing, so the parent is alerted once per outage. */
const TODDLE_GRADE_FAILING_KEY = 'toddle_grade_read_failing';

export class StateManager {
  private db: Database.Database;
  private logger = getLogger();

  constructor(db: Database.Database) {
    this.db = db;
  }

  /** Whether an email is settled: processed successfully, or failed on every allowed attempt. */
  isProcessed(messageId: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 FROM processed_emails
      WHERE message_id = ? AND (status = 'success' OR attempt_count >= ?)
    `).get(messageId, MAX_EMAIL_ATTEMPTS);
    return !!row;
  }

  /**
   * Record the outcome of an attempt at an email and return how many attempts it has had.
   *
   * An upsert rather than INSERT OR REPLACE: REPLACE deletes the row first, which would lose
   * the attempt count and trip the foreign keys of any events already saved against it.
   */
  saveProcessedEmail(email: StoredProcessedEmail): number {
    const row = this.db.prepare(`
      INSERT INTO processed_emails
        (message_id, "from", subject, processed_at, status, error_message, event_count, action_item_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET
        "from" = excluded."from",
        subject = excluded.subject,
        processed_at = excluded.processed_at,
        status = excluded.status,
        error_message = excluded.error_message,
        event_count = excluded.event_count,
        action_item_count = excluded.action_item_count,
        attempt_count = attempt_count + 1
      RETURNING attempt_count
    `).get(
      email.messageId,
      email.from,
      email.subject,
      email.processedAt,
      email.status,
      email.errorMessage,
      email.eventCount,
      email.actionItemCount,
    ) as { attempt_count: number };
    return row.attempt_count;
  }

  saveEvent(event: ExtractedEvent): StoredEvent {
    const result = this.db.prepare(`
      INSERT INTO events (email_message_id, title, description, start_date, end_date, all_day, location)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.sourceEmailId,
      event.title,
      event.description,
      event.startDate,
      event.endDate,
      event.allDay ? 1 : 0,
      event.location,
    );

    this.logger.info({ eventId: result.lastInsertRowid, title: event.title }, 'Saved event');

    return this.db.prepare('SELECT * FROM events WHERE id = ?').get(result.lastInsertRowid) as StoredEvent;
  }

  saveActionItem(item: ExtractedActionItem): StoredActionItem {
    const result = this.db.prepare(`
      INSERT INTO action_items (email_message_id, title, description, deadline, priority)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      item.sourceEmailId,
      item.title,
      item.description,
      item.deadline,
      item.priority,
    );

    this.logger.info({ actionItemId: result.lastInsertRowid, title: item.title }, 'Saved action item');

    return this.db.prepare('SELECT * FROM action_items WHERE id = ?').get(result.lastInsertRowid) as StoredActionItem;
  }

  /**
   * Events sharing the calendar day of `startDate` — the candidate set for duplicate
   * detection. Matching is per day, not per timestamp, because the same event is often
   * re-announced with a corrected or rounded time.
   */
  getEventsOnDate(startDate: string): StoredEvent[] {
    const dateOnly = startDate.split('T')[0];
    return this.db.prepare(`
      SELECT * FROM events WHERE DATE(start_date) = DATE(?)
    `).all(dateOnly) as StoredEvent[];
  }

  /** Action items sharing the deadline day. Deadline-less items have no candidate set. */
  getActionItemsOnDate(deadline: string | null): StoredActionItem[] {
    if (!deadline) return [];
    const dateOnly = deadline.split('T')[0];
    return this.db.prepare(`
      SELECT * FROM action_items WHERE DATE(deadline) = DATE(?)
    `).all(dateOnly) as StoredActionItem[];
  }

  updateEventCalendarId(eventId: number, calendarEventId: string): void {
    this.db.prepare(
      'UPDATE events SET calendar_event_id = ? WHERE id = ?'
    ).run(calendarEventId, eventId);
  }

  updateActionItemCalendarId(actionItemId: number, calendarEventId: string): void {
    this.db.prepare(
      'UPDATE action_items SET calendar_event_id = ? WHERE id = ?'
    ).run(calendarEventId, actionItemId);
  }

  /** Run a function inside a SQLite transaction (auto-rollback on throw). */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  isReminderSent(eventId: number | null, actionItemId: number | null, reminderType: ReminderType): boolean {
    if (eventId) {
      const row = this.db.prepare(
        'SELECT 1 FROM sent_reminders WHERE event_id = ? AND reminder_type = ?'
      ).get(eventId, reminderType);
      return !!row;
    }
    if (actionItemId) {
      const row = this.db.prepare(
        'SELECT 1 FROM sent_reminders WHERE action_item_id = ? AND reminder_type = ?'
      ).get(actionItemId, reminderType);
      return !!row;
    }
    return false;
  }

  private pushIfUnsent(
    into: DueReminder[],
    reminder: DueReminder,
    eventId: number | null,
    actionItemId: number | null,
  ): void {
    if (!this.isReminderSent(eventId, actionItemId, reminder.reminderType)) {
      into.push(reminder);
    }
  }

  saveReminder(
    eventId: number | null,
    actionItemId: number | null,
    reminderType: ReminderType,
    notificationSid: string | null,
  ): void {
    this.db.prepare(`
      INSERT INTO sent_reminders (event_id, action_item_id, reminder_type, notification_sid)
      VALUES (?, ?, ?, ?)
    `).run(eventId, actionItemId, reminderType, notificationSid);
  }

  /**
   * Events on a given calendar day, e.g. '2026-03-15'.
   *
   * Stored dates are naive local ISO strings in the school's timezone, so matching on the
   * date part is exact — no instant arithmetic and no dependence on the host's timezone.
   */
  private getEventsOnDay(day: string): StoredEvent[] {
    return this.db.prepare(`
      SELECT * FROM events
      WHERE DATE(start_date) = ?
        AND dismissed_at IS NULL
      ORDER BY start_date ASC
    `).all(day) as StoredEvent[];
  }

  private getActionItemsDueOnDay(day: string): StoredActionItem[] {
    return this.db.prepare(`
      SELECT * FROM action_items
      WHERE deadline IS NOT NULL AND DATE(deadline) = ?
        AND dismissed_at IS NULL
      ORDER BY deadline ASC
    `).all(day) as StoredActionItem[];
  }

  /** Timed events whose stored wall-clock start falls between two wall-clock bounds. */
  private getTimedEventsBetween(fromLocal: string, toLocal: string): StoredEvent[] {
    return this.db.prepare(`
      SELECT * FROM events
      WHERE all_day = 0
        AND start_date >= ?
        AND start_date <= ?
        AND dismissed_at IS NULL
      ORDER BY start_date ASC
    `).all(fromLocal, toLocal) as StoredEvent[];
  }

  getEmailSubject(messageId: string): string {
    const row = this.db.prepare(
      'SELECT subject FROM processed_emails WHERE message_id = ?'
    ).get(messageId) as { subject: string } | undefined;
    return row?.subject ?? '(unknown)';
  }

  getOrphanedEvents(): StoredEvent[] {
    return this.db.prepare(
      'SELECT * FROM events WHERE calendar_event_id IS NULL AND dismissed_at IS NULL'
    ).all() as StoredEvent[];
  }

  getOrphanedActionItems(): StoredActionItem[] {
    // Items without a deadline never get a calendar event (createActionItemReminder skips
    // them), so retrying them would never converge.
    return this.db.prepare(
      'SELECT * FROM action_items WHERE calendar_event_id IS NULL AND deadline IS NOT NULL AND dismissed_at IS NULL'
    ).all() as StoredActionItem[];
  }

  getDueReminders(now: Date, timezone: string): DueReminder[] {
    const reminders: DueReminder[] = [];

    // "Today" is the calendar day in the school's timezone — not the host's, and not UTC.
    // Stored dates are naive local ISO strings in that same timezone, so a day-to-day
    // comparison is exact. The previous "within 24 hours" test announced tomorrow's events
    // as happening today, and then suppressed the reminder on the day itself.
    const today = formatInTimeZone(now, timezone, 'yyyy-MM-dd');

    for (const event of this.getEventsOnDay(today)) {
      this.pushIfUnsent(reminders, {
        type: 'event',
        reminderType: 'morning_of',
        itemId: event.id,
        title: event.title,
        description: event.description,
        date: event.start_date,
        location: event.location,
      }, event.id, null);
    }

    for (const item of this.getActionItemsDueOnDay(today)) {
      this.pushIfUnsent(reminders, {
        type: 'action_item',
        reminderType: 'deadline_today',
        itemId: item.id,
        title: item.title,
        description: item.description,
        date: item.deadline!,
        location: null,
      }, null, item.id);
    }

    // fifteen_min_before: timed events starting within the next 20 min, or up to 30 min ago
    // so a missed poll cycle still alerts.
    //
    // The SQL bounds are only a coarse prefilter, deliberately far wider than the real
    // window so no candidate can be excluded by a DST shift. minutesUntil is the
    // authoritative check: fromZonedTime turns the stored wall-clock string into a real
    // instant in the school's timezone, so the result no longer depends on the host's
    // timezone — reading it as host-local silently dropped every alert on a UTC host.
    // nowSec truncates sub-second precision to match the second-level resolution of stored start_date strings.
    const wallClock = (offsetMs: number): string =>
      formatInTimeZone(new Date(now.getTime() + offsetMs), timezone, "yyyy-MM-dd'T'HH:mm:ss");
    const PREFILTER_MS = 3 * 60 * 60 * 1000;
    const nowSec = Math.floor(now.getTime() / 1000) * 1000;

    for (const event of this.getTimedEventsBetween(wallClock(-PREFILTER_MS), wallClock(PREFILTER_MS))) {
      const minutesUntil = (fromZonedTime(event.start_date, timezone).getTime() - nowSec) / 60_000;
      if (minutesUntil < -30 || minutesUntil > 20) continue;

      this.pushIfUnsent(reminders, {
        type: 'event',
        reminderType: 'fifteen_min_before',
        itemId: event.id,
        title: event.title,
        description: event.description,
        date: event.start_date,
        location: event.location,
      }, event.id, null);
    }

    return reminders;
  }
  // ---- Telegram feedback ----

  /** Persisted scalars that outlive a process, e.g. the Telegram getUpdates offset. */
  getAppState(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM app_state WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setAppState(key: string, value: string): void {
    this.db.prepare(`
      INSERT INTO app_state (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, value);
  }

  /**
   * The event or action item a Telegram reply refers to, resolved through the message id
   * recorded when the reminder was sent.
   *
   * An item can be reminded about more than once (morning-of, then fifteen-min-before), so
   * each sent message id maps to exactly one item, but one item maps to several ids.
   */
  findFeedbackTarget(telegramMessageId: string): FeedbackTarget | null {
    const reminder = this.db.prepare(
      'SELECT event_id, action_item_id FROM sent_reminders WHERE notification_sid = ? LIMIT 1'
    ).get(telegramMessageId) as { event_id: number | null; action_item_id: number | null } | undefined;

    if (!reminder) return null;

    if (reminder.event_id !== null) {
      const event = this.db.prepare('SELECT * FROM events WHERE id = ?').get(reminder.event_id) as
        | StoredEvent
        | undefined;
      if (!event) return null;
      return {
        kind: 'event',
        id: event.id,
        title: event.title,
        date: event.start_date,
        calendarEventId: event.calendar_event_id,
      };
    }

    if (reminder.action_item_id !== null) {
      const item = this.db.prepare('SELECT * FROM action_items WHERE id = ?').get(reminder.action_item_id) as
        | StoredActionItem
        | undefined;
      if (!item) return null;
      return {
        kind: 'action_item',
        id: item.id,
        title: item.title,
        date: item.deadline,
        calendarEventId: item.calendar_event_id,
      };
    }

    return null;
  }

  /**
   * Stop reminding about an item. The row is kept rather than deleted so it still blocks
   * re-creation when the school re-announces the same thing in a later email.
   */
  dismiss(kind: 'event' | 'action_item', id: number): void {
    const table = kind === 'event' ? 'events' : 'action_items';
    this.db.prepare(
      `UPDATE ${table} SET dismissed_at = datetime('now') WHERE id = ?`
    ).run(id);
    this.logger.info({ kind, id }, 'Item dismissed from feedback');
  }

  isDismissed(kind: 'event' | 'action_item', id: number): boolean {
    const table = kind === 'event' ? 'events' : 'action_items';
    const row = this.db.prepare(
      `SELECT 1 FROM ${table} WHERE id = ? AND dismissed_at IS NOT NULL`
    ).get(id);
    return !!row;
  }

  saveFeedback(feedback: {
    updateId: number;
    target: FeedbackTarget | null;
    text: string;
    dismissed: boolean;
    rule: string | null;
  }): void {
    this.db.prepare(`
      INSERT OR IGNORE INTO feedback
        (telegram_update_id, event_id, action_item_id, text, dismissed, rule)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      feedback.updateId,
      feedback.target?.kind === 'event' ? feedback.target.id : null,
      feedback.target?.kind === 'action_item' ? feedback.target.id : null,
      feedback.text,
      feedback.dismissed ? 1 : 0,
      feedback.rule,
    );
  }

  /** Corrections the parent has taught the extractor, oldest first. */
  getExtractionRules(): string[] {
    const rows = this.db.prepare(
      'SELECT rule FROM extraction_rules ORDER BY id ASC'
    ).all() as { rule: string }[];
    return rows.map((r) => r.rule);
  }

  /** Store a learned rule. Re-teaching the same rule is a no-op rather than a duplicate. */
  saveExtractionRule(rule: string): void {
    const trimmed = rule.trim();
    if (!trimmed) return;
    this.db.prepare('INSERT OR IGNORE INTO extraction_rules (rule) VALUES (?)').run(trimmed);
    this.logger.info({ rule: trimmed }, 'Learned extraction rule');
  }

  // ---- Toddle digest ----

  /** What is remembered about each Toddle assignment from earlier digests, by Toddle id. */
  getToddleItemHistory(): Map<string, ToddleItemHistory> {
    const rows = this.db.prepare(
      'SELECT toddle_id, last_status, first_seen_overdue_at, dismissed_at FROM toddle_items'
    ).all() as {
      toddle_id: string;
      last_status: ToddleStatus;
      first_seen_overdue_at: string | null;
      dismissed_at: string | null;
    }[];
    return new Map(rows.map((r) => [r.toddle_id, {
      lastStatus: r.last_status,
      firstSeenOverdueAt: r.first_seen_overdue_at,
      dismissedAt: r.dismissed_at,
    }]));
  }

  /**
   * Record one digest run atomically: the assignment snapshot, the Telegram message and its
   * item numbers (when one was sent), and the slot. All or nothing, so a crash cannot leave a
   * sent digest whose replies resolve to nothing, or a slot marked done without its history.
   */
  recordToddleDigest(digest: {
    telegramMessageId: string | null;
    assignments: ToddleAssignment[];
    numbers: { number: number; toddleId: string }[];
    slot: string;
    now: string;
  }): void {
    const upsert = this.db.prepare(`
      INSERT INTO toddle_items (toddle_id, title, class_name, last_status, first_seen_overdue_at)
      VALUES (@toddleId, @title, @className, @status, CASE WHEN @status = 'overdue' AND @shown = 1 THEN @now END)
      ON CONFLICT(toddle_id) DO UPDATE SET
        title = excluded.title,
        class_name = excluded.class_name,
        last_status = excluded.last_status,
        first_seen_overdue_at = CASE
          WHEN excluded.last_status = 'overdue' THEN COALESCE(toddle_items.first_seen_overdue_at, excluded.first_seen_overdue_at)
        END
    `);

    // The overdue clock starts when a digest first lists an item, so one hidden by a rule (or cut
    // for length) still shows as new, with a true "overdue since", once it is listed.
    const shown = new Set(digest.numbers.map((n) => n.toddleId));
    this.transaction(() => {
      for (const a of digest.assignments) {
        upsert.run({
          toddleId: a.toddleId, title: a.title, className: a.className, status: a.status,
          shown: shown.has(a.toddleId) ? 1 : 0, now: digest.now,
        });
      }
      if (digest.telegramMessageId !== null) {
        this.insertToddleMessage(
          digest.telegramMessageId,
          'digest',
          digest.numbers.map(({ number, toddleId }) => ({ number, ref: toddleId })),
        );
      }
      this.setAppState(TODDLE_LAST_SLOT_KEY, digest.slot);
    });
  }

  /** Every class name Toddle has sent, alphabetically, for resolving "don't flag Art" replies. */
  getToddleClassNames(): string[] {
    return (this.db.prepare('SELECT DISTINCT class_name FROM toddle_items ORDER BY class_name').all() as { class_name: string }[])
      .map((r) => r.class_name);
  }

  /** Mark a slot as run without a digest (it failed), so it is not retried before the next slot. */
  markToddleSlotHandled(slot: string): void {
    this.setAppState(TODDLE_LAST_SLOT_KEY, slot);
  }

  getToddleLastSlot(): string | null {
    return this.getAppState(TODDLE_LAST_SLOT_KEY);
  }

  /** Record a rules list sent to the parent, so "remove rule N" replies to it resolve. */
  recordToddleRulesList(telegramMessageId: string, ruleIds: number[]): void {
    this.transaction(() => {
      this.insertToddleMessage(
        telegramMessageId,
        'rules',
        ruleIds.map((id, index) => ({ number: index + 1, ref: String(id) })),
      );
    });
  }

  /** The digest or rules list a Telegram message id belongs to, or null if kid-cal did not send it. */
  findToddleMessage(telegramMessageId: string): ToddleMessage | null {
    const message = this.db.prepare(
      'SELECT type FROM toddle_messages WHERE telegram_message_id = ?'
    ).get(telegramMessageId) as { type: ToddleMessage['type'] } | undefined;
    if (!message) return null;

    const rows = this.db.prepare(
      'SELECT number, ref FROM toddle_message_numbers WHERE telegram_message_id = ? ORDER BY number'
    ).all(telegramMessageId) as { number: number; ref: string }[];
    return { type: message.type, numbers: new Map(rows.map((r) => [r.number, r.ref])) };
  }

  /** Title and class of the given assignments, for confirming what a reply changed. */
  getToddleItemSummaries(toddleIds: string[]): Map<string, { title: string; className: string }> {
    const get = this.db.prepare('SELECT title, class_name FROM toddle_items WHERE toddle_id = ?');
    const summaries = new Map<string, { title: string; className: string }>();
    for (const id of toddleIds) {
      const row = get.get(id) as { title: string; class_name: string } | undefined;
      if (row) summaries.set(id, { title: row.title, className: row.class_name });
    }
    return summaries;
  }

  /** Stop flagging these assignments. Rows are kept so later digests can list them as hidden. */
  dismissToddleItems(toddleIds: string[]): void {
    const dismiss = this.db.prepare(
      "UPDATE toddle_items SET dismissed_at = datetime('now') WHERE toddle_id = ? AND dismissed_at IS NULL"
    );
    this.transaction(() => {
      for (const id of toddleIds) dismiss.run(id);
    });
    this.logger.info({ count: toddleIds.length }, 'Toddle items dismissed');
  }

  /** Add a relax rule; an identical active rule is reused rather than duplicated. Returns its id. */
  addToddleRule(type: ToddleRuleType, value: string, sourceText: string): number {
    const existing = this.db.prepare(
      'SELECT id FROM toddle_rules WHERE type = ? AND value = ? AND removed_at IS NULL'
    ).get(type, value) as { id: number } | undefined;
    if (existing) return existing.id;

    const result = this.db.prepare(
      'INSERT INTO toddle_rules (type, value, source_text) VALUES (?, ?, ?)'
    ).run(type, value, sourceText);
    this.logger.info({ type, id: Number(result.lastInsertRowid) }, 'Toddle rule added');
    return Number(result.lastInsertRowid);
  }

  /** Active relax rules, oldest first — the order they are numbered in a rules list. */
  getToddleRules(): ToddleRule[] {
    return this.db.prepare(
      'SELECT id, type, value FROM toddle_rules WHERE removed_at IS NULL ORDER BY id'
    ).all() as ToddleRule[];
  }

  /** Deactivate a rule, keeping its row. False when there was no such active rule. */
  removeToddleRule(id: number): boolean {
    const result = this.db.prepare(
      "UPDATE toddle_rules SET removed_at = datetime('now') WHERE id = ? AND removed_at IS NULL"
    ).run(id);
    return result.changes > 0;
  }

  // ---- Toddle grades ----

  /** The fingerprint last announced (or baselined) for each graded item, by Toddle id. */
  getToddleGradeFingerprints(): Map<string, string> {
    const rows = this.db.prepare('SELECT toddle_id, fingerprint FROM toddle_grades').all() as
      { toddle_id: string; fingerprint: string }[];
    return new Map(rows.map((r) => [r.toddle_id, r.fingerprint]));
  }

  /** Record fingerprints for items just announced, replacing earlier ones. All or nothing. */
  recordToddleGrades(grades: { toddleId: string; fingerprint: string }[], now: string): void {
    this.transaction(() => this.upsertToddleGrades(grades, now));
  }

  /**
   * Replace every stored fingerprint with a silent baseline made with `scheme`, and record the
   * scheme, in one transaction: a crash cannot leave the scheme set without its baseline.
   */
  baselineToddleGrades(grades: { toddleId: string; fingerprint: string }[], scheme: string, now: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM toddle_grades').run();
      this.upsertToddleGrades(grades, now);
      this.setAppState(TODDLE_GRADE_SCHEME_KEY, scheme);
    });
  }

  getToddleGradeScheme(): string | null {
    return this.getAppState(TODDLE_GRADE_SCHEME_KEY);
  }

  isToddleGradeReadFailing(): boolean {
    return this.getAppState(TODDLE_GRADE_FAILING_KEY) === 'true';
  }

  setToddleGradeReadFailing(failing: boolean): void {
    this.setAppState(TODDLE_GRADE_FAILING_KEY, failing ? 'true' : 'false');
  }

  private upsertToddleGrades(grades: { toddleId: string; fingerprint: string }[], now: string): void {
    const upsert = this.db.prepare(`
      INSERT INTO toddle_grades (toddle_id, fingerprint, announced_at) VALUES (?, ?, ?)
      ON CONFLICT(toddle_id) DO UPDATE SET fingerprint = excluded.fingerprint, announced_at = excluded.announced_at
    `);
    for (const { toddleId, fingerprint } of grades) upsert.run(toddleId, fingerprint, now);
  }

  private insertToddleMessage(
    telegramMessageId: string,
    type: ToddleMessage['type'],
    numbers: { number: number; ref: string }[],
  ): void {
    this.db.prepare(
      'INSERT INTO toddle_messages (telegram_message_id, type) VALUES (?, ?)'
    ).run(telegramMessageId, type);
    const insert = this.db.prepare(
      'INSERT INTO toddle_message_numbers (telegram_message_id, number, ref) VALUES (?, ?, ?)'
    );
    for (const { number, ref } of numbers) insert.run(telegramMessageId, number, ref);
  }
}
