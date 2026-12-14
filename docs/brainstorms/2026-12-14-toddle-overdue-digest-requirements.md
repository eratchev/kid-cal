---
date: 2026-12-14
topic: toddle-overdue-digest
---

# Toddle Overdue Digest

## Summary

Add a Toddle reader to kid-cal that runs on its own schedule (twice a week to start), signs in to Toddle as the parent using the one-time code delivered to the inbox kid-cal already reads, and sends one Telegram digest of the child's overdue assignments, grouped into categories. The parent relaxes what counts as "missing" by replying to the digest.

---

## Problem Frame

The school runs assignments through Toddle (web.toddleapp.com and the Toddle Family iOS app). The only place a parent can see whether work was actually submitted is Toddle's per-child "Assignments and deadlines" view (pending / overdue / completed), which means remembering to open it. kid-cal already turns school *email* into calendar entries and Telegram reminders, but it would never surface a Toddle message: Toddle's sender is not on its school-sender allowlist, and kid-cal records only allowlisted mail, so whether Toddle emails the parent at all is unknown. Toddle's published family notification options do not appear to include an overdue alert. Missing work is therefore discovered late, if at all.

Toddle offers no parent-facing API; its integrations (e.g. via Edlink) are school-level. Reading the parent's own view, signed in as the parent, is the only source of submission status.

---

## Key Decisions

- **Lives in kid-cal, runs as a separate scheduled job.** The hard parts — reading the one-time code from the Yahoo inbox, Telegram delivery, reply-driven corrections, health checks — already exist in kid-cal; a separate repo would duplicate all of them. Fetching and sending the digest runs outside the email poll loop, so a Toddle breakage cannot stall email processing. Replies to the digest are still handled by the running kid-cal daemon's existing reply handling, because a Telegram bot supports only one reader of incoming replies.
- **Digest first, alerts later.** A twice-weekly digest proves whether Toddle's overdue list is trustworthy before anything pings in real time. After about 4 weeks (8 digests), instant alerts are worth building if most flagged items (after relax rules) were genuinely missing work the parent acted on. If most were noise that had to be dismissed, or the reader broke more than once, stop and fall back to checking the Toddle view by hand.
- **Start strict, relax by reply.** Every overdue item is flagged initially. Rather than guessing up front which items are noise (in-class work, paper submissions, items teachers never close), the parent trims them by replying, in the same spirit as kid-cal's email corrections. Because one digest lists many items, each item carries a short number the parent refers to.
- **Never a false all-clear.** If the reader cannot sign in, cannot read the assignments view, or reads an implausibly empty view, the parent gets a failure alert, not an empty "nothing overdue" digest.
- **Nothing hidden invisibly.** Anything a rule or dismissal hides is still listed by title, so a misapplied rule is visible.
- **Read-only toward Toddle.** The reader only views; it never submits, comments, marks, or changes anything in Toddle.

---

## Requirements

**Access and sign-in**

- R1. The reader signs in to Toddle as the parent using the parent's email and the one-time code Toddle sends to that email.
- R2. The one-time code is retrieved automatically from the inbox kid-cal already monitors (the Toddle login email is the same Yahoo address). A code is accepted only from Toddle's sender, only when the message passes the same DKIM/SPF sender authentication kid-cal applies to school mail, and only if it arrived after the reader's own request.
- R3. A still-valid Toddle session is reused across runs, so a new one-time code is requested only when needed.
- R4. The Toddle login email lives with kid-cal's existing secrets. The Toddle session is stored in a file readable only by the owner, outside the SQLite database. The session and one-time code are never written to logs, Telegram alerts, or health-check pings, are never sent anywhere but Toddle, and the code is not kept after sign-in.

**Reading assignments**

- R5. Each run reads the one child's assignments across all classes, including at minimum: title, class/subject, due date, and status (pending / overdue / completed).
- R6. The reader makes the minimum requests needed for one snapshot per run (low-volume, personal use).

**Categorization**

- R7. Every overdue item is included by default.
- R8. Overdue items are grouped by class/subject, and each item is labelled with a kind that helps the parent judge it (for example: expects an online submission, in-class or offline work, assessment, unclear). A label is marked as guessed when it is not derived from Toddle's own data.
- R9. Each item shows how long it has been overdue. An item that was already overdue in a previous digest is marked as "still overdue since <date>" rather than presented as new.

**Digest**

