# kid-cal

School email → calendar + Telegram reminder daemon.

## Architecture

Yahoo IMAP → EmailPoller → EmailFilter → EmailParser → ClaudeExtractor → StateManager (SQLite) → CalendarService (Google) + ReminderScheduler → TelegramService

Telegram is two-way: replies to a reminder come back in via `getUpdates` → `processFeedback` →
`classifyFeedback` (Claude) → dismissal + learned extraction rule.

Optional Toddle digest: `runCycle` → `runToddleDigest` (schedule slot due?) → `ToddleClient`
(GraphQL, saved parent sign-in) → `buildDigest` → Telegram, then the grade check
(`readGrades` → `diffGrades` → "Newly graded" message); replies to the digest route to `handleToddleReply`.

## Build & Run

```bash
npm run build     # TypeScript compile
npm run dev       # Run with tsx (dev)
npm start         # Run compiled JS
npm test          # Run vitest
npm run logs      # Follow daemon log, human-readable (requires jq)
npm run logs:errors   # Errors only (level>=50), whole history
```

## Project Structure

- `src/config.ts` - Zod-validated env config
- `src/email/` - IMAP polling, parsing (mailparser + html-to-text), school sender filtering
- `src/extraction/` - Claude API structured output: extraction, duplicate detection, feedback classification
- `src/calendar/` - Google Calendar service account integration
- `src/reminders/` - Telegram notifications, inbound reply handling, reminder scheduling
- `src/state/` - SQLite (better-sqlite3, WAL mode) state management
- `src/toddle/` - Toddle overdue digest and graded-work messages: GraphQL reader, saved sign-in, schedule, digest text, grades, reply handling

## Key Patterns

- ESM modules (`"type": "module"` in package.json, `.js` extensions in imports)
- Snake_case for DB column names and Stored* types (matches better-sqlite3 raw output)
- CamelCase for application-layer types (Extracted*, Parsed*)
- Deterministic iCalUID for idempotent calendar event creation
- Duplicate detection (`src/extraction/dedup.ts`): same-day candidates → cheap title comparison → Claude identity judgement only when wording diverges; failures count as "not a duplicate"
- Read-only IMAP: emails are never marked as read; dedup via DB `processed_emails` table + in-memory cache for non-school emails
- Failed emails are retried on later cycles until `MAX_EMAIL_ATTEMPTS` (3, `processed_emails.attempt_count`); only the last failure alerts. The email record and its events/action items commit in one `StateManager.transaction`; calendar writes happen after it
- School senders must pass DKIM or SPF aligned with the From domain, read from the topmost `Authentication-Results` header (`REQUIRE_SENDER_AUTH`, default on)
- Orphaned calendar event retry: events and deadline-bearing action items with NULL `calendar_event_id` are retried each poll cycle (deadline-less action items never get a calendar event, so they are excluded)
- Exponential backoff retry (1s, 4s, 16s) for external services (`withRetry` in `src/retry.ts`)
- One IMAP session per poll cycle, closed right after the fetch: Yahoo drops idle sessions, which makes imapflow throw
- Telegram alert after 8 consecutive IMAP failures
- Heartbeat file written each poll cycle (`writeHeartbeat`), checked by the external watchdog
- Optional healthchecks.io ping each poll cycle (`pingHealthcheck`, `HEALTHCHECK_PING_URL`): problems collected during the cycle turn it into a `/fail` ping; never throws. Problems include a once-a-day check that `CLAUDE_MODEL` still exists (`checkModelAvailable`), so a retired model alerts without waiting for a school email
- Errors are logged under the `error` key; the logger registers pino's err serializer for it
- Telegram feedback: replying to a reminder resolves through `sent_reminders.notification_sid`
  to exactly one event or action item. Claude decides whether to dismiss it (`dismissed_at` set,
  calendar event deleted, reminders stop) and whether the reply states something durable worth
  storing in `extraction_rules`, which is appended to the extraction system prompt. Feedback runs
  first in the poll cycle so an overnight dismissal beats the morning reminder. Only the
  configured `TELEGRAM_CHAT_ID` is honoured; the `getUpdates` offset lives in `app_state` and
  advances per message so one bad reply cannot wedge the queue.
