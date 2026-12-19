---
date: 2026-12-19
topic: toddle-graded-notifications
---

# Toddle Graded-Work Notifications

## Summary

Each time kid-cal reads Toddle on a school day (the 15:00 digest and, when the morning brief is enabled, the 7:00 brief), it also checks for assignments and tests graded since the last read. It sends one separate "Newly graded" Telegram message listing each item's class, title, 1–8 criterion levels and teacher comment. A grade or comment that changes after the parent has been told is sent again, marked "updated".

---

## Problem Frame

The parent learns about grades by opening Toddle and checking by hand, and usually finds out late. Late is the cost: a weak result or a teacher comment that needs follow-up surfaces days after it could have been discussed. kid-cal already reads the child's Toddle assignments twice per school day for the overdue digest (configured as Mon–Fri, morning brief at 7:00, full digest at 15:00), but that read ignores grades. Grades and teacher feedback were explicitly deferred in `docs/brainstorms/2026-12-14-toddle-overdue-digest-requirements.md`.

The school grades on the IB MYP scale: a graded item can carry levels of 1–8 on one or more criteria (A–D), plus a written teacher comment.

---

## Key Decisions

- **Use the existing reads; no extra Toddle traffic.** Grades are checked only at the digest/brief reads that already happen. The worst-case delay (about 16 hours overnight, and about 64 hours from Friday 15:00 to Monday 7:00 over a weekend) is acceptable compared with today's manual checking, and Toddle — an unofficial API — gets no extra requests.
- **A separate message, not a digest section.** Grades and overdue items are different kinds of news. A dedicated "Newly graded" message keeps the digest focused and makes grades easy to find later.
- **One message per read, listing every new grade.** It is sent only when there is something new; a read with no new grades sends nothing about grades.
- **Changes are re-announced.** "New" means new or changed since the version last announced, so a revised level or a comment added later arrives marked "updated". Nothing changes silently.
- **Grade + comment, not just "it was graded".** The point is to avoid opening Toddle. Levels are the minimum: if comments turn out to be unreadable for a parent account, the feature ships with levels only (see Dependencies).
- **Silent first run.** When the feature first runs, grades already in Toddle are recorded as the baseline and not announced, so the parent isn't flooded with the whole term's grades.

---

## Requirements

**Detecting graded work**

- R1. On every successful Toddle read the digest or morning brief already performs, kid-cal compares each assignment's and test's grade data (criterion levels and teacher comment) with the version last announced. Items recorded in the first-run baseline (R3) count as announced.
- R2. An item counts as newly graded the first time Toddle marks it graded, with or without levels or a comment. It counts as updated when its levels or comment differ from the version last announced.
- R3. On the first run after the feature is turned on, every item's current grade data is recorded as the baseline and nothing is announced. The first run counts as done after its first successful read, even if that read finds no graded items, so later reads always announce new grades.
- R4. Grades are processed whenever the Toddle read itself succeeds, even if the digest or brief then fails to send. A read rejected as empty counts as a failed read. A failed read announces nothing about grades and changes no stored grade data. Grades that arrive while reads are failing are picked up by the next successful read. The existing Toddle failure alert is the only alert; there is no separate one for grades. If the assignments read succeeds but the grade read itself fails, the parent gets one Telegram line on the first failure of that outage and one on recovery, and the health check reports every failed check.

**The message**

- R5. When a read finds at least one newly graded or updated item, kid-cal sends one "Newly graded" Telegram message to the configured chat, separate from the digest or brief. When it finds none, it sends nothing about grades.
- R6. Each item shows its class, its title, its level on each graded criterion (on the 1–8 scale, labelled by criterion), and the teacher's comment if there is one.
- R7. Updated items are marked "updated", so they read differently from first-time grades.
- R8. An item Toddle marks as graded that has no level and no comment is still listed, stating that no level or comment is shown.
- R9. A very long teacher comment is shortened in the message so it stays readable, and attachments and rubric descriptions are left out. The full text stays in Toddle.

**Reliability and privacy**

