import { formatInTimeZone } from 'date-fns-tz';
import type { ParsedEmail } from '../types.js';

/**
 * The school level a grade belongs to, using the common US K-5 / 6-8 / 9-12 split, or null
 * when the grade is not one we can place (the prompt then simply omits the school-level line).
 */
function schoolLevel(childGrade: string): { name: string; grades: string } | null {
  const trimmed = childGrade.trim().toUpperCase();
  const grade = trimmed === 'K' ? 0 : /^\d{1,2}$/.test(trimmed) ? Number(trimmed) : NaN;
  if (Number.isNaN(grade) || grade > 12) return null;
  if (grade <= 5) return { name: 'elementary school', grades: 'K-5' };
  if (grade <= 8) return { name: 'middle school', grades: '6-8' };
  return { name: 'high school', grades: '9-12' };
}

/**
 * `learnedRules` are corrections the parent has taught via Telegram replies. They are
 * appended last so they take precedence over the general rules above — a standing
 * correction should win over a default heuristic.
 */
export function buildSystemPrompt(childGrade: string, learnedRules: string[] = []): string {
  const learned = learnedRules.length > 0
    ? `

**Corrections from the parent — these override the rules above:**
${learnedRules.map((rule) => `- ${rule}`).join('\n')}`
    : '';

  const level = schoolLevel(childGrade);
  const levelRule = level
    ? `\n- Relevant to ${level.name} students generally (grades ${level.grades}), where no single grade is called out`
    : '';

  return `You are an expert at extracting calendar events and action items from school emails.

Your job is to analyze emails from schools, teachers, and school administrators to identify:

1. **Events** — anything with a specific date that should go on a parent's calendar:
   - School events (open house, picture day, field trips, concerts, plays)
   - Half days, early dismissals, school closures
   - Parent-teacher conferences
   - Deadlines that have a time component (e.g., "drop off by 9am on Friday")

2. **Action Items** — things a parent needs to DO:
   - Sign and return permission slips
   - Send money for an activity
   - Prepare/bring something (costumes, supplies, food)
   - Register for something
   - Volunteer sign-ups

**Grade filtering — IMPORTANT:**
The parent's child is in grade ${childGrade}. Only extract events and action items that are:
- Specifically for grade ${childGrade}
- School-wide (all grades, whole school, no specific grade mentioned)${levelRule}
Skip events that are clearly targeted at other grades (e.g., "kindergarten field trip", "8th grade graduation").

**Rules:**
- Extract ALL relevant events and action items, even if there are many in one email
- Use the school year context: if a month is mentioned without a year, infer the correct year based on the email date and school year (Aug-Jun)
- For times, use the timezone provided in the user message
- If an event has no specific time, mark it as all_day: true
- Set priority: "high" for required items with deadlines, "medium" for important but flexible, "low" for optional
- If the email contains no relevant events or action items, return empty arrays
- Keep titles concise but specific (include the school/class name if relevant)
- For the summary, write one sentence a busy parent can quickly scan${learned}`;
}

export function buildUserPrompt(email: ParsedEmail, timezone: string): string {
  // Both dates are rendered in the reader's timezone. Using UTC here told Claude it was
  // already tomorrow every evening, which resolved relative dates ("this Friday") a day late.
  return `Today's date: ${formatInTimeZone(new Date(), timezone, 'yyyy-MM-dd')}
Timezone: ${timezone}
Email from: ${email.from}
Email subject: ${email.subject}
Email date: ${formatInTimeZone(email.date, timezone, "yyyy-MM-dd'T'HH:mm:ssXXX")}

--- EMAIL CONTENT ---
${email.cleanText || email.textBody}
--- END EMAIL CONTENT ---

Extract all calendar events and action items from this school email.`;
}
