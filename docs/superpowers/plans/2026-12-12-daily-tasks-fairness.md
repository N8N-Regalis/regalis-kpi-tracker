# Daily Tasks Completed Fairness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Judge Daily Tasks Completed against the later of the normal window and the task's current deadline, and start each person's clock when they were given the task, so Operations Associates are no longer marked "Carried over" for manager-driven delays.

**Architecture:** Pull the daily-task judgement out of `addTask` into one pure function, `judgeDaily`, that is unit-tested. A second pure function reads Bitrix task history to find the day a person was added or made responsible. `calculate` looks that day up only for tasks that would otherwise be carried over. The dashboard (`app/index.html`) is not touched.

**Tech Stack:** Node.js (CommonJS), Bitrix24 REST via `integrations/bitrix.js`, built-in `node:test` (no new dependencies).

**Spec:** `docs/superpowers/specs/2026-12-12-daily-tasks-fairness-design.md`

## Global Constraints

- Only `integrations/taskKpis.js` and `package.json` (test script) change. Do not edit `app/index.html`; the Daily Tasks Completed note stays word for word.
- Normal window stays 2 business days (`WINDOW_BUSINESS_DAYS`); exceptional window is 1 business day (new constant `EXCEPTIONAL_BUSINESS_DAYS = 1`).
- Current deadline wins whoever set it. Deadline day is taken in `America/New_York` via the existing `etDay`.
- Bucket field names the dashboard reads stay: `assigned, within, sameDay, carried, carriedWithComments, open, openToday, rate`. `sameDay` now means "finished within the exceptional limit"; `openToday` means "open and still within the exceptional limit".
- `flagged` keeps only "Carried over" entries for the daily kind (the dashboard titles that list "Carried-over tasks").
- Approved leave behaviour is unchanged (`off`).
- A task closed after both the window and the deadline stays Carried over.

## Review Focus

- Task with no deadline: behaves exactly as today.
- Deadline earlier than the normal window: the normal window still protects the person (limit is the later of the two).
- Open task past 2 business days but with a future deadline: shown as open, not carried over.
- History call fails or returns nothing: fall back to the created day; never throw; never fail the whole KPI.
- Person added after the task was already closed: start is clamped to the closed day (no negative elapsed).
- Task created while the person was on leave: still skipped, judged on the final start day.

---

### Task 1: Deadline-aware judgement (`judgeDaily`) and test script

**Files:**
- Modify: `integrations/taskKpis.js` (constants near line 17; daily branch of `addTask`, lines 123-141; `emptyBucket` line 94; `module.exports` line 227)
- Modify: `package.json` (`scripts.test`)
- Create: `integrations/taskKpis.test.js`

**Interfaces:**
- Produces: `judgeDaily({ start, closedDay, deadlineDay, today, off }) -> { state: 'within' | 'carried' | 'open', fast: boolean, extended: boolean }`
  - `start`, `closedDay`, `deadlineDay`, `today`: `YYYY-MM-DD` strings (`closedDay` and `deadlineDay` may be null); `off`: optional `day => boolean`.
  - `elapsed = businessDays(start, closedDay || today, off)`; `end = closedDay || today`.
  - `inWindow = elapsed <= 2 || (deadlineDay && end <= deadlineDay)`; `fast = elapsed <= 1 || (deadlineDay && end <= deadlineDay)`.
  - `state`: closed and `inWindow` is `within`; open and `inWindow` is `open`; otherwise `carried`.
  - `extended = Boolean(deadlineDay) && end <= deadlineDay && elapsed > 1` (the deadline is what saved it).
- Produces: `module.exports._test = { judgeDaily, businessDays }` (exported next to `taskKpis`).
- Produces: daily bucket gains `extended: 0` in `emptyBucket('daily')`.

- [ ] **Step 1: Add the test script.** In `package.json` set `"test": "node --test integrations/"`. Running `npm test` before any test file exists should exit with no tests found; that is fine.