- Dismissed items keep their rows so a re-announcement still matches them as duplicates
- Toddle digest (`TODDLE_ENABLED`, off by default): Toddle's sign-in has a Cloudflare bot check, so
  kid-cal never signs in. The parent pastes the web app's `authorization` header into
  `npm run toddle:token`, saved owner-only at `TODDLE_SESSION_PATH` (git-ignored); it lasts a year.
  Never log the token, Toddle error messages, or assignment data — `ToddleError` carries only a code.
  `ToddleClient` sends trimmed copies of the web app's `getMergedChildren` and `getStudentTasks`
  queries. Optional `TODDLE_MORNING_HOUR` adds a second daily slot that sends the short morning
  brief (`buildDigest({ morning: true })`); it is recorded like a full digest. One attempt per
  scheduled slot (`toddle_last_slot` in `app_state`): failures alert and wait for the next slot. A read with zero assignments is a failure, never "nothing overdue".
  Kind rules act only on kinds Toddle supplied (`isStudentSubmissionEnabled`). Digest/rules-list
  replies resolve via `toddle_messages`; relax rules live in `toddle_rules`, separate from
  `extraction_rules`. Synthetic fixtures in `tests/fixtures/toddle/` — never commit real captures
- Toddle grades (`src/toddle/grades.ts`): after a slot's digest, when its assignments read
  succeeded, `readGrades` (its own query and time limit) lists released graded work and a
  "Newly graded" message goes out. `toddle_grades` keeps a SHA-256 fingerprint per item, recorded
  only after its message part is sent. It detects changes; it is not a privacy control (levels
  1–8 without a comment can be recovered from it), so treat kid-cal.db as holding the child's
  grades. Grades and comments stay out of logs, alerts and health-check pings.
  A missing or different `toddle_grade_scheme` re-baselines silently — bump `GRADE_SCHEME` when
  the fingerprint input or comment normalisation changes. Grade-read failures alert once per
  outage (`toddle_grade_read_failing`) and report to the health check every slot.

## Daemon (launchd)

```bash
# Install — the plists are templates (__REPO_DIR__, __NODE_BIN__); this renders and loads them
sh scripts/install-launchd.sh com.kid-cal

# Start/stop/restart
launchctl start com.kid-cal
launchctl stop com.kid-cal
launchctl stop com.kid-cal && launchctl start com.kid-cal

# Check status (PID, exit code, label)
launchctl list | grep kid-cal

# Uninstall
launchctl unload ~/Library/LaunchAgents/com.kid-cal.plist

# Rebuild and restart after code changes
npm run build && launchctl stop com.kid-cal && launchctl start com.kid-cal

# Logs
npm run logs                  # readable live tail
npm run logs:errors           # errors only
tail -f kid-cal.log           # raw stdout (pino JSON)
tail -f kid-cal-error.log     # stderr — should stay empty

# Inspect database
sqlite3 kid-cal.db ".headers on" ".mode column" "SELECT * FROM action_items;"
sqlite3 kid-cal.db "SELECT * FROM processed_emails;"
sqlite3 kid-cal.db "SELECT * FROM events;"
sqlite3 kid-cal.db "SELECT * FROM sent_reminders;"
sqlite3 kid-cal.db "SELECT * FROM feedback;"
sqlite3 kid-cal.db "SELECT * FROM extraction_rules;"   # corrections taught via Telegram
sqlite3 kid-cal.db "SELECT * FROM toddle_grades;"      # Toddle grades announced (fingerprints)
```

## Daemon (Linux systemd)

User units in `systemd/` — no root needed. `%h` expands to the home directory; lingering
(`loginctl enable-linger "$USER"`) makes them start at boot without a login.

```bash
# Install
cp systemd/*.service systemd/*.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now kid-cal.service kid-cal-watchdog.timer

# Start/stop/restart/status
systemctl --user restart kid-cal
systemctl --user status kid-cal

# Rebuild and restart after code changes
npm run build && systemctl --user restart kid-cal

# Logs (journald — rotates itself, no log files)
npm run logs
journalctl --user -u kid-cal -f
```

`ExecStart` uses `%h/.local/node/bin/node`; change that line if Node lives elsewhere.

## Watchdog (launchd + systemd)

External liveness check — the daemon cannot alert on failures that stop it from starting.

```bash
# Install
sh scripts/install-launchd.sh com.kid-cal-watchdog

# Run a check by hand
sh scripts/kid-cal-watchdog.sh

# Status / logs
launchctl list | grep kid-cal-watchdog
tail -f kid-cal-watchdog.log
```

`scripts/kid-cal-watchdog.sh` detects launchd vs systemd at runtime — one script, both
platforms. It is POSIX sh + curl by design — it must keep working when
node_modules is missing, which is the failure it exists to catch. Do not add Node to it.

## Testing

Tests use vitest. Test files mirror src/ structure in tests/.