- R10. A digest is sent to the existing kid-cal Telegram chat twice a week; days and time are configurable (default: one weekday evening and Sunday evening, in kid-cal's configured timezone).
- R11. The digest leads with overdue items (newly overdue first, then still overdue), followed by a short count of items due in the next few days and items completed since the last digest.
- R12. When nothing is overdue, the digest says so explicitly — and only when the reader successfully read the assignments view on that run. A read counts as successful only if it returned at least one assignment in any status (pending, overdue or completed); a read with no assignments at all is treated as a failure under R18.
- R13. The digest ends with a short "hidden" section listing, by title, the overdue items hidden by the parent's rules or dismissals, so nothing disappears silently.

**Relaxing the rules**

- R14. The parent can reply to a digest in plain language to relax what gets flagged (for example "ignore in-class work", "don't flag Art", "only flag after 2 days"). The rule applies to future digests. A rule based on the kind of work hides only items whose kind comes from Toddle's own data; items with a guessed kind stay visible, marked "unclear".
- R15. Each overdue item in a digest carries a short number. The parent can reply referencing that number to dismiss a specific item (e.g. "3 was handed in on paper"); it no longer appears among flagged items in later digests. If the reply does not clearly identify one item, the bot asks which item is meant instead of dismissing anything.
- R16. The parent can ask to see the active rules and remove one by reply.
- R17. Replies are processed by the running kid-cal daemon's existing reply handling, not by the scheduled digest job, and only replies from the configured Telegram chat are honoured. Toddle rules and dismissals are kept separate from email extraction rules.

**Reliability**

- R18. A failure to sign in, retrieve the code, or read the assignments view produces a Telegram failure alert instead of a digest, and is reported to kid-cal's existing health check.
- R19. A Toddle failure never blocks or delays kid-cal's email processing or reminders.
- R20. A missed scheduled run (machine asleep, daemon down) is made up on the next start rather than skipped silently.

---

## Acceptance Examples

- AE1. **Covers R9.** Given an item was listed as overdue in Sunday's digest and is still unsubmitted on Wednesday, when Wednesday's digest runs, then it appears under "still overdue since Sunday's date", not as newly overdue.
- AE2. **Covers R12, R18.** Given Toddle changed its web app and the reader cannot find the assignments view, when the scheduled run happens, then the parent receives a failure alert and no "nothing overdue" digest is sent.
- AE3. **Covers R14, R13.** Given the parent replied "ignore in-class work", when the next digest runs with three overdue in-class items and one overdue online submission, then only the online submission is flagged and the hidden section lists the three in-class items by title. An item whose "in-class" kind was guessed rather than read from Toddle stays flagged, marked "unclear".
- AE4. **Covers R2, R3.** Given the saved Toddle session has expired, when a run starts, then the reader requests a new code, picks up only the code that arrived after its request, signs in, and the next run reuses that session without requesting another code.
- AE5. **Covers R15.** Given the parent replied "3 was handed in on paper" to a digest, when later digests run, then item 3 is not flagged while it stays overdue in Toddle (it appears only in the hidden section). Given the parent replied "the essay is done" and two listed items are essays, then the bot asks which one and dismisses nothing.
- AE6. **Covers R12, R18.** Given the reader signs in successfully but the assignments view returns no items in any status, when the run completes, then the parent receives a failure alert, not "nothing overdue".

---

## Scope Boundaries

**Deferred for later**

- Instant alerts when an item becomes overdue (next step once the digest proves reliable).
- Grades and teacher feedback.
- Adding Toddle assignments to Google Calendar, possibly via Toddle's own email notifications fed through kid-cal's existing email pipeline.
- Using the Toddle iOS app as a source (the web app is the source).

**Not planned**

- More than one child, or multiple parent accounts.
- Any write action in Toddle.

---

## Dependencies / Assumptions

- The Toddle login email is the same Yahoo inbox kid-cal reads over IMAP (confirmed by the user).
- Pre-planning check (before committing to the web reader): search the full Yahoo inbox for any Toddle mail, confirm in Toddle Family notification settings that no overdue or missed-deadline notification exists, and open the overdue view once to see roughly how many items are real misses versus noise. If a native overdue email exists, prefer feeding it through kid-cal's email pipeline.
- Assumption (unverified): Toddle's email-code sign-in can be completed unattended (no CAPTCHA or device verification).
- Assumption (unverified): each assignment has an identifier that stays the same across runs (needed for R9 and R15).
- Assumption (unverified): a Toddle web session stays valid long enough that one-time codes are needed only occasionally.
- Assumption (unverified): the parent's Toddle web view exposes per-item status for the child across all classes, as Toddle's family help articles describe.
- Assumption (unverified): the school uses Toddle submissions for enough homework that the overdue list carries real signal once noise is relaxed away.
- Risk: there is no official parent API, so this reads Toddle's web app as the parent. This may conflict with Toddle's terms of service, and any redesign of the web app will break the reader until updated.
- The user's current workaround (how missing work is discovered today) was not captured.

---

## Outstanding Questions

**Deferred to Planning**

- How to read the parent view robustly (Toddle's own web data requests vs. a rendered page), and what that adds to kid-cal's dependencies.
- How the twice-weekly schedule is triggered alongside the existing launchd-managed daemon.
- How the "kind" label in R8 is derived (Toddle fields where available, Claude classification otherwise).
- How relax rules relate to kid-cal's existing email extraction rules (shared mechanism vs. separate list).

---

## Sources

- kid-cal existing pipeline and conventions: `README.md`, `CLAUDE.md` (IMAP read-only polling, Telegram reply feedback, healthchecks, heartbeat).
- Toddle family tracking (pending / overdue / completed view): https://coda.io/@arti-gupta/toddle-2-0-help-center-content/how-can-i-track-my-childs-learning-as-a-family-member-on-toddle--330
- Toddle email notifications: https://help.toddleapp.com/en/articles/9720184-email-notifications-on-toddle
- Toddle family notification settings: https://help.toddleapp.com/en/articles/9545962-how-can-i-view-and-manage-notifications-on-toddle-as-a-family-member
- Toddle API scope via Edlink (school-level, no parent API): https://ed.link/docs/providers/toddle/functionality