- R10. A failure while reading or sending grades never stops the digest or brief from being sent, and never blocks email processing. In particular, a missing, malformed or forbidden grade field, or a slow grade fetch, must not fail or time out the assignments read the digest depends on. If sending the grades message fails, those items are announced on the next read; the parent never loses them silently.
- R11. Grades and teacher comments are never written to logs, alerts or health-check pings, in line with the existing rule for Toddle assignment data.
- R12. Replying to a "Newly graded" message never dismisses, changes or teaches anything. Grade messages are not part of the digest's reply handling in this version.
- R13. Grade notifications are read-only towards Toddle, like the rest of the Toddle integration.

---

## Acceptance Examples

- AE1. **Covers R1, R2, R5, R6.** Given a Science test was graded at 11:00 on Tuesday with B: 6 and C: 7 and a comment, when the 15:00 read runs, then a "Newly graded" message arrives next to the digest showing Sciences 7, the test title, B: 6, C: 7 and the comment.
- AE2. **Covers R2, R7.** Given the parent was told about an English essay graded A: 5, and the teacher later changes it to A: 6 and adds a comment, when the next read runs, then the essay appears again marked "updated", with A: 6 and the comment.
- AE3. **Covers R3.** Given the feature is turned on mid-term with 30 graded items already in Toddle, when the first read runs, then no grades message is sent. A grade added after that is announced at the following read.
- AE4. **Covers R4, R10.** Given Monday's 15:00 read fails and a Maths quiz is graded that afternoon, when Tuesday's 7:00 read succeeds, then the quiz is in Tuesday morning's grades message. Monday produced only the usual failure alert.
- AE5. **Covers R5.** Given nothing was graded or changed since the 7:00 read, when the 15:00 read runs, then only the digest is sent, with no grades message.

---

## Scope Boundaries

- Checks more often than the existing reads (an extra evening read, or hourly checks): deferred until the delay proves to be a problem.
- Alerts based on thresholds ("only tell me if something is below 4"), grade trends or averages.
- Attachments, rubric descriptors, and annotated work from the teacher.
- Acting on replies to grade messages (for example muting a class).
- Grades for anything Toddle doesn't list in the parent's assignments view.

---

## Dependencies / Assumptions

- Depends on the Toddle digest being enabled. Grades are checked only on digest days at the configured hours, so with the morning brief turned off there is one check per school day, and weekend grading waits for Monday.
- Readable criterion levels are a hard requirement, and graded tests must be covered as well as assignments. The first planning step is to confirm which request carries levels, comments and graded tests for a parent. If levels or graded tests are out of reach in that data, planning stops and asks the parent (for example, whether to read the class-details data instead) rather than shipping a levels-free or assignments-only version. If only comments are out of reach, the feature ships with levels only.
- Assumption (unverified): the parent's Toddle session can read criterion levels and teacher comments for graded items through the same web-app data the digest already uses. The parent sees them on the class detail page in the Toddle web app, so the data is reachable in principle, but nobody has yet checked which request carries it or whether comments are included.
- Assumption (unverified): once an item is graded, its grade data can be read on each run without extra requests per item. If every item needs its own request, the number of requests per read grows with the number of graded items, and that cost needs weighing in planning.
- Test fixtures for grade data must be synthetic, like the existing Toddle fixtures. Real captures, including the parent's class URLs and IDs, are never committed.

---

## Outstanding Questions

**Deferred to Planning**

- Which Toddle request returns criterion levels and teacher comments for a parent, and whether it can be folded into the existing completed-tasks read without letting a grade-field failure fail the digest (R10).
- How much of each item's last-announced grade data to store to detect changes, while keeping stored child data to the minimum.
- How long a comment can be before it is shortened, and how a grades message is split if it exceeds Telegram's message size limit.

---

## Sources

- Existing Toddle reader and the statuses it sees (completed vs evaluated): `src/toddle/client.ts`, `tests/fixtures/toddle/tasks-completed.json`
- Digest scheduling and failure alerting this rides on: `src/toddle/runner.ts`, `src/toddle/schedule.ts`
- Prior Toddle requirements (grades deferred): `docs/brainstorms/2026-12-14-toddle-overdue-digest-requirements.md`
