---
title: "feat: Toddle graded-work notifications"
type: feat
status: completed
date: 2026-12-19
origin: docs/brainstorms/2026-12-19-toddle-graded-notifications-requirements.md
---

# feat: Toddle graded-work notifications

## Summary

After each successful Toddle digest or morning-brief read, kid-cal also reads the child's graded work. It compares each item against what it last announced and sends one separate "Newly graded" Telegram message (split into parts only when it exceeds `TELEGRAM_MAX_LENGTH`) listing new and updated grades: class, title, 1–8 criterion levels and the teacher comment. The grade read is a separate, time-boxed request that can never fail the digest. A discovery step comes first, to pin down where Toddle serves levels, comments and graded tests to a parent.

---

## Problem Frame

The parent finds out about grades late, by checking Toddle by hand. kid-cal already reads Toddle twice per school day for the overdue digest, but the reader ignores grades, and no code yet knows where a parent's session can see criterion levels or comments (see origin: docs/brainstorms/2026-12-19-toddle-graded-notifications-requirements.md).

---

## Requirements

Carried from the origin document. IDs match the origin.

- **Detecting graded work:** R1 compare grade data against the version last announced, with baseline items counting as announced; R2 newly graded = first time Toddle marks it graded, with or without levels or a comment; updated = levels or comment differ from the version last announced; R3 silent first-run baseline, done after the first successful grade read even if it finds no graded items; R4 grades are processed whenever the read succeeds, even if the digest then fails to send. An empty read counts as failed; a failed read announces nothing and changes nothing, and the existing failure alert is the only alert. A grade-read failure on its own (digest fine) alerts once per outage, as decided at planning time (KTD7).
- **The message:** R5 one separate "Newly graded" message when there is something new, nothing otherwise; R6 class, title, level per criterion, comment; R7 updated items marked "updated"; R8 graded with no level and no comment is still listed; R9 long comments shortened, attachments and rubric text left out.
- **Reliability and privacy:** R10 grade failures never stop the digest or block email. A missing, malformed or forbidden grade field, or a slow grade fetch, must not fail the assignments read, and an unsent grades message is retried on the next read; R11 grades and comments never reach logs, alerts or pings; R12 replies to a grades message change nothing; R13 read-only towards Toddle.
- **Hard gate (origin Dependencies):** readable criterion levels and coverage of graded tests are required. If discovery shows either is out of reach, stop and ask the parent. If only comments are out of reach, ship with levels only.
- **Acceptance examples:** AE1–AE5 from the origin are carried into the test scenarios below.

---

## Key Technical Decisions

