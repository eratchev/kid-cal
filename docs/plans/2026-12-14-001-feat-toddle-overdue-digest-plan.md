---
title: "feat: Toddle overdue digest"
type: feat
status: completed
date: 2026-12-14
origin: docs/brainstorms/2026-12-14-toddle-overdue-digest-requirements.md
---

# feat: Toddle overdue digest

## Summary

Add a Toddle reader to the kid-cal daemon. Twice a week it signs in to Toddle as the parent (email + one-time code read from the Yahoo inbox), reads the child's assignments, and sends one numbered Telegram digest of overdue work grouped by class. Replies to a digest dismiss items or add structured relax rules. The work is gated behind a discovery spike that pins down how Toddle's web app signs in and serves assignment data, because there is no public API to plan against.

---

## Problem Frame

Toddle's per-child assignments view is the only place submission status exists, and the parent has to remember to open it. kid-cal never sees Toddle at all. There is no parent API, so the reader has to drive the parent's own web session (see origin: docs/brainstorms/2026-12-14-toddle-overdue-digest-requirements.md).

---

## Requirements

Carried from the origin document. IDs match the origin.

- **Access and sign-in:** R1 email + one-time-code sign-in; R2 code read from the inbox, Toddle sender only, DKIM/SPF-authenticated, newer than the request; R3 session reuse; R4 session in an owner-only file outside SQLite, session and code never logged, alerted, or pinged, code discarded after sign-in.
- **Reading:** R5 one child's assignments across classes (title, class, due date, status); R6 minimum requests per run.
- **Categorization:** R7 every overdue item flagged by default; R8 grouped by class, labelled with a kind, guessed labels marked; R9 "still overdue since <date>".
- **Digest:** R10 twice a week, configurable days/time; R11 overdue first (new, then still overdue), then due-soon and completed-since-last counts; R12 explicit all-clear only after a successful, non-empty read; R13 hidden section listing rule-hidden and dismissed items by title.
- **Relaxing:** R14 reply adds a rule (kind rules only hide items whose kind came from Toddle data); R15 numbered items, dismiss by number, ask when ambiguous; R16 list and remove rules by reply; R17 replies handled by the daemon's reply loop, configured chat only, Toddle rules separate from email extraction rules.
- **Reliability:** R18 failure alert instead of a digest, reported to the health check; R19 Toddle failure never blocks email processing or reminders; R20 missed runs made up on next start.
- **Acceptance examples:** AE1–AE6 from the origin are carried into the test scenarios below.

**Success criteria (origin Key Decisions):** after about 8 digests, decide alerts vs. stop based on how many flagged items were real misses and how often the reader broke. This is an operational check, not code (see Operational Notes).

---

## Key Technical Decisions

- **KTD1. Run inside the daemon as an isolated, time-boxed step, not as a separate launchd/systemd job.** The origin's reason for a separate job was isolation (R19). The daemon already owns the only Telegram `getUpdates` consumer (`src/reminders/feedback.ts`), so replies must be handled there regardless (R17). Running in-process with its own try/catch, a hard time limit, and a "digest due" check per poll cycle gives the same isolation, gets catch-up after downtime for free (R20: the next cycle after start sees an overdue slot), and avoids a second unit, second health check, and second credentials load. If U1 shows a headless browser is required, the browser part runs as a child process with a hard kill timeout so a hung or memory-heavy browser cannot stall the poll loop. This deviates from the origin's wording, and the user confirmed it at planning time.
- **KTD2. Discovery spike gates the transport choice.** U1 records how sign-in and assignment loading actually work in the parent's own browser session. If Toddle's web app loads assignments from a JSON/GraphQL API reachable with a session cookie or token, the reader is a plain `fetch` client (no new dependency). Only if that fails does the plan add a headless browser dependency. Recorded, sanitized responses become test fixtures.
- **KTD3. Kind labels come only from Toddle fields in v1; no Claude classification.** Items whose kind cannot be derived from Toddle data are labelled "unclear" and are never hidden by kind rules (R8, R14). This avoids teacher-authored text steering a classifier, and keeps the digest deterministic.
- **KTD4. Relax rules are structured, not free text.** Claude turns a digest reply into a structured intent: dismiss item numbers, add a rule of type class / kind / minimum days overdue, list rules, remove a rule, or unclear. Rules are stored in their own table and applied mechanically. This mirrors the structured-output pattern in `src/extraction/feedback.ts` but never touches `extraction_rules`, which is appended to the email extraction prompt (R17).
- **KTD5. Digest replies route by message id, like reminders do.** Each sent digest records its Telegram message id and an item-number → Toddle-item mapping. `processFeedback` checks that mapping before the existing reminder lookup, so a reply to a digest goes to the Toddle handler and everything else is unchanged (R15, R17).
- **KTD6. The one-time code is read in its own short IMAP session through the existing poller and filter code.** It uses `parseEmail` and `isSenderAuthenticated` from `src/email/` (R2), not the school pipeline. Toddle mail is not a school sender, so the main pipeline already skips it; the plan adds a guard so a Toddle domain can never be configured as a school domain.
- **KTD7. Off by default.** A `TODDLE_ENABLED` flag keeps kid-cal running unchanged for anyone without Toddle config, and lets the parent switch the reader off if Toddle objects or the account is at risk.