- [ ] **Step 2: Write the failing tests** in `integrations/taskKpis.test.js` using `node:test` and `node:assert/strict`, requiring `./taskKpis` and reading `_test.judgeDaily`. Dates: Mon 2026-11-16 is the start unless stated. Assert on `{state, fast, extended}`:
  - `no deadline, closed same day`: closed 11-16, today 11-20 → `within`, fast true, extended false.
  - `exceptional at 1 business day`: closed 11-17 → `within`, fast true.
  - `no deadline, 3 business days`: closed 11-19 → `carried`, fast false.
  - `moved deadline rescues` (task 50863 shape): start 11-23, closed 11-23, deadline 11-23 → `within`, fast true. Also start 11-16, closed 11-23, deadline 11-23 → `within`, fast true, extended true.
  - `late after deadline`: start 11-16, closed 11-24, deadline 11-23 → `carried`.
  - `open with future deadline`: start 11-16, closedDay null, today 11-20, deadline 11-24 → `open`, fast true.
  - `open, no deadline, past window`: same but deadline null → `carried`.
  - `deadline earlier than window`: start 11-16, deadline 11-16, closed 11-18 → `within`, fast false, extended false.
  - `weekend start`: start Sat 11-21, closed Mon 11-23, no deadline → `within` (weekend days do not count).

- [ ] **Step 3: Run `npm test`.** Expected: FAIL (`judgeDaily` is undefined).

- [ ] **Step 4: Implement `judgeDaily`** in `integrations/taskKpis.js` per the Interfaces block, add `EXCEPTIONAL_BUSINESS_DAYS`, add `extended: 0` to the daily `emptyBucket`, and export `_test`.

- [ ] **Step 5: Wire it into `addTask`'s daily branch.** Replace the elapsed/within/carried/open logic with a `judgeDaily` call, passing `deadlineDay = task.deadline ? etDay(task.deadline) : null` and `start = created` (Task 2 replaces this). Counters: `within` → bump `within`, and `sameDay` if `fast`; `carried` → bump `carried`, `carriedWithComments` if comments, `flag(task, 'Carried over', null)`; `open` → bump `open`, and `openToday` if `fast`. Bump `extended` when `extended` is true and state is not `carried`. Keep the leave skip and `assigned` bump as they are.

- [ ] **Step 6: Run `npm test`.** Expected: all tests PASS.

- [ ] **Step 7: Commit**
```bash
git add package.json integrations/taskKpis.js integrations/taskKpis.test.js
git commit -m "feat: judge daily tasks against the later of the window and the current deadline"
```

---

### Task 2: Clock starts when the person got the task

**Files:**
- Modify: `integrations/taskKpis.js` (`calculate`, lines 172-200; `addTask` signature)
- Test: `integrations/taskKpis.test.js`

**Interfaces:**
- Consumes: `judgeDaily`, `etDay`, `bitrix.call`, `listAll` from Task 1 and the existing module.
- Produces: `grantDayFromHistory(events, personId) -> string | null`
  - `events`: array of `{ field: string, valueFrom: string, valueTo: string, createdDate: string }` (normalised history events, `valueTo` and `valueFrom` are comma-separated Bitrix user ids).
  - Returns the ET `YYYY-MM-DD` of the earliest event where `field === 'ACCOMPLICES'` and `personId` is in `valueTo` but not in `valueFrom`, or `field === 'RESPONSIBLE_ID'` and `valueTo === personId`; otherwise `null`.
- Produces: `async fetchGrantDay(taskId, personId) -> string | null`. Calls Bitrix task history for the task, maps the raw events to the normalised shape, returns `grantDayFromHistory(...)`, and returns `null` on any error.
- Produces: `addTask(kind, task, bucketsFor, range, today, now, flag, off, startOverride)`: new last parameter `startOverride` (`YYYY-MM-DD` or undefined) replaces the created day as the daily `start` when given.
- Exported via `_test`: `grantDayFromHistory`.

- [ ] **Step 1: Write the failing tests** for `grantDayFromHistory` in `integrations/taskKpis.test.js`:
  - Task 50863 fixture: events `[{field:'NEW',valueFrom:'',valueTo:'',createdDate:'2026-11-16T18:08:03+03:00'},{field:'ACCOMPLICES',valueFrom:'',valueTo:'215',createdDate:'2026-11-23T19:29:39+03:00'},{field:'STATUS',valueFrom:'2',valueTo:'5',createdDate:'2026-11-23T19:29:41+03:00'}]`: person `'215'` → `'2026-11-23'`; person `'11'` → `null`.
  - `valueTo: '215,300'` with `valueFrom: '300'` → person `'215'` gets the day; person `'300'` → `null` (already there).
  - `RESPONSIBLE_ID` event with `valueTo: '215'` at `'2026-11-24T02:00:00+08:00'` → `'2026-11-23'` (ET conversion).
  - Two events granting the same person: the earlier day is returned.
  - Empty array → `null`.

