import 'dotenv/config';
import { z } from 'zod';

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** "wed,sun" → [3, 0] (JavaScript day numbers, Sunday = 0). */
const weekdayList = z.string().transform((s, ctx) => {
  const days = s.split(',').map((d) => d.trim().toLowerCase().slice(0, 3)).filter(Boolean);
  const unknown = days.filter((d) => !WEEKDAYS.includes(d));
  if (unknown.length > 0 || days.length === 0) {
    ctx.addIssue({ code: 'custom', message: `Unknown day name(s): ${unknown.join(', ') || '(none given)'}` });
    return z.NEVER;
  }
  return days.map((d) => WEEKDAYS.indexOf(d));
});

const configSchema = z.object({
  // IMAP (Yahoo Mail)
  IMAP_HOST: z.string().default('imap.mail.yahoo.com'),
  IMAP_PORT: z.coerce.number().default(993),
  IMAP_USER: z.string(),
  IMAP_PASSWORD: z.string(),

  // School email filtering
  SCHOOL_SENDER_DOMAINS: z.string().transform((s) => s.split(',').map((d) => d.trim().toLowerCase())),
  SCHOOL_SENDER_ADDRESSES: z.string().default('').transform((s) =>
    s ? s.split(',').map((a) => a.trim().toLowerCase()) : []
  ),

  // Require the receiving mail server's Authentication-Results to show a DKIM or SPF pass
  // aligned with the From domain. Set to "false" only if a legitimate school sender reaches
  // you through a forwarder or relay that breaks both.
  REQUIRE_SENDER_AUTH: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),

  // Claude API
  ANTHROPIC_API_KEY: z.string(),
  CLAUDE_MODEL: z.string().default('claude-sonnet-5-5'),

  // Google Calendar
  GOOGLE_SERVICE_ACCOUNT_EMAIL: z.string(),
  GOOGLE_PRIVATE_KEY: z.string().transform((s) => s.replace(/\\n/g, '\n')),
  GOOGLE_CALENDAR_ID: z.string(),

  // Telegram
  TELEGRAM_BOT_TOKEN: z.string(),
  TELEGRAM_CHAT_ID: z.string(),

  // Polling
  POLL_INTERVAL_MINUTES: z.coerce.number().default(5),
  REMINDER_CHECK_INTERVAL_MINUTES: z.coerce.number().default(15),

  // Timezone and reminder settings
  TIMEZONE: z.string().default('America/New_York'),
  MORNING_REMINDER_HOUR: z.coerce.number().min(0).max(23).default(7),

  // Database
  DB_PATH: z.string().default('./kid-cal.db'),

  // Liveness file written each poll cycle; read by scripts/kid-cal-watchdog.sh
  HEARTBEAT_PATH: z.string().default('./kid-cal.heartbeat'),

  // Optional healthchecks.io ping URL, pinged each poll cycle (`/fail` appended on problems)
  HEALTHCHECK_PING_URL: z.string().url().optional(),

  // Grade filtering
  CHILD_GRADE: z.string().default('5'),
  EXCLUDE_KEYWORDS: z.string().default('').transform((s) =>
    s ? s.split(',').map((k) => k.trim().toLowerCase()).filter(Boolean) : []
  ),

  // Subject-line filtering — emails whose subject contains any of these strings are skipped entirely
  BLOCKED_SUBJECT_KEYWORDS: z.string().default('').transform((s) =>
    s ? s.split(',').map((k) => k.trim().toLowerCase()).filter(Boolean) : []
  ),

  // Toddle overdue digest (off unless TODDLE_ENABLED=true)
  TODDLE_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  // Saved Toddle sign-in, written by `npm run toddle:token` — a live credential, owner-only and
  // git-ignored by its suffix. Toddle's sign-in has a bot check, so the daemon cannot sign in itself.
  TODDLE_SESSION_PATH: z.string().default('./kid-cal.toddle-session'),
  TODDLE_DIGEST_DAYS: weekdayList.prefault('wed,sun'),
  TODDLE_DIGEST_HOUR: z.coerce.number().int().min(0).max(23).default(19),
  // Optional short morning brief on the digest days: newly overdue items and what is due today
  TODDLE_MORNING_HOUR: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce.number().int().min(0).max(23).optional(),
  ),

  // Logging
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
}).refine((c) => c.TODDLE_MORNING_HOUR !== c.TODDLE_DIGEST_HOUR, {
  message: 'TODDLE_MORNING_HOUR must differ from TODDLE_DIGEST_HOUR',
  path: ['TODDLE_MORNING_HOUR'],
});

export type Config = z.infer<typeof configSchema>;

let _config: Config | null = null;

export function getConfig(): Config {
  if (!_config) {
    const result = configSchema.safeParse(process.env);
    if (!result.success) {
      console.error('Invalid configuration:');
      for (const issue of result.error.issues) {
        console.error(`  ${issue.path.join('.')}: ${issue.message}`);
      }
      process.exit(1);
    }
    _config = result.data;
  }
  return _config;
}