- **KTD1. A separate grade read, after the digest read, with its own time limit.** Today `ToddleClient.query` turns any GraphQL error or schema mismatch into `ToddleError('unexpected_response')`, and the whole read shares one 4-minute signal (`src/toddle/client.ts`, `src/toddle/runner.ts`). Adding grade fields to `getStudentTasks` would let a grade-field change kill the digest, so grades get their own query, their own zod schema and their own timeout (R10). The cost is at least one extra Toddle request per read, which the parent accepted at planning time; this bends the origin's "no extra traffic" decision.
- **KTD2. Discovery from one capture the parent makes; no probing with the saved sign-in.** The parent saves the class-details page's GraphQL request and response from browser developer tools to a file outside the repo. That capture pins the query and response shape. Only trimmed, synthetic fixtures are committed, matching the existing `tests/fixtures/toddle/` rule. The same pattern served the digest (see `docs/plans/2026-12-14-001-feat-toddle-overdue-digest-plan.md`, KTD2).
- **KTD3. Store a fingerprint per item, not the grade itself.** Change detection only needs "is this different from what was announced". Each item keeps the Toddle id and a SHA-256 of its normalised levels and comment (`node:crypto`). The message text is built from the current read, so no comment text and no levels are stored at rest. This also answers the security reviewer's storage concern. A fingerprint scheme version is stored in `app_state`. When the code's version differs (an `html-to-text` upgrade, a formatting change, or adding comments after a levels-only start), the next successful grade read re-records every fingerprint silently and announces nothing, so a format change never floods the parent with "updated".
- **KTD4. Comments are normalised before fingerprinting and display.** Rich text goes through `html-to-text` (already a dependency, used in `src/email/parser.ts`) with whitespace collapsed. A formatting-only change in Toddle then doesn't produce a false "updated".
- **KTD5. The first-run state is an explicit flag, not "no rows yet".** An `app_state` key is set after the first successful, complete grade read (not merely a successful assignments read), even when that read finds zero graded items (R3). Until the flag is set, the read records fingerprints and announces nothing; after it, every read announces new grades.
- **KTD6. Fingerprints advance only after a confirmed send.** The grades message is retried on the next read if it fails to send (R10). This deliberately differs from the digest, which never resends because a failed send may have arrived anyway: an occasional repeated grade costs less than a missed one. A long message is split at `TELEGRAM_MAX_LENGTH`. Fingerprints for an item are recorded only once every part carrying it was sent.
- **KTD7. A grade-read failure alerts once per outage, reports to the health check every time, and never touches the digest's slot bookkeeping.** Every failed grade check logs a code only and adds a health-check problem. Telegram gets one line on the first failure of an outage and one when grades are read successfully again, tracked by an `app_state` flag, so a lasting breakage doesn't alert twice per school day. Grade checks never mark or re-open a digest slot. (Parent's choice at planning time; the origin R4 is updated to match.)
- **KTD8. No new reply handling.** A reply to a grades message misses both `findToddleMessage` and `findFeedbackTarget`, so `processFeedback` already answers "I could not match that message to a reminder" and changes nothing (R12, `src/reminders/feedback.ts`).

---

## High-Level Technical Design

One digest slot, with the grade step added (U5):

```mermaid
sequenceDiagram
    participant Run as runToddleDigest
    participant Client as ToddleClient
    participant State as StateManager
    participant TG as Telegram

    Run->>Client: readAssignments (existing, own timeout)
    alt read failed or empty
        Run->>TG: existing failure alert
        Note over Run: no grade step (R4)
    else read ok
        Run->>TG: digest or brief (existing)
        Note over Run: grade step runs whether or not that send succeeded
        Run->>Client: readGrades (separate query, own timeout)
        alt grade read failed
            Run->>TG: grade-check alert (first failure of an outage only)
        else baseline flag not set
            Run->>State: record fingerprints and set flag (nothing sent)
        else new or changed items
            Run->>TG: Newly graded message (split if long)
            Run->>State: record fingerprints of sent items
        end
    end
```

Grade item lifecycle against stored fingerprints:

```mermaid
stateDiagram-v2
    [*] --> Unseen
    Unseen --> Baseline: first run (flag unset)
    Unseen --> Announced: graded and sent
    Baseline --> Announced: levels or comment change, sent as updated
    Announced --> Announced: change, sent as updated
    Announced --> Announced: same fingerprint (nothing sent)
```

---

## Implementation Units

### U1. Discovery: where a parent sees levels, comments and graded tests

**Goal:** Pin down the GraphQL operation (or operations) that returns graded items with criterion levels and teacher comments for a parent, check that graded tests are included, and turn the capture into synthetic fixtures. This unit gates everything after it.

**Requirements:** hard gate; R2, R6, R8

**Dependencies:** none

**Files:**
- Create: `tests/fixtures/toddle/grades-page1.json`, `tests/fixtures/toddle/grades-page2.json` (synthetic, trimmed to the fields the reader uses)
- Create: `tests/fixtures/toddle/grades-ungraded-and-empty.json` (graded with no level and no comment; partially released criteria)

**Approach:**
- The parent signs in at web.toddleapp.com, opens a class's classroom-details page for an item with a known grade and comment, and saves the GraphQL request and response from the Network tab to a file outside the repo, with the `authorization` header removed.
- From the capture, record: the operation name and minimal fields; how criteria are labelled (A–D) and how levels are represented; where the comment lives and whether it is rich text; what marks an item graded (status, presence of a level, or a release flag); whether the operation is per class or per child, and how it pages; and whether tests appear alongside assignments.
- **Go/no-go:** if levels or graded tests are not in any parent-visible operation, stop and ask the parent before U2. If comments are missing but levels are present, continue with levels only and note it in U4's message format.
- Fixtures use invented ids, titles and comments. The real capture is deleted once the fixtures exist.

**Test expectation:** none, because this unit produces fixtures and decisions, not behaviour. Its output is consumed by U2's tests.

**Verification:** fixtures exist with invented data only; the query shape, the "graded" signal and the request count per read are written down in the U2 code comments; the go/no-go result is recorded in the PR description.

---

### U2. Client: a separate, isolated grade read

**Goal:** Add a grade read to the Toddle client that returns normalised graded items, and whose failure can never affect `readAssignments`.

**Requirements:** R2, R6, R8, R10, R11, R13

**Dependencies:** U1

**Files:**
- Modify: `src/toddle/client.ts` (new query constant, zod schema, `readGrades(signal)` method, mapping to the normalised type)
- Modify: `src/toddle/runner.ts` (add `readGrades` to the `ToddleReader` interface)
- Modify: `src/types.ts` (normalised graded-item type: Toddle id, title, class name, criteria with label and level, comment or null)
- Test: `tests/toddle/client.test.ts`

**Approach:**
- Reuse `query()` for transport, auth detection and code-only errors, and `readScope` for the child, year and course ids. No new credentials or endpoints beyond the operation U1 found.
- The grade schema is separate from `tasksSchema`. Fields that can legitimately be absent (comment, an unreleased criterion) are nullish, so a partly graded item parses instead of failing the read.
- Normalise comments to plain text (KTD4) and keep criteria in a stable label order, so fingerprints in U3 are deterministic.
- If U1 shows one request per class, read every class in `readScope`'s course ids on every run, never a subset. Bound pages per class with a `MAX_PAGES`-style guard that throws `ToddleError('unexpected_response')` when exceeded, as `readTasks` does. A failure on any one class fails the whole grade read, so baseline recording and diffing only ever see a complete read. Report the per-read request count in the PR.

**Patterns to follow:** `readTasks` paging and cursor-loop guard; `toAssignment` mapping; GraphQL error logging limited to the operation name.

**Test scenarios:**
- Happy path: fixture pages map to graded items with class, title, criteria levels in label order, and plain-text comment.
- Edge: an item marked graded with no level and no comment maps to an item with empty criteria and a null comment (R8).
- Edge: a rich-text comment with markup and extra whitespace is normalised to the same text as its plain equivalent.
- Edge: partially released criteria map only the released ones.
- Failure: a GraphQL error on the grade query raises `ToddleError('unexpected_response')` and the error carries no response text.
- Failure: a 401 raises `ToddleError('auth')`; a repeated cursor raises `unexpected_response`.
- Integration: `readAssignments` against the existing fixtures is unchanged when the grade fixture is malformed (the two reads share no schema).

**Verification:** client tests pass with synthetic fixtures; no grade field appears in `TASKS_QUERY`.

---

### U3. State: grade fingerprints and the baseline flag

**Goal:** Persist what was last announced per item, as a fingerprint, plus the first-run flag.

**Requirements:** R1, R3, R4, R10, R11

**Dependencies:** none (can land alongside U2)

**Files:**
- Modify: `src/state/migrations.ts` (migration 6: grade fingerprint table keyed by Toddle id, with the fingerprint and when it was announced)
- Modify: `src/state/manager.ts` (read fingerprints; record a batch of fingerprints atomically; get and set the baseline flag, the fingerprint scheme version and the grade-outage flag in `app_state`)
- Test: `tests/state/manager.test.ts` (or the existing Toddle state tests next to it)

**Approach:**
- The fingerprint is computed outside the manager (U4), so the manager stores opaque strings and never sees levels or comments.
- Recording a batch and, on a first run or scheme-version change, setting the flag and version happen in one `StateManager.transaction`, so a crash can't leave the flag or version set without its baseline.
- Snake_case columns, following the existing Toddle tables.

**Patterns to follow:** migration 5's Toddle tables; `recordToddleDigest`'s single transaction; the `TODDLE_LAST_SLOT_KEY` handling in `app_state`.

**Test scenarios:**
- Happy path: recording fingerprints then reading them back returns the same map.
- Edge: re-recording an item overwrites its fingerprint (an update).
- Edge: the baseline flag is unset on a fresh database and set after a baseline record, including one with zero items.
- Edge: a silent re-baseline with a new scheme version replaces all fingerprints and stores the new version in one transaction.
- Integration: migration 6 applies to a database at version 5 with existing Toddle rows untouched.

**Verification:** migration runs on a copy of a version-5 database; manager tests pass.

---

### U4. Diff and message text

**Goal:** Pure functions that decide which items are new or updated, and build the "Newly graded" message text.

**Requirements:** R2, R5, R6, R7, R8, R9, R11

**Dependencies:** U2 (types)

**Files:**
- Create: `src/toddle/grades.ts`
- Test: `tests/toddle/grades.test.ts`

**Approach:**
- Fingerprint = SHA-256 of a canonical string of label:level pairs plus the normalised comment.
- Diff against the stored map: no stored entry → new; different fingerprint → updated; same → skipped.
- Group by class like the digest does. Each line shows the title, then the criteria levels (e.g. "B 6 · C 7"), an "updated" marker where it applies, and the comment shortened to 300 characters (on a word boundary) with an ellipsis. An item with no levels and no comment says "graded — no level or comment shown".
- Split into several messages at `TELEGRAM_MAX_LENGTH` on item boundaries, and return which item ids each part carries (for KTD6).
- Plain text only: `sendNotification` sends no `parse_mode`, so teacher text cannot inject markup.

**Patterns to follow:** `src/toddle/digest.ts` (class grouping, length handling, `TELEGRAM_MAX_LENGTH`).

**Test scenarios:**
- Covers AE1. A new item with criteria B 6, C 7 and a comment renders the class, title, levels and comment.
- Covers AE2. An item whose stored fingerprint differs renders with "updated" and the new level and comment.
- Covers AE5. All items match their stored fingerprints, so the diff is empty and no message is built.
- Edge: no levels and no comment renders the "no level or comment shown" line (R8).
- Edge: a comment longer than the limit is shortened with an ellipsis; a comment that differs only in markup or whitespace gives the same fingerprint.
- Edge: enough items to exceed `TELEGRAM_MAX_LENGTH` split into parts on item boundaries, each part under the limit, and the item ids per part cover every item once.

**Verification:** pure-function tests pass; output reviewed against the fixtures by eye.

---

### U5. Runner: the grade step inside the digest slot

**Goal:** Run the grade step after a successful assignments read, isolated from the digest in both directions.

**Requirements:** R1, R3, R4, R5, R10, R11; KTD1, KTD5, KTD6, KTD7

**Dependencies:** U2, U3, U4

**Files:**
- Modify: `src/toddle/runner.ts`
- Modify: `src/index.ts` (`runToddleDigest` now returns a list of problems; `runCycle` adds all of them)
- Test: `tests/toddle/runner.test.ts` (its inline fake reader gains `readGrades`)

**Approach:**
- Restructure the digest part of `runToddleDigest` to produce an outcome (sent, sent but not saved, send failed, read failed) instead of returning early from three places, with the slot recorded or marked handled on every path. The grade step then runs once, after that and outside the digest's try/catch, whenever `readAssignments` succeeded and `buildDigest` was ok (R4). A grade error can then never surface as a digest-failure alert, and a crash during the grade step can never leave the slot open and cause a second digest.
- It has its own named timeout (`GRADE_STEP_TIMEOUT_MS`, about 60 seconds, injectable for tests like the existing `timeoutMs`), its own try/catch and `untilAborted`, and it never calls `markToddleSlotHandled`. The worst case per slot is the digest limit plus this limit.
- If the baseline flag is unset or the stored scheme version differs from the code's: record every fingerprint, set the flag and version, send nothing.
- Otherwise: diff, send each part, and record fingerprints for the items in the parts that were sent (KTD6). A failed part leaves its items for the next read.
- On failure: log `{ reason, errorName }` only and add a problem to the returned list. Send the grade-check alert only when the outage flag is not already set, then set it. On the next successful grade read, clear the flag and send one "grades are being checked again" line.

**Patterns to follow:** the existing `runToddleDigest` try/catch, `alert()`, `untilAborted`, and code-only logging.

**Test scenarios:**
- Covers AE1. After a successful read with one new grade, the digest is sent and then one grades message; fingerprints are recorded.
- Covers AE3. On the first run with 30 graded items, no grades message is sent and the baseline flag is set; at the next read a newly graded item is announced.
- Edge: on a first run with zero graded items, the flag is still set; the next read's first grade is announced, not absorbed (R3).
- Covers AE4. The assignments read fails, so no grade read happens and only the existing failure alert is sent; the next successful read announces the grade.
- Edge: an empty assignments read (`empty_read`) skips the grade step (R4).
- Edge: the digest send fails, yet the grade step still runs and sends (R4).
- Failure: `readGrades` throws or times out (including after `GRADE_STEP_TIMEOUT_MS`), yet the digest was still sent, the slot is marked before `readGrades` was called, a grade-check alert is sent, and the returned list holds the grade problem (R10).
- Failure: a second consecutive grade failure sends no Telegram alert but still returns a problem; the next successful grade read sends one recovery line (KTD7).
- Edge: the digest send fails and the grade read fails in the same slot, so the returned list holds both problems.
- Edge: after a scheme-version bump, the next read sends nothing and records all fingerprints, and a real change after that is announced (KTD3).
- Edge: an incomplete grade read (one class failed) records nothing and announces nothing.
- Failure: the grades message send fails, so nothing is recorded; the next read sends the same items again (R10, KTD6).
- Privacy: logs captured during a grade failure contain no title, level or comment (R11).

**Verification:** runner tests pass; one live run against the parent's account at the next slot sends either nothing (baseline) or a correct grades message.

---

### U6. Documentation

**Goal:** Document the new behaviour where the digest is documented today.

**Requirements:** R11, R12

**Dependencies:** U5

**Files:**
- Modify: `README.md` (Toddle Overdue Digest section: grades message, timing, first-run silence, replies not supported)
- Modify: `CLAUDE.md` (Toddle bullet: separate grade read and its isolation, fingerprint-only storage, never log grades or comments)

**Approach:** Edit the existing paragraphs; no new docs files.

**Test expectation:** none, docs only.

**Verification:** both docs describe the grades message and its limits accurately.

---

## Scope Boundaries

Carried from origin:
- Checks more often than the existing reads; alerts based on thresholds, trends or averages; attachments, rubric descriptors and annotated work; acting on replies to grade messages; grades Toddle doesn't show the parent.

### Deferred to Follow-Up Work
- A first-run window that announces grades from the last few days instead of staying fully silent. Raised in doc review; possible only if U1 finds a graded date.
- A clearer reply to grade messages than the generic "could not match" text.

---

## Risks & Dependencies

- **Discovery outcome (U1):** if levels or tests are not reachable, the feature stops for the parent's decision. This is the largest risk, and it comes first by design.
- **Request count:** a per-class grade query multiplies requests to an unofficial API. U2 caps it, and the count is reported in the PR.
- **Toddle changes:** a changed grade query fails only the grade step (KTD1), and the parent gets one grade-check alert per outage, plus a failing health check until it is fixed.
- **Duplicates:** a send that fails after Telegram accepted it repeats those grades once (KTD6, accepted).

---

## Sources & Research

- Toddle reader, query transport, error mapping: `src/toddle/client.ts`
- Slot handling, failure alerts, code-only logging: `src/toddle/runner.ts`
- Toddle state and migration 5: `src/state/manager.ts`, `src/state/migrations.ts`
- Unmatched-reply behaviour (R12): `src/reminders/feedback.ts`
- Comment normalisation precedent: `src/email/parser.ts` (`html-to-text`)
- Prior discovery-gated plan: `docs/plans/2026-12-14-001-feat-toddle-overdue-digest-plan.md`
