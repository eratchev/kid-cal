# kid-cal

[![CI](https://github.com/eratchev/kid-cal/actions/workflows/ci.yml/badge.svg)](https://github.com/eratchev/kid-cal/actions/workflows/ci.yml)

School email → Google Calendar + Telegram reminder daemon.

Monitors a Yahoo Mail inbox for school communications, uses Claude to extract structured events and action items, adds them to Google Calendar, and sends Telegram reminders for upcoming deadlines.

Built as a personal productivity tool, but engineered using the same reliability, idempotency, and integration discipline applied to production backend systems.

---

## Why I Built This

Managing school schedules often means:

- Email announcements buried in an inbox
- Manual calendar entry
- Missed updates and deadlines
- Fragmented reminders

Kid-Cal automates that flow. It runs locally as a background service, turning incoming school emails into structured calendar events and pushing Telegram notifications when appropriate.

The goal was not just automation — but building it with strong engineering fundamentals.

---

## How It Works

```mermaid
sequenceDiagram
    participant IMAP as Yahoo IMAP
    participant Filter as Email Filter
    participant Claude as Claude API
    participant DB as SQLite
    participant GCal as Google Calendar
    participant TG as Telegram

    loop Every N minutes
        IMAP->>Filter: Fetch unseen emails
        Filter-->>IMAP: Skip non-school senders
        Filter->>Claude: School email content
        Claude-->>Filter: Events + Action Items (structured)
        Filter->>DB: Dedup check + save
        DB-->>Filter: Not duplicate
        Filter->>GCal: Create calendar events
        Filter->>GCal: Create action item reminders
        GCal-->>Filter: Calendar event IDs
        Filter->>DB: Save calendar IDs
        Filter->>TG: Alert on failure
    end

    loop Every M minutes
        DB->>TG: Morning reminders for upcoming deadlines
    end
```

---

## System Design

### Email Polling and Filtering

`EmailPoller` connects via IMAP and fetches unseen messages each cycle. Read-only — emails are never marked as read or modified. Filtering is two-stage:

- **Sender-level**: Only emails from configured school domains or addresses proceed to extraction. Non-school emails are cached in-memory to avoid re-checking them each cycle.
- **Sender authentication**: The `From` header is free text, so on its own it lets anyone who knows the school's domain put events on the calendar (and spend API calls). A school-matched email must also carry an `Authentication-Results` header showing `dkim=pass` or `spf=pass` for a domain aligned with the `From` domain (equal to it, or a parent or subdomain). Only the topmost such header is trusted: it is added by your own mail provider on delivery, whereas any below it arrived with the message and could have been written by the sender. This does not defend against a compromised school mailbox, or against the mail provider itself. School mail that reaches you through a forwarder or relay that breaks both DKIM and SPF will be skipped with a warning in the log; set `REQUIRE_SENDER_AUTH=false` to fall back to `From`-only matching.
- **Grade-level**: Claude is instructed to extract only content relevant to the child's grade (school-wide events, and content for the child's school level — elementary K-5, middle 6-8 or high 9-12 — where no single grade is called out, are also kept).

### Structured Extraction via Claude

School emails are passed to Claude with a system prompt that instructs it to extract two artifact types:

- **Events** — calendar items with title, dates, location, all-day flag
- **Action Items** — deadlines with title, description, priority, due date

Output is validated against a Zod schema using the Anthropic SDK's structured output mode (`zodOutputFormat`). A post-extraction keyword filter removes any items that slipped through for the wrong grade.

### State Management

SQLite (WAL mode, `better-sqlite3`) tracks seven tables:

| Table | Purpose |
|---|---|
| `processed_emails` | Deduplication — prevents reprocessing the same email; counts attempts so a failed email is retried |
| `events` | Extracted calendar events + their Google Calendar IDs |
| `action_items` | Extracted deadlines + their Google Calendar IDs |
| `sent_reminders` | Which reminders were sent, and the Telegram message id of each |
| `feedback` | Every reply received, and what it changed |
| `extraction_rules` | Corrections taught via Telegram, applied to future extractions |
| `app_state` | Small persisted scalars, e.g. the Telegram update offset |

Cross-email deduplication runs at save time. Schools re-announce the same event across
newsletters and reminder emails, reworded each time, so matching is on meaning rather than
exact wording: candidates are narrowed to the same calendar day, compared by title
(punctuation- and spacing-insensitive, plus one title's identifying words being contained in
the other), and only same-day candidates whose wording diverges entirely are escalated to
Claude for an identity judgement. A failed duplicate check is treated as "not a duplicate" —
a dropped event is worse than a duplicated one.

### Calendar Integration

Events and action items are written to Google Calendar via a service account. Calendar event creation uses deterministic `iCalUID` values derived from the source data, making creation idempotent. If a calendar write fails, the DB record is saved without a `calendar_event_id` and retried on the next poll cycle.

### Reminders

A scheduler runs every N minutes and sends Telegram notifications for action items due within a configurable window and morning digests of same-day deadlines. Alerts are also sent when an email still fails after its last retry and after 8 consecutive IMAP failures.

### Telegram Feedback

Telegram is two-way. Replying to any reminder tells kid-cal what was wrong with it.

The anchor is the Telegram message id stored in `sent_reminders.notification_sid` when the
reminder went out, so a reply resolves back to exactly one event or action item — no guessing
from the reply text about which item is meant. Claude reads the reply and returns two
decisions:

- **Dismiss** — the item is irrelevant, for the wrong grade, a duplicate, already done, or
  cancelled. Its calendar event is deleted and reminders stop. The row is kept, so a later
  email re-announcing the same thing still matches it as a duplicate rather than reviving it.
- **Learn a rule** — the reply states something durable ("my kid is not in grade 7"). The rule
  is stored and appended to the extraction system prompt, where it overrides the general
  heuristics for every future email.

Rules beat keyword lists: `EXCLUDE_KEYWORDS` already contained `7th grade` and still let
`Grade 7 Red Volleyball` through, because substring matching is blind to word order.

Feedback is handled first in each poll cycle, so a dismissal sent overnight suppresses the
morning reminder rather than arriving after it. Only the configured `TELEGRAM_CHAT_ID` is
honoured. The `getUpdates` offset advances per message, so one reply that cannot be handled
is neither retried forever nor able to block the ones behind it. If Claude cannot be reached,
the item is left untouched and the reply says so — a failure never silently deletes anything.

### Toddle Overdue Digest

Optional (`TODDLE_ENABLED=true`). Twice a week — Wednesday and Sunday at 19:00 by default — kid-cal
reads the child's assignments from Toddle and sends one Telegram digest of everything overdue:
newly overdue items first, then those still overdue since an earlier digest, grouped by class
and numbered. A list too long for one Telegram message ends with how many more were left out.
Below that, a "Coming up" list shows every pending assignment due in the next five days,
grouped by due day with its class and kind (not numbered — there is nothing to dismiss), then
how many were completed since the last digest.

Set `TODDLE_MORNING_HOUR` (e.g. `7`) for a short morning brief on the same days: only items newly
overdue since the last digest (numbered, so replies work the same) and what is due today, with
a count of the rest. It always sends, so a missing brief still means something is wrong. It
counts as a digest: the next full digest's "New since last digest" means since the brief.

Toddle has no parent API. kid-cal sends the same two GraphQL queries the parent's To-dos page in
web.toddleapp.com does (plus one for grades), with the parent's own sign-in. That sign-in has a bot check, so kid-cal
cannot sign in by itself: sign in in a browser, copy the `authorization` header of any `graphql`
request from the developer tools, and run `npm run toddle:token`. Toddle's sign-in lasts a
year; kid-cal warns two weeks before it expires and says so plainly if it stops working.

Reply to a digest to tune it:

- **Dismiss** — "3 was handed in on paper" stops flagging item 3.
- **Add a rule** — "ignore in-class work", "don't flag Art", "only flag after 2 days".
  In-class means work Toddle marks as not handed in online. A class rule is matched to the class
  names Toddle uses ("Art" → "Visual Arts 7"); if it matches none or several, kid-cal lists them.
- **See or remove rules** — reply "rules", then reply "remove 2" to the list.

Claude only proposes the action; every number and value is checked against what was sent
before anything changes, and anything unclear is asked about instead. Hidden items are still
listed by title at the end of each full digest, so nothing disappears silently.

Each scheduled digest gets one attempt. If the read fails — or returns no assignments at all,
which is treated as a broken read, never as "nothing overdue" — the parent gets an alert, the
health check is failed, and kid-cal waits for the next scheduled digest rather than retrying
every poll cycle. The Toddle step runs last in the cycle and is time-boxed, so it can never
delay email processing or reminders.

**Newly graded work.** After each digest or morning brief, kid-cal also checks for work the
teacher has graded and released to the student, and sends one "📝 Newly graded" message: class,
title, the criterion levels (e.g. `B 6 · C 7`, or a score) and the teacher's comment, cut at 300
characters. A grade that changes later is sent again, marked "updated". The first check after
setup records every existing grade without sending anything, so only new grades arrive.

Grades are read separately from the digest, so a grade problem never costs you the digest. A
failed grade check alerts once — not every slot — fails the health check each time, and sends
one line when grades are back. If grades go out but can't be saved, you're told they may come
again. kid-cal never writes grades or comments to its log. To spot
changes it stores a hash of each grade it has sent; with levels running only 1–8, a grade without
a comment can be worked out from its hash, so keep `kid-cal.db` as private as the grades.

### Reliability

- Exponential backoff (1s → 4s → 16s) on all external calls
- Orphaned event retry — DB records without `calendar_event_id` are retried each cycle
- Failed email retry — an email whose parsing or extraction fails is retried on the next cycles, up to 3 attempts, before a Telegram alert; the email record and its events and action items are committed in one transaction, so a crash never leaves an email marked processed without its items
- Request timeouts on every external call (Claude, Google Calendar, Telegram), with retries left to one layer so they do not multiply
- Graceful shutdown on `SIGTERM`/`SIGINT` with IMAP disconnect and DB close, both failure-tolerant so a signal always exits 0
- External watchdog — a dependency-free shell job alerts via Telegram if the daemon stops running or stops cycling
- Optional healthchecks.io ping each cycle — alerts from off the machine when pings stop, or when a cycle reports failures
- IMAP failure alerting via Telegram after 8 consecutive failures

---

## Engineering Principles

Even as a personal tool, the system is built with:

**Clear domain boundaries** — Ingestion (IMAP), extraction (Claude), persistence (SQLite), and integration adapters (Google Calendar, Telegram) are fully separated.

**Idempotent sync** — Deterministic calendar IDs, cross-email deduplication, and safe reprocessing mean the daemon can be stopped and restarted without creating duplicate events.

**Explicit integration adapters** — External systems are isolated, allowing notification providers to be swapped (Twilio → Telegram), failure handling to be controlled, and each layer to be tested independently.

**Minimal operational surface** — SQLite for local reliability, no cloud infrastructure required, no UI layer, background execution via `launchd`.

---

## Tech Stack

| Concern | Technology |
|---|---|
| Language | TypeScript (ESM) |
| Email | imapflow, mailparser, html-to-text |
| AI Extraction | Anthropic Claude (structured output + Zod) |
| Calendar | Google Calendar API (service account) |
| Notifications | Telegram Bot API |
| Database | SQLite (better-sqlite3, WAL mode) |
| Config validation | Zod |
| Logging | pino |
| Testing | Vitest |
| Daemon | macOS launchd |

---

## Setup

### Prerequisites

- Node.js 20+
- Yahoo Mail with IMAP enabled and an app password
- Anthropic API key
- Google Cloud service account with Google Calendar API access
- Telegram bot token and chat ID

### Install

```bash
npm install
npm run build
```

### Environment Variables

Copy `.env.example` to `.env` and fill in your values:

```bash
cp .env.example .env
```

| Variable | Required | Description |
|---|---|---|
| `IMAP_USER` | ✓ | Yahoo Mail address |
| `IMAP_PASSWORD` | ✓ | Yahoo app password |
| `SCHOOL_SENDER_DOMAINS` | ✓ | Comma-separated domains (e.g. `school.org`) |
| `SCHOOL_SENDER_ADDRESSES` | | Comma-separated individual addresses |
| `REQUIRE_SENDER_AUTH` | | Require an aligned DKIM/SPF pass for school senders (default: `true`; set `false` to opt out) |
| `ANTHROPIC_API_KEY` | ✓ | Anthropic API key |
| `CLAUDE_MODEL` | | Defaults to `claude-sonnet-5-5` |
| `GOOGLE_SERVICE_ACCOUNT_EMAIL` | ✓ | Service account email |
| `GOOGLE_PRIVATE_KEY` | ✓ | Service account private key |
| `GOOGLE_CALENDAR_ID` | ✓ | Target calendar ID |
| `TELEGRAM_BOT_TOKEN` | ✓ | Telegram bot token |
| `TELEGRAM_CHAT_ID` | ✓ | Telegram chat ID for notifications |
| `CHILD_GRADE` | | Child's grade (default: `5`) |
| `EXCLUDE_KEYWORDS` | | Comma-separated keywords to filter out |
| `POLL_INTERVAL_MINUTES` | | Default: `5` |
| `REMINDER_CHECK_INTERVAL_MINUTES` | | Default: `15` |
| `TIMEZONE` | | Default: `America/New_York` |
| `MORNING_REMINDER_HOUR` | | Hour for morning reminders (default: `7`) |
| `DB_PATH` | | Default: `./kid-cal.db` |
| `HEARTBEAT_PATH` | | Liveness file read by the watchdog (default: `./kid-cal.heartbeat`) |
| `HEALTHCHECK_PING_URL` | | [healthchecks.io](https://healthchecks.io) ping URL, pinged every poll cycle (see [Watchdog](#watchdog)) |
| `TODDLE_ENABLED` | | Send the Toddle overdue digest (default: `false`; see [Toddle Overdue Digest](#toddle-overdue-digest)) |
| `TODDLE_SESSION_PATH` | | Saved Toddle sign-in, written by `npm run toddle:token` (default: `./kid-cal.toddle-session`) |
| `TODDLE_DIGEST_DAYS` | | Digest days, e.g. `wed,sun` (default) |
| `TODDLE_DIGEST_HOUR` | | Local hour of the digest (default: `19`) |
| `TODDLE_MORNING_HOUR` | | Local hour of a short morning brief on the digest days (default: off) |
| `LOG_LEVEL` | | `trace/debug/info/warn/error/fatal` (default: `info`) |

### Commands

```bash
npm run build     # Compile TypeScript
npm run dev       # Run with tsx (no compile step)
npm start         # Run compiled JS
npm test          # Run test suite
npm run logs      # Follow the daemon log, human-readable
npm run logs:errors   # Every error in the log's history
npm run toddle:token  # Save a Toddle sign-in (paste the authorization header) and check it reads
```

---

## Daemon (macOS launchd)

`com.kid-cal.plist` and `com.kid-cal-watchdog.plist` are templates: `__REPO_DIR__` and
`__NODE_BIN__` stand for this checkout's absolute path and the `node` binary to run.
`scripts/install-launchd.sh` fills them in (`NODE_BIN` defaults to the `node` on your `PATH`;
with nvm, that is the version active in your shell), writes the result to
`~/Library/LaunchAgents/`, and (re)loads it. Re-run it after moving the checkout or changing
Node versions. An already-installed copy in `~/Library/LaunchAgents/` keeps working as is — it
is only rewritten when you run the script.

```bash
# Install (or reinstall) the daemon; omit the argument to install the watchdog too
sh scripts/install-launchd.sh com.kid-cal
NODE_BIN=/opt/homebrew/bin/node sh scripts/install-launchd.sh com.kid-cal   # pin a node binary

# Start / stop / restart
launchctl start com.kid-cal
launchctl stop com.kid-cal
launchctl stop com.kid-cal && launchctl start com.kid-cal

# Status (PID + exit code)
launchctl list | grep kid-cal

# Rebuild and restart after code changes
npm run build && launchctl stop com.kid-cal && launchctl start com.kid-cal

# Logs
npm run logs                  # readable live tail (requires jq)
npm run logs:errors           # errors only, whole history
tail -f kid-cal.log           # raw stdout (pino JSON)
tail -f kid-cal-error.log     # stderr — should stay empty

# Uninstall
launchctl unload ~/Library/LaunchAgents/com.kid-cal.plist
```

---

## Daemon (Linux systemd)

Unit files live in `systemd/`. They are **user** units, so no root is needed — `%h` expands
to the home directory, and lingering makes them start at boot without a login.

```bash
# Install
loginctl enable-linger "$USER"
mkdir -p ~/.config/systemd/user
cp systemd/kid-cal.service systemd/kid-cal-watchdog.service systemd/kid-cal-watchdog.timer \
   ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now kid-cal.service
systemctl --user enable --now kid-cal-watchdog.timer

# Start / stop / restart
systemctl --user start kid-cal
systemctl --user stop kid-cal
systemctl --user restart kid-cal

# Status
systemctl --user status kid-cal
systemctl --user list-timers kid-cal-watchdog.timer

# Rebuild and restart after code changes
npm run build && systemctl --user restart kid-cal

# Logs — journald rotates them, so there are no log files to manage
npm run logs                              # readable live tail, reads the journal
npm run logs:errors                       # errors only
journalctl --user -u kid-cal -f           # raw

# Uninstall
systemctl --user disable --now kid-cal.service kid-cal-watchdog.timer
```

`ExecStart` points at `%h/.local/node/bin/node`. If Node is installed elsewhere (`apt install
nodejs` puts it at `/usr/bin/node`), change that one line and `daemon-reload`.

Set the host timezone with `timedatectl set-timezone <zone>` so journal timestamps read
locally. Reminder correctness does **not** depend on it — every reminder path resolves
against `TIMEZONE` from `.env`, and the test suite is run under several host timezones to
keep it that way.

---

## Watchdog

The daemon can only alert you while it is running. A process that cannot start cannot report
that it cannot start — so liveness is checked from outside, by a separate `launchd` job.

`scripts/kid-cal-watchdog.sh` runs every 15 minutes — from a `launchd` job on macOS or a
`systemd` timer on Linux — and sends a Telegram alert when:

- the service is not installed (`launchctl`/`systemctl` does not know it)
- it is installed but not running (crash-looping) — reports the last exit status
- the job is running but has not written a heartbeat in over an hour (hung)

It is POSIX `sh` + `curl` only, with no Node or `node_modules` dependency — that is the point,
since the failure it guards against is a daemon that cannot load its dependencies. Repeat
alerts are throttled to one per 12 hours, a recovery message is sent once the daemon is
healthy again, and staleness is not reported when the machine has simply been asleep.

### healthchecks.io

The watchdog runs on the same machine, so it cannot report the machine itself being down or
offline. Set `HEALTHCHECK_PING_URL` to a [healthchecks.io](https://healthchecks.io) check's
ping URL and the daemon pings it at the end of every poll cycle. If a cycle hit problems
(emails that failed to process, a failed reminder check, an IMAP failure), it pings
`<url>/fail` with the problems as the body, so failures that leave the daemon running still
alert. Once a day it also asks the Anthropic API whether `CLAUDE_MODEL` still exists; a
retired model or revoked API key keeps every ping failing until the config is fixed, even
when no school email arrives. Configure the check with a period matching `POLL_INTERVAL_MINUTES` (5 min) and a grace
time of ~15 minutes.

```bash
# Install (renders the plist template; see Daemon (macOS launchd))
sh scripts/install-launchd.sh com.kid-cal-watchdog

# Run a check by hand
sh scripts/kid-cal-watchdog.sh && echo "no problem detected"

# Uninstall
launchctl unload ~/Library/LaunchAgents/com.kid-cal-watchdog.plist
```

---

## Database Inspection

```bash
sqlite3 kid-cal.db ".headers on" ".mode column" "SELECT * FROM events;"
sqlite3 kid-cal.db "SELECT * FROM action_items;"
sqlite3 kid-cal.db "SELECT * FROM processed_emails;"
sqlite3 kid-cal.db "SELECT * FROM sent_reminders;"
sqlite3 kid-cal.db "SELECT * FROM feedback;"
sqlite3 kid-cal.db "SELECT * FROM extraction_rules;"
sqlite3 kid-cal.db "SELECT * FROM toddle_items;"    # assignments seen by the digest
sqlite3 kid-cal.db "SELECT * FROM toddle_rules;"    # digest rules set by reply
sqlite3 kid-cal.db "SELECT * FROM toddle_grades;"   # grades announced (hash per item)
```

---

## Status

Actively used and evolving personal automation service.

---

## License

MIT