---

## High-Level Technical Design

Digest run inside a poll cycle (U6), with sign-in (U3, U4) and reply handling (U7):

```mermaid
sequenceDiagram
    participant Loop as Poll loop
    participant Run as Digest runner
    participant Client as Toddle client
    participant IMAP as Yahoo IMAP
    participant DB as SQLite
    participant TG as Telegram

    Loop->>Run: digest due? (last slot vs schedule)
    Run->>Client: read assignments (time-boxed)
    alt saved session valid
        Client-->>Run: assignments
    else session missing or expired
        Client->>Client: request one-time code
        Client->>IMAP: wait for Toddle code email (auth-checked, newer than request)
        IMAP-->>Client: code
        Client->>Client: sign in, save session file (0600)
        Client-->>Run: assignments
    end
    alt read failed or zero assignments in every status
        Run->>TG: failure alert (no secrets)
        Run-->>Loop: problem for health check
    else read ok
        Run->>DB: load item history, rules, dismissals
        Run->>Run: build digest (number, group, hide, counts)
        Run->>TG: send digest
        Run->>DB: record digest, item numbers, slot done
    end

    Note over Loop,TG: Later cycle
    Loop->>TG: getUpdates (existing)
    TG-->>Loop: reply to digest message
    Loop->>DB: digest lookup by replied message id
    Loop->>Loop: Claude → structured intent
    Loop->>DB: dismiss items / add or remove rule (or ask if unclear)
    Loop->>TG: confirmation
```

Overdue item lifecycle across digests (U2, U5, U7):

```mermaid
stateDiagram-v2
    [*] --> NewlyOverdue: first digest that sees it overdue
    NewlyOverdue --> StillOverdue: still overdue at next digest
    StillOverdue --> StillOverdue
    NewlyOverdue --> Hidden: matching rule
    StillOverdue --> Hidden: matching rule
    NewlyOverdue --> Dismissed: reply by number
    StillOverdue --> Dismissed: reply by number
    Hidden --> StillOverdue: rule removed
    NewlyOverdue --> Gone: submitted or no longer overdue
    StillOverdue --> Gone
    Hidden --> Gone
    Dismissed --> Gone
```

Hidden and Dismissed items still appear by title in the digest's hidden section (R13).

---

## Implementation Units

### U1. Discovery spike: Toddle sign-in and assignment data

**Goal:** Learn exactly how the parent web app signs in and loads assignments, decide the transport, and record sanitized fixtures. Also run the origin's pre-planning check.

**Requirements:** Prerequisite for R1–R6, R8, R9, R15; resolves origin assumptions.

**Dependencies:** None.

**Files:**
- Create: `tests/fixtures/toddle/` (sanitized recorded responses: code request, sign-in, assignments list covering overdue, pending, completed, and an empty list)
- Modify: this plan's Open Questions section with findings

**Approach:**
- Parent-assisted: the parent signs in at web.toddleapp.com in their own browser with DevTools open and exports the network log for the sign-in flow and the assignments view. The implementer reads the log; no automated probing of Toddle.
- Record: the code-request and code-submit calls, how the session is carried (cookie or bearer token) and its stated lifetime, the assignments call(s) and their item fields (stable item id, class, due date, status, any submission-type or category field usable for kind), and the Toddle sender address/domain of the code email plus a sample code email's `Authentication-Results`.
- Sanitize fixtures: strip tokens, cookies, names, and the parent's email; replace the child's name.
- Also do the origin's pre-planning check: search the inbox for Toddle mail and check Toddle Family notification settings for an overdue or missed-deadline email.