- [ ] **Step 2: Run `npm test`.** Expected: the new tests FAIL (`grantDayFromHistory` undefined).

- [ ] **Step 3: Implement `grantDayFromHistory`** as specified and export it in `_test`.

- [ ] **Step 4: Implement `fetchGrantDay`.** Use the Bitrix task history REST method (`tasks.task.history.list`, param `taskId`). The raw field names are not confirmed in this repo: before coding the mapper, run one live call for task 50863 (via `bitrix.call` with the project's `.env`, or the Bitrix history MCP tool) and map the real shape to the normalised events. Reference expected result: events NEW, TITLE, ACCOMPLICES (`valueTo` `215`, 2026-11-23 19:29:39 +03:00), STATUS. Wrap everything in try/catch and return `null` on failure.

- [ ] **Step 5: Wire into `calculate`.** In the `people.map` block, for the daily kind only, before the `forEach`: for each credited task, if `judgeDaily` from the created day (using `closedDay`, `deadlineDay`, `today`, `offFor`) is `carried`, call `fetchGrantDay(task.id, person.id)` (sequential or a small concurrency of 3; only carried-over candidates are looked up, so volume stays low). Keep a `Map<taskId, startDay>` and pass `min(grantDay, closedDay || today)` only when it is later than the created day, as `startOverride`. Make the `people.map` callback async and `await Promise.all` it. In `addTask` the range check and `off(start)` skip and `bucketsFor(start)` all use the final `start`.

- [ ] **Step 6: Add a test for the override** by exporting nothing new: assert through `judgeDaily` that `start` = grant day for the 50863 shape is `within` and `fast` (already covered in Task 1); add one more case for the clamp: grant day after closed day is clamped, so `judgeDaily({start: '2026-11-23', closedDay: '2026-11-23', ...})` is `within`.

- [ ] **Step 7: Run `npm test`.** Expected: all tests PASS.

- [ ] **Step 8: Commit**
```bash
git add integrations/taskKpis.js integrations/taskKpis.test.js
git commit -m "feat: start the daily-task clock when the person was added or made responsible"
```

---

### Task 3: Evidence in the data, notes, and live verification

**Files:**
- Modify: `integrations/taskKpis.js` (`notes` array in `calculate`, lines 206-211)

**Interfaces:**
- Consumes: bucket `extended` counter from Task 1 (flows to `total`, `weekly`, `monthly`, `days` because `summarise` spreads the bucket).

- [ ] **Step 1: Update the server notes.** In the `notes` array replace the Daily Tasks Completed note so it states the three rules: judged to the later of 2 business days and the current deadline; exceptional to the later of 1 business day and the current deadline; the clock starts when the person was added or made responsible. Do not touch `app/index.html`.

- [ ] **Step 2: Start the server and call the task KPI endpoint** (route at `server.js:351`) for a range covering Nov 13 to Dec 12 2026 with `force` set. Prerequisite: `.env` with Bitrix credentials (see `.env.example`); if unavailable, ask the user to run it.

- [ ] **Step 3: Verify against the six tasks the user listed as wrongly carried over:** #50155, #50157, #50161, #50863, #52073, #52931. Expected: none appears in any person's `flagged` for `daily_tasks`; each person's `carried` count drops by the matching amount; `extended` is greater than 0 for the people who owned them.

- [ ] **Step 4: Verify the dashboard renders unchanged.** Open the app, go to Daily Tasks Completed, confirm the table columns, the note text and the "Carried-over tasks" list look the same as before, with fewer rows.

- [ ] **Step 5: Run `npm test` once more, then commit**
```bash
git add integrations/taskKpis.js
git commit -m "docs: describe the new Daily Tasks Completed rules in the server notes"
```

---

## Self-review

- Spec coverage: deadline rule (T1), exceptional 1 business day (T1), clock start (T2), evidence data (T1 counter, T3 notes), no dashboard change (Global Constraints, T3 step 4). Gap checked: bucketing by start day for rescued tasks is covered in T2 step 5. Known limit, unchanged: tasks created before the range start are not fetched even if the person was added later inside it (`fetchTasks` filters on created date).
- Names consistent: `judgeDaily`, `grantDayFromHistory`, `fetchGrantDay`, `startOverride`, `extended`, `EXCEPTIONAL_BUSINESS_DAYS`.
- Proportion: three tasks for a one-file change; code appears only as test fixtures and signatures.
