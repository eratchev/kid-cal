export interface ParsedEmail {
  messageId: string;
  from: string;
  fromDomain: string;
  /** The topmost Authentication-Results header (added by our own mail provider), or null. */
  authenticationResults: string | null;
  subject: string;
  date: Date;
  textBody: string;
  htmlBody: string;
  cleanText: string; // html-to-text output
}

export interface ExtractedEvent {
  title: string;
  description: string;
  startDate: string; // ISO 8601
  endDate: string | null; // ISO 8601, null for all-day
  allDay: boolean;
  location: string | null;
  sourceEmailId: string;
  sourceEmailSubject: string;
}

export interface ExtractedActionItem {
  title: string;
  description: string;
  deadline: string | null; // ISO 8601
  priority: 'high' | 'medium' | 'low';
  sourceEmailId: string;
  sourceEmailSubject: string;
}

export interface ExtractionResult {
  events: ExtractedEvent[];
  actionItems: ExtractedActionItem[];
  summary: string;
  extractionFailed?: boolean;
}

// Stored types use snake_case to match SQLite column names (better-sqlite3 returns raw columns)
export interface StoredEvent {
  id: number;
  email_message_id: string;
  title: string;
  description: string;
  start_date: string;
  end_date: string | null;
  all_day: number; // SQLite boolean: 0 or 1
  location: string | null;
  calendar_event_id: string | null;
  created_at: string;
  dismissed_at: string | null;
}

export interface StoredActionItem {
  id: number;
  email_message_id: string;
  title: string;
  description: string;
  deadline: string | null;
  priority: 'high' | 'medium' | 'low';
  calendar_event_id: string | null;
  created_at: string;
  dismissed_at: string | null;
}

export interface StoredProcessedEmail {
  messageId: string;
  from: string;
  subject: string;
  processedAt: string;
  status: 'success' | 'failed';
  errorMessage: string | null;
  eventCount: number;
  actionItemCount: number;
}

export type ReminderType =
  | 'week_before'
  | 'day_before'
  | 'morning_of'
  | 'deadline_approaching'
  | 'deadline_today'
  | 'fifteen_min_before';

export interface StoredReminder {
  id: number;
  event_id: number | null;
  action_item_id: number | null;
  reminder_type: ReminderType;
  sent_at: string;
  notification_sid: string | null;
}

export interface DueReminder {
  type: 'event' | 'action_item';
  reminderType: ReminderType;
  itemId: number;
  title: string;
  description: string;
  date: string; // The relevant date (start date or deadline)
  location: string | null;
}

/** An inbound Telegram message from the authorized chat. */
export interface TelegramReply {
  updateId: number;
  text: string;
  /** The reminder this is a reply to, matched against `sent_reminders.notification_sid`. */
  replyToMessageId: string | null;
}

/** The reminder subject an inbound reply refers to. */
export interface FeedbackTarget {
  kind: 'event' | 'action_item';
  id: number;
  title: string;
  date: string | null;
  calendarEventId: string | null;
}

/** What the parent's reply asks kid-cal to do. */
export interface FeedbackVerdict {
  /** Remove the item from the calendar and stop reminding about it. */
  dismiss: boolean;
  /** A durable, generally-worded extraction rule to apply to future emails, or null. */
  rule: string | null;
  /** One short line to send back to the parent. */
  reply: string;
}

// ---- Toddle overdue digest ----

export type ToddleStatus = 'pending' | 'overdue' | 'completed';

/** What kind of work an assignment is, as far as Toddle's own data says. */
export type ToddleKind = 'online_submission' | 'in_class' | 'unclear';

/** One assignment as read from Toddle, normalised. */
export interface ToddleAssignment {
  /** Toddle's own id for the assignment; stable across reads. */
  toddleId: string;
  title: string;
  className: string;
  /** ISO 8601 date or date-time, or null when Toddle gives none. */
  dueDate: string | null;
  status: ToddleStatus;
  /** From Toddle's own data; "unclear" when Toddle did not say. Kind rules never match "unclear". */
  kind: ToddleKind;
}

/** One graded criterion: an objective letter (or "Score", or "Level") and the level given. */
export interface ToddleCriterion {
  label: string;
  level: string;
}

/** Graded work the student can see, as read from Toddle. */
export interface ToddleGrade {
  /** The same id as the assignment's ToddleAssignment.toddleId. */
  toddleId: string;
  title: string;
  className: string;
  /** In a stable order; empty when Toddle graded it without a level (e.g. a checklist). */
  criteria: ToddleCriterion[];
  /** The teacher's remarks as plain text, or null when there are none. */
  comment: string | null;
}

/** What kid-cal remembers about an assignment between digests. */
export interface ToddleItemHistory {
  lastStatus: ToddleStatus;
  /** When a digest first saw it overdue (ISO), or null if it is not currently overdue. */
  firstSeenOverdueAt: string | null;
  dismissedAt: string | null;
}

export type ToddleRuleType = 'class' | 'kind' | 'min_days';

export interface ToddleRule {
  id: number;
  type: ToddleRuleType;
  value: string;
}

/**
 * A Telegram message kid-cal sent that the parent can reply to: a digest (numbers are
 * assignments) or a rules list (numbers are rules).
 */
export interface ToddleMessage {
  type: 'digest' | 'rules';
  /** Number shown in the message → Toddle assignment id (digest) or rule id (rules). */
  numbers: Map<number, string>;
}