**Stop conditions (report to the user before continuing):**
- Sign-in needs a CAPTCHA, device approval, or anything a person must do.
- Assignments have no stable per-item id.
- Toddle offers a native overdue email (then the email pipeline may cover most of the value; revisit scope).

**Test expectation:** none -- discovery work; its output is fixtures and recorded decisions consumed by U3–U5 tests.

**Verification:** Transport decision (fetch vs headless browser) and kind-field mapping are written into Open Questions as resolved; fixtures exist and contain no secrets or real names.

---

### U2. Config, schema, and state for Toddle

**Goal:** Add the config, migration, and `StateManager` methods everything else needs.

**Requirements:** R4, R9, R10, R13, R15, R16, R17, R20.

**Dependencies:** U1 (field names for stored items).

**Files:**
- Modify: `src/config.ts`, `src/state/migrations.ts`, `src/state/manager.ts`, `src/types.ts`, `.env.example`
- Test: `tests/config.test.ts`, `tests/state/migrations.test.ts`, `tests/state/manager.test.ts`

**Approach:**
- Config (zod, following existing patterns): `TODDLE_ENABLED` (default false); `TODDLE_EMAIL`; `TODDLE_SENDER_DOMAIN` (from U1); `TODDLE_SESSION_PATH` (default outside the DB file, e.g. next to it with a distinct name); `TODDLE_DIGEST_DAYS` (default two days, e.g. Wednesday and Sunday) and `TODDLE_DIGEST_HOUR` (default evening), interpreted in `TIMEZONE`. When enabled, the Toddle fields are required. Reject config where the Toddle sender domain is also in `SCHOOL_SENDER_DOMAINS`.
- Migration v5 adds tables for: Toddle items (Toddle id, title, class, due date, last status, kind, whether kind came from Toddle data, first-seen-overdue time, dismissed time); sent digests (Telegram message id, sent time, slot); digest item numbers (digest, number, item); Toddle rules (type, value, original reply text, created, removed). The last completed digest slot lives in `app_state`.
- `StateManager` methods: upsert items from a read, look up an item's first-seen-overdue time, record a digest with its number mapping in one transaction, resolve a Telegram message id to a digest's mapping, dismiss items, add/list/remove rules, get/set the last slot.

**Patterns to follow:** existing migrations in `src/state/migrations.ts`; snake_case `Stored*` row types and camelCase app types in `src/types.ts`; `StateManager.transaction`.

**Test scenarios:**
- Migration v5 applies on a v4 database and is a no-op when re-run.
- Config: disabled by default with no Toddle vars; enabled without `TODDLE_EMAIL` fails validation; Toddle domain listed in `SCHOOL_SENDER_DOMAINS` fails validation; digest days parse case-insensitively and reject unknown day names.
- Upserting the same Toddle id twice keeps one row and preserves the first-seen-overdue time.
- Recording a digest stores all number mappings atomically; a failure mid-insert leaves no partial digest.
- Resolving an unknown Telegram message id returns nothing.
- Removing a rule hides it from the active list but keeps the row.

**Verification:** kid-cal starts unchanged with `TODDLE_ENABLED` unset; all state tests pass.

---

### U3. One-time code retrieval from the inbox

**Goal:** After a code is requested, fetch it from Yahoo safely.

**Requirements:** R2, R4, AE4.

**Dependencies:** U1 (sender, code email shape), U2 (config).

**Files:**
- Create: `src/toddle/otp.ts`
- Modify: `src/email/poller.ts` (a fetch-by-sender-since-time method alongside `fetchUnseen`, read-only)
- Test: `tests/toddle/otp.test.ts`, `tests/email/poller.test.ts`

