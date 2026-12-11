# Daily Tasks Completed: fairness rules for Operations Associates

Date: 2026-12-12. Status: awaiting approval. Size: small change (one KPI, one file: `integrations/taskKpis.js`).

## Intent
Operations Associates lose KPI bonus months because of things they do not control: managers move recurring
task deadlines week after week, managers create tasks with long deadlines, and managers add an associate to an old
task just before closing it. The rule (95% within 2 business days, exceptional above that) stays. The calculation
becomes realistic. Goal: no mistaken "Carried over" and no missed Exceptional.

## Goals
- A task is judged against the LATER of the normal window and the task's CURRENT deadline (any person who set it; decided by the user).
- Exceptional tasks (what the code calls `sameDay`) are judged against the LATER of 1 business day and the current deadline.
- The clock for a person starts when they were given the task (added as participant or made responsible), not at task creation.
- Dashboard layout, tables, and the Daily Tasks Completed note text do not change.
- The data carries evidence for bonus review: count of tasks judged against a deadline longer than the normal window, plus a task-level mark.

## Non-goals / anti-goals
- No new columns or tables on the dashboard. The note at `app/index.html` (~line 3192) is NOT edited (user instruction).
- No change to other task KPIs (Automation, Audit, HR on-time, Days to Deploy).
- Must not make an overdue task look good: a task closed after both the window and the deadline stays Carried over.

## Constraints and facts found
- Today `addTask` (daily kind) uses only created date to closed date and ignores `deadline`.
- Task 50863 (Sean): created Nov 16 by the manager, who is the responsible person. Sean was added as participant Nov 23 and the manager closed the task 2 seconds later. Deadline now Nov 23 7pm ET. Bitrix history has NO deadline-change event, so deadline moves cannot be reconstructed from history. Only the current deadline is usable, which is what the user decided.
- Same-day is unfair because the shift crosses midnight in Philippine time and tasks arrive after shift end. The 1-business-day basis for exceptional absorbs this without modelling shifts (approach A, chosen).

## Approaches (chosen: A)
- **A (chosen):** exceptional = within 1 business day or the deadline, whichever is later. Simple, no shift data.
- B: model the shift (same shift = same day). Exact, but needs confirmed shift hours, and US daylight saving moves them. Rejected.

## Rules (how it will behave)
For each task credited to a person, with `start` = the day the person got the task (creation day for the creator or original responsible; otherwise the day they were added or became responsible, from task history; fall back to created day if history cannot be read), `end` = closed day, or today if open:
- `limit2 = max(businessDay(start + 2), deadlineDay)`, `limit1 = max(businessDay(start + 1), deadlineDay)`.
- Closed on or before `limit2` is within. Also on or before `limit1` counts as the exceptional (`sameDay`) bucket.
- Open and today is still on or before `limit2` is not judged yet (open). Open and still on or before `limit1` counts as `openToday`.
- Past `limit2` and not within is Carried over.
- Days off on approved leave still do not count toward the window (unchanged). Deadline day is taken in ET.
- New counter `extended` (tasks whose limit came from a deadline longer than the normal window) and a flagged-list entry with reason "Deadline extended by manager" on those tasks, in the data only.

Worked check, task 50863 for Sean: start = Nov 23, closed Nov 23, so within and exceptional. Today's code marks it Carried over (5 business days from Nov 16).

## Left to the builder
- Whether the history lookup for participant-added dates is batched or called per task. Only needed for accomplice-credited tasks that would otherwise fall outside the window, so volume is small.
- Test cases: moved-repeatedly recurring task, long-deadline onboarding task, late-added participant, genuinely late task (must stay Carried over), holiday and weekend deadlines, no-deadline task (unchanged).
