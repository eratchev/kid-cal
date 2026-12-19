import { createHash } from 'node:crypto';
import { TELEGRAM_MAX_LENGTH } from '../reminders/telegram.js';
import type { ToddleGrade } from '../types.js';

/**
 * The fingerprint scheme. Bump it whenever `gradeFingerprint`'s input changes (including how
 * client.ts normalises comments): the next read then re-baselines silently instead of
 * announcing every graded item as "updated".
 */
export const GRADE_SCHEME = '1';

/** Teacher comments are cut to this many characters in the message; the full text stays in Toddle. */
const COMMENT_LIMIT = 300;

const HEADER = '📝 Toddle — Newly graded';
const CONTINUED = `${HEADER} (continued)`;

/** A grade to announce, and whether it was announced before with different levels or comment. */
export interface GradeChange {
  grade: ToddleGrade;
  updated: boolean;
}

/** One Telegram message's text and the items it carries, so only sent items are recorded. */
export interface GradeMessage {
  text: string;
  toddleIds: string[];
}

/**
 * A SHA-256 of an item's levels and comment: enough to tell a change, without storing the grade.
 * JSON keeps levels and comment apart, so "A 5" as a level never matches "A 5" as a comment.
 */
export function gradeFingerprint(grade: ToddleGrade): string {
  const canonical = JSON.stringify([grade.criteria.map((c) => [c.label, c.level]), grade.comment]);
  return createHash('sha256').update(canonical).digest('hex');
}

/** Grades that are new, or differ from what was last announced, in read order. */
export function diffGrades(grades: ToddleGrade[], announced: Map<string, string>): GradeChange[] {
  const changes: GradeChange[] = [];
  for (const grade of grades) {
    const previous = announced.get(grade.toddleId);
    if (previous === undefined) changes.push({ grade, updated: false });
    else if (previous !== gradeFingerprint(grade)) changes.push({ grade, updated: true });
  }
  return changes;
}

function shorten(text: string): string {
  if (text.length <= COMMENT_LIMIT) return text;
  const cut = text.slice(0, COMMENT_LIMIT);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

function itemLines({ grade, updated }: GradeChange): string {
  const levels = grade.criteria.map((c) => `${c.label} ${c.level}`).join(' · ');
  let summary: string;
  if (levels) summary = levels;
  else summary = grade.comment ? 'graded' : 'graded, no level or comment shown';
  const line = ` • ${grade.title} — ${summary}${updated ? ' (updated)' : ''}`;
  return grade.comment ? `${line}\n   “${shorten(grade.comment)}”` : line;
}

/**
 * The "Newly graded" message, grouped by class. Split into several messages on item boundaries
 * when it would pass Telegram's limit; each part repeats the header and its class headings.
 */
export function buildGradeMessages(changes: GradeChange[]): GradeMessage[] {
  const byClass = new Map<string, GradeChange[]>();
  for (const change of changes) {
    const list = byClass.get(change.grade.className) ?? [];
    list.push(change);
    byClass.set(change.grade.className, list);
  }

  const messages: GradeMessage[] = [];
  let text = '';
  let toddleIds: string[] = [];
  let currentClass: string | null = null;

  for (const className of [...byClass.keys()].sort((a, b) => a.localeCompare(b))) {
    for (const change of byClass.get(className)!) {
      const lines = itemLines(change);
      const withHeading = `\n\n${className}\n${lines}`;
      let addition = currentClass === className && text ? `\n${lines}` : withHeading;

      if (text && text.length + addition.length > TELEGRAM_MAX_LENGTH) {
        messages.push({ text, toddleIds });
        text = '';
        toddleIds = [];
        addition = withHeading;
      }
      if (!text) text = messages.length === 0 ? HEADER : CONTINUED;
      text += addition;
      toddleIds.push(change.grade.toddleId);
      currentClass = className;
    }
  }
  if (text) messages.push({ text, toddleIds });
  return messages;
}