**Approach:**
- Open a short IMAP session per attempt (Yahoo drops idle sessions; see the poller's existing connect/disconnect pattern), search the inbox for messages from the Toddle sender since the request time, parse with `parseEmail`, require `isSenderAuthenticated`, require the message date to be after the request, extract the code with a pattern derived from U1's sample.
- Poll a few times with a short wait, bounded to roughly two minutes total; give up with a typed error.
- Read-only: never mark the code email as read. Never log or return the code anywhere except to the caller.

**Patterns to follow:** `EmailPoller.connect/disconnect`, `withRetry` in `src/retry.ts`, `isSenderAuthenticated` in `src/email/filter.ts`.

**Test scenarios:**
- Happy path: one authenticated Toddle email newer than the request → returns the code.
- A code email older than the request is ignored; a newer one is used.
- Same From address but no aligned DKIM/SPF pass → ignored; with no other email, times out with a typed error.
- Email from a lookalike domain → ignored.
- Two valid code emails after the request → the newest wins.
- No email within the bound → typed timeout error after the bounded number of polls.
- Logger output in all scenarios contains no code value.

**Verification:** The code is returned only for authenticated, fresh Toddle mail, and never appears in logs.

---

### U4. Toddle client: sign-in, session, assignments

**Goal:** Read the child's assignments, reusing a saved session and signing in with a code only when needed.

**Requirements:** R1, R3, R4, R5, R6, R8, AE4.

**Dependencies:** U1 (transport, endpoints, fields), U2, U3.

**Files:**
- Create: `src/toddle/client.ts`, `src/toddle/session.ts`
- Modify: `src/types.ts` (normalized assignment type: Toddle id, title, class, due date, status, kind, kind-from-Toddle flag)
- Test: `tests/toddle/client.test.ts`, `tests/toddle/session.test.ts`

**Approach:**
- Session store: read/write the session file with owner-only permissions (create with mode 0600 and re-check on read; refuse to use a file readable by others). Delete it when Toddle rejects it.
- Read flow: try the saved session; on an auth failure, request one code, get it via U3, sign in, save the session, retry the read once. At most one code request per run.
- Normalize Toddle's response into the assignment type. Kind comes only from Toddle fields identified in U1; anything else is "unclear" with the flag false (KTD3).
- Every request has a timeout. Errors are typed (auth, code timeout, unexpected response shape, network) and carry no session or code data.
- Transport per U1/KTD2. If a headless browser is required, it lives behind the same client interface and runs in a child process with a kill timeout.

**Patterns to follow:** `AbortSignal.timeout` usage in `src/reminders/telegram.ts`; typed results and "never throws secrets" stance of `src/healthcheck.ts`.

**Test scenarios (against U1 fixtures, network mocked):**
- Valid saved session → assignments read, no code requested.
- Expired session → exactly one code requested, sign-in succeeds, session saved, read retried once. Covers AE4.
- Next run after that reuses the new session with no code request. Covers AE4.
- Sign-in rejected after a code → typed auth error, no second code request.
- Response missing expected fields → typed unexpected-shape error (not an empty list).
- Normalization: an item with a Toddle submission-type field gets a kind with the from-Toddle flag set; an item without it is "unclear" with the flag unset.
- Session file created with owner-only permissions; a pre-existing world-readable session file is refused.
- Thrown errors and logs contain no cookie, token, or code.

**Verification:** Fixture-driven tests pass for both the fresh-session and expired-session paths.

---

### U5. Digest builder and formatter

**Goal:** Turn a successful read plus stored history, rules, and dismissals into the digest content. Pure functions, no I/O.

**Requirements:** R7, R8, R9, R11, R12, R13, R14, R15, AE1, AE3, AE6.

**Dependencies:** U2, U4 (types).

**Files:**
- Create: `src/toddle/digest.ts`, `src/toddle/templates.ts`
- Test: `tests/toddle/digest.test.ts`, `tests/toddle/templates.test.ts`

**Approach:**
- Read validity: zero assignments in every status is a failed read, not an all-clear (R12, AE6).
- Flagged = overdue, not dismissed, not matched by an active rule. A kind rule only matches items whose kind came from Toddle data; class rules match the class; minimum-days rules compare days overdue (R14).
- Order: newly overdue first, then still overdue with "since <date>" from the first-seen-overdue time (R9, AE1); grouped by class; each flagged item gets a sequential number (R15).
- Footer: due in the next few days (count) and completed since the last digest (count) (R11); hidden section listing hidden and dismissed items by title (R13).
- All-clear text only when the read was valid and nothing is flagged (R12).
- Telegram's 4096-character limit: if the digest would exceed it, keep all flagged items and truncate the hidden section with "and N more".

**Patterns to follow:** `src/reminders/templates.ts` for message formatting.

**Test scenarios:**
- Covers AE1. An item first seen overdue on Sunday and still overdue on Wednesday is listed as still overdue since Sunday's date.
- Covers AE3. "Ignore in-class work" rule with three in-class items whose kind came from Toddle and one online submission → only the submission is flagged, and the three are listed in the hidden section.
- Covers AE3. An in-class item whose kind was guessed ("unclear") stays flagged under the same rule.
- Covers AE6. Zero assignments in every status → result is a failed read, no digest text.
- Some pending and completed items but none overdue → all-clear text plus counts.
- A dismissed item is not numbered and appears in the hidden section.
- Class rule and minimum-days rule each hide only matching items.
- Numbering is sequential across class groups and matches the mapping returned for storage.
- Oversized digest is truncated in the hidden section only.

**Verification:** Builder output for all AE fixtures matches expected text snapshots.

---

### U6. Digest runner and scheduling in the poll loop

**Goal:** Run the digest when due, isolated from the rest of the cycle, and alert on failure.

**Requirements:** R10, R12, R18, R19, R20, AE2, AE6.

**Dependencies:** U2, U4, U5.

**Files:**
- Create: `src/toddle/runner.ts`, `src/toddle/schedule.ts`
- Modify: `src/index.ts` (one guarded step in the main loop, after `processFeedback` so overnight dismissals apply)
- Test: `tests/toddle/runner.test.ts`, `tests/toddle/schedule.test.ts`, `tests/index.test.ts`

**Approach:**
- Schedule: compute the most recent scheduled slot at or before now in `TIMEZONE`; a digest is due when that slot is later than the last completed slot. After downtime, only the latest missed slot runs once, not every missed slot (R20).
- Runner: read (time-boxed) → validate → build → send → record the digest, mapping, item history, and completed slot in one transaction after Telegram confirms the send.
- Failure: send a short alert that names the failure type, with no secrets, and push a problem string for `pingHealthcheck` (R18). Retry on later cycles at most a few times per slot, spaced out, so a broken sign-in does not request a code every five minutes. Alert once per slot, on the final failed attempt, matching how failed emails alert only on their last attempt.
- Isolation: the step has its own try/catch and overall time limit; nothing it throws reaches the email or reminder steps (R19).

**Patterns to follow:** the main loop's per-step try/catch and `problems` list in `src/index.ts`; last-attempt alerting in `recordFailedEmail`.

**Test scenarios:**
- Schedule: before the first slot of the week → not due; just after a slot → due; same slot already completed → not due; daemon down across two slots → due once, and the latest slot is recorded.
- Schedule across a daylight-saving change in `TIMEZONE` keeps the configured local hour.
- Covers AE2. The client fails to find the assignments view → failure alert sent, no digest, problem reported, slot not marked done.
- Covers AE6. Read returns zero assignments → treated as a failure, same as AE2.
- A failed slot retries on a later cycle but not on the very next one; after the final attempt, exactly one alert is sent.
- Telegram send fails → digest not recorded, slot not marked done.
- Integration (`tests/index.test.ts`): Toddle step throws or hangs past its limit → email processing and reminders in the same cycle still run (R19).
- `TODDLE_ENABLED` false → the step never runs and no Toddle code paths are touched.

**Verification:** With Toddle mocked, the loop sends exactly one digest per slot, and a broken Toddle never stops email processing.

---

### U7. Replies to a digest

**Goal:** Let the parent dismiss items and manage rules by replying to a digest.

**Requirements:** R14, R15, R16, R17, AE3, AE5.

**Dependencies:** U2, U5, U6.

**Files:**
- Create: `src/toddle/feedback.ts` (Claude structured-intent classification and applying it)
- Modify: `src/reminders/feedback.ts` (route a reply whose replied-to message is a digest to the Toddle handler before the reminder lookup; update the help hint)
- Test: `tests/toddle/feedback.test.ts`, `tests/reminders/feedback.test.ts`

**Approach:**
- Classification input: the reply text plus the digest's numbered items (number, title, class, kind). Output (zod structured output, mirroring `src/extraction/feedback.ts`): dismiss a list of item numbers; add a rule (type class / kind / minimum days, with value); list rules; remove a rule by its listed number; or unclear with a clarifying question.
- Apply deterministically: numbers must exist in that digest's mapping; a kind rule value must be one of the known kinds; an unclear or invalid intent changes nothing and the bot asks (R15, AE5).
- A Claude failure leaves everything unchanged and says so, matching the existing feedback behaviour.
- Confirmation message states what changed in plain words. Rules go only to the Toddle rules table (R17).
- The offset handling, chat check, and per-message advance in `processFeedback` stay as they are.

**Patterns to follow:** `processFeedback` and `classifyFeedback` (`src/reminders/feedback.ts`, `src/extraction/feedback.ts`).

**Test scenarios:**
- Covers AE5. "3 was handed in on paper" → item 3 dismissed, later digests show it only in the hidden section.
- Covers AE5. "the essay is done" with two essays listed → bot asks which, nothing dismissed.
- "ignore in-class work" → kind rule added; the next digest hides only in-class items with Toddle-derived kind (with U5, covers AE3).
- "don't flag Art" → class rule added; "only flag after 2 days" → minimum-days rule added.
- "show rules" → numbered list of active rules; "remove rule 2" → rule removed, confirmation sent.
- Number not in the digest (e.g. "9 is done" with 5 items) → nothing changes, bot asks.
- Claude unavailable → nothing changes, parent told.
- Reply to a regular reminder still goes through the existing event/action-item path unchanged.
- Reply from another chat is ignored (existing check, regression test).

**Verification:** Digest replies never create email extraction rules, and an ambiguous reply never dismisses anything.

---

### U8. Documentation

**Goal:** Document setup and behaviour.

**Requirements:** Supports all; R4 (where the session lives).

**Dependencies:** U2–U7.

**Files:**
- Modify: `README.md` (Toddle section: what it does, setup, privacy notes, ToS risk), `CLAUDE.md` (architecture line, key patterns: digest routing by message id, session file, Toddle rules separate from extraction rules), `.env.example`

**Test expectation:** none -- documentation only.

**Verification:** A reader can enable the digest from the README alone.

---

## Scope Boundaries

**Deferred for later (from origin):**
- Instant alerts when an item becomes overdue.
- Grades and teacher feedback.
- Calendar entries for Toddle assignments.
- The Toddle iOS app as a source.

**Not planned (from origin):** more than one child or parent account; any write action in Toddle.

### Deferred to Follow-Up Work

- Claude-assisted kind labelling for items Toddle does not categorize (only if U1 shows most items are "unclear" and the digest proves useful).
- A separate health-check URL for the Toddle step, if the shared check's quick recovery (next email poll pings success) turns out to hide real breakage.

---

## Risks & Dependencies

| Risk | Mitigation |
|---|---|
| Sign-in needs a person (CAPTCHA, device approval) | U1 stop condition; nothing else is built until it passes. |
| Toddle changes its web app | Typed unexpected-shape errors, empty-read guard, and failure alerts (U4–U6); fixtures make the fix quick. |
| Automated access breaches Toddle's terms; account flagged | Personal, low-volume use: at most one code request per run and a few retries per slot. `TODDLE_ENABLED` turns it off at once. |
| Parent signing in elsewhere invalidates the saved session | Handled as an expired session: one new code, then reuse. Repeated loss shows as extra code emails, visible to the parent. |
| Session or code leaks through logs, alerts, or the DB | R4: owner-only file outside SQLite, typed errors without secrets, tests assert no code in logs. |
| Headless browser needed (heavy dependency running remote content next to kid-cal secrets) | Only if U1 forces it; child process with kill timeout; revisit with the user before adding the dependency. |
| Overdue list is mostly noise | Relax rules and dismissals, plus the 8-digest success/stop check. |

---

## Open Questions

**Resolved during planning:**
- Separate job vs in-daemon step → in-daemon, isolated and time-boxed (KTD1).
- How kind is derived → Toddle fields only in v1 (KTD3).
- Relax rules vs email extraction rules → separate, structured table (KTD4).
- How R20 catch-up works → last-completed-slot check in the poll loop (U6).

**Deferred to implementation (answered by U1):**
- Transport: plain HTTP client vs headless browser.
- Toddle's code-request, sign-in, and assignments calls; session carrier and lifetime.
- Which Toddle fields give stable item id, class, status, and kind.
- Toddle's code-email sender domain and code format.

---

## Operational Notes

- Rollout: set `TODDLE_ENABLED=true` after U1–U7 land, then let the first scheduled digest run. Check that the code email arrived and the digest matches the Toddle view by eye.
- Success check (origin): after about 8 digests, count how many flagged items were real misses versus dismissed noise, and how many runs failed. Decide between building instant alerts and switching the reader off.

---

## Sources & Research

- Origin: `docs/brainstorms/2026-12-14-toddle-overdue-digest-requirements.md`.
- Code read: `src/index.ts` (poll loop, per-step isolation, last-attempt alerting), `src/reminders/feedback.ts` and `src/reminders/telegram.ts` (single `getUpdates` consumer, reply anchoring, chat check), `src/extraction/feedback.ts` (structured output pattern), `src/email/filter.ts` (`isSenderAuthenticated`), `src/email/poller.ts` (per-cycle IMAP session), `src/state/migrations.ts`, `src/config.ts`.
- No public documentation exists for Toddle's parent web API; web search found nothing usable, which is why U1 is a discovery spike.
