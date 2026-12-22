const bitrix = require('./bitrix');
const { isWorkingDay } = require('./holidays');
const config = require('./config');
const { leave } = require('./leave');
const { reportToday } = config;

/* Bitrix Tasks KPIs from the Score Card Mapping document:
   - Automation Tasks On Time (KPI 9), Audit Tasks On Time (KPI 12), HR Tasks Turnaround (KPI 16): on-time rate against each task's deadline
   - Days to Deploy an Automation (KPI 10): working days from task created to task completed
   - Daily Tasks Completed (KPI 11): share of tasks completed within 2 business days, Target 95% or more within the window (comments are not read, Bitrix does not expose them).
     The window is the later of 2 business days and the task's current deadline (1 business day or the deadline for Exceptional), and starts when the person was given the task.
   Credit goes to the task's responsible person, matched to the role by their Bitrix job title.
   Operations Associates (Daily Tasks Completed) are also credited for tasks where they are a participant (co-executor). */
const TIME_ZONE = 'America/New_York';
const DAY = 86_400_000;
const DEFAULT_WEEKS = 8;
const MAX_WEEKS = 60;
const WINDOW_BUSINESS_DAYS = 2;
const EXCEPTIONAL_BUSINESS_DAYS = 1;

const DEFS = [
  { id: 'automation_tasks', name: 'Automation Tasks On Time', role: 'Assistant Operations Manager (Automations)', title: /^assistant operations manager \(automations\)$/i, group: 5, kind: 'onTime' },
  { id: 'deploy_time', name: 'Days to Deploy an Automation', role: 'Automations Engineer', title: /^automations engineer$/i, group: 5, kind: 'deploy' },
  { id: 'daily_tasks', name: 'Daily Tasks Completed', role: 'Operations Associate (Automations)', title: /^operations associate$/i, group: 5, kind: 'daily', participants: true },
  /* the Auditing project up to Nov 26 2026, the Automation project from Nov 27 2026 (when this role began logging its work there); a task counts by its deadline day */
  { id: 'audit_tasks', name: 'Audit Tasks On Time', role: 'Assistant Operations Manager (Auditing)', title: /^assistant operations manager \(auditing\)$/i, group: 19, kind: 'onTime',
    sources: [{ group: 19, to: '2026-11-26' }, { group: 5, from: '2026-11-27' }] },
  { id: 'hr_turnaround', name: 'HR Tasks Turnaround', role: 'Talent Assistant', title: /^talent assistant$/i, group: 9, kind: 'onTime' }
];

const etDay = value => new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value));
const toUtc = day => { const [y, m, d] = day.split('-').map(Number); return Date.UTC(y, m - 1, d); };
const fromUtc = ms => new Date(ms).toISOString().slice(0, 10);
const mondayOf = day => { const ms = toUtc(day); return fromUtc(ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY); };
const addDays = (day, n) => fromUtc(toUtc(day) + n * DAY);

function validDay(value, name) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) || fromUtc(toUtc(value)) !== value) throw new Error(`${name} must be a valid YYYY-MM-DD date`);
  return value;
}

/* Mon-Fri days elapsed after `from` up to and including `to` (same day = 0). US holidays are skipped. */
function businessDays(from, to, off) {
  if (to <= from) return 0;
  let n = 0;
  for (let day = addDays(from, 1); day <= to; day = addDays(day, 1)) {
    if (isWorkingDay(day) && !(off && off(day))) n++;
  }
  return n;
}

/* Daily Tasks Completed: a task is judged against the later of the normal window and its current deadline, whoever set it,
   so a manager moving a deadline or setting a long one never costs the associate. `fast` = inside the exceptional window.
   `extended` = the deadline is what kept it inside the window (kept in the data so a bonus review can see why). */
function judgeDaily({ start, closedDay, deadlineDay, today, off }) {
  const end = closedDay || today;
  const elapsed = businessDays(start, end, off); /* leave days do not count toward the window */
  const byDeadline = Boolean(deadlineDay) && end <= deadlineDay;
  const inWindow = elapsed <= WINDOW_BUSINESS_DAYS || byDeadline;
  return { state: !inWindow ? 'carried' : closedDay ? 'within' : 'open', fast: elapsed <= EXCEPTIONAL_BUSINESS_DAYS || byDeadline, extended: byDeadline && elapsed > EXCEPTIONAL_BUSINESS_DAYS };
}

async function listAll(method, params, key) {
  const rows = [];
  for (let start = 0; ;) {
    const data = await bitrix.call(method, { ...params, start });
    const page = key ? data.result?.[key] : data.result;
    rows.push(...(Array.isArray(page) ? page : []));
    if (data.next == null) break;
    start = Number(data.next);
  }
  return rows;
}

async function getUsers() {
  const users = await listAll('user.get', { FILTER: { ACTIVE: true }, ORDER: { ID: 'ASC' } });
  return users.map(user => ({ id: String(user.ID), name: [user.NAME, user.SECOND_NAME && user.SECOND_NAME !== user.NAME ? user.SECOND_NAME : '', user.LAST_NAME].filter(Boolean).join(' ').trim(), title: config.effectiveTitle(user.ID, user.WORK_POSITION) }));
}

async function fetchGroupTasks(def, group, ids, fromDay) {
  const field = def.kind === 'onTime' ? 'DEADLINE' : def.kind === 'deploy' ? 'CLOSED_DATE' : 'CREATED_DATE';
  const ask = role => listAll('tasks.task.list', {
    filter: { GROUP_ID: group, [role]: ids, [`>=${field}`]: addDays(fromDay, -1) },
    select: ['ID', 'TITLE', 'GROUP_ID', 'RESPONSIBLE_ID', 'ACCOMPLICES', 'STATUS', 'DEADLINE', 'CREATED_DATE', 'CLOSED_DATE', 'COMMENTS_COUNT'],
    order: { ID: 'ASC' }
  }, 'tasks');
  const tasks = await ask('RESPONSIBLE_ID');
  if (!def.participants) return tasks;
  const seen = new Set(tasks.map(task => String(task.id)));
  (await ask('ACCOMPLICE')).forEach(task => { if (!seen.has(String(task.id))) tasks.push(task); });
  return tasks;
}

/* a KPI can read several projects, each for its own window of deadline days (inclusive); without `sources` it reads def.group only */
async function fetchTasks(def, ids, fromDay) {
  const sources = def.sources || [{ group: def.group }];
  const all = [], seen = new Set();
  for (const source of sources) {
    const rows = await fetchGroupTasks(def, source.group, ids, fromDay);
    for (const task of rows) {
      if (seen.has(String(task.id))) continue;
      if (source.from || source.to) {
        const day = task.deadline ? etDay(task.deadline) : null;
        if (!day || (source.from && day < source.from) || (source.to && day > source.to)) continue;
      }
      seen.add(String(task.id));
      all.push(task);
    }
  }
  return all;
}

/* The day (ET) a person was given a task: added as a participant or made responsible. Events: { field, valueFrom, valueTo, createdDate }, ids comma-separated. */
const idList = value => String(value || '').split(',').map(id => id.trim()).filter(Boolean);
function grantDayFromHistory(events, personId) {
  const days = events.filter(e => (e.field === 'ACCOMPLICES' && idList(e.valueTo).includes(personId) && !idList(e.valueFrom).includes(personId))
    || (e.field === 'RESPONSIBLE_ID' && idList(e.valueTo).includes(personId))).map(e => etDay(e.createdDate)).sort();
  return days[0] || null;
}

async function fetchGrantDay(taskId, personId) {
  try {
    const events = await listAll('tasks.task.history.list', { taskId }, 'list');
    return grantDayFromHistory(events.map(e => ({ field: e.field, valueFrom: e.value?.from, valueTo: e.value?.to, createdDate: e.createdDate })), personId);
  } catch { return null; } /* history unreadable: judge from the created day, as before */
}

/* Only tasks that would be carried over, or would miss Exceptional, are looked up. The clock starts when the person got the task, never after the task closed. */
async function grantStarts(tasks, personId, today, off) {
  const starts = new Map();
  for (const task of tasks) {
    if ([6, 7].includes(Number(task.status))) continue;
    const created = etDay(task.createdDate);
    const closedDay = task.closedDate && Number(task.status) === 5 ? etDay(task.closedDate) : null;
    const judged = judgeDaily({ start: created, closedDay, deadlineDay: task.deadline ? etDay(task.deadline) : null, today, off });
    if (judged.state !== 'carried' && judged.fast) continue;
    const grant = await fetchGrantDay(task.id, personId);
    if (grant && grant > created) starts.set(String(task.id), grant < (closedDay || today) ? grant : closedDay || today);
  }
  return starts;
}

const median = list => { const s = [...list].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : null; };

function summarise(kind, bucket) {
  if (kind === 'onTime') {
    const done = bucket.onTime + bucket.late;
    return { ...bucket, rate: bucket.due ? Math.round(bucket.onTime / bucket.due * 1000) / 10 : null,
      avgAheadHours: bucket.aheadN ? Math.round(bucket.aheadHoursSum / bucket.aheadN * 10) / 10 : null, completed: done };
  }
  if (kind === 'daily') {
    const judged = bucket.within + bucket.carried;
    return { ...bucket, rate: judged ? Math.round(bucket.within / judged * 1000) / 10 : null };
  }
  return { closed: bucket.days.length, avgDays: bucket.days.length ? Math.round(bucket.days.reduce((a, b) => a + b, 0) / bucket.days.length * 10) / 10 : null, medianDays: median(bucket.days), slowest: bucket.days.length ? Math.max(...bucket.days) : null };
}

const emptyBucket = kind => kind === 'onTime' ? { due: 0, onTime: 0, ahead: 0, late: 0, openOverdue: 0, aheadHoursSum: 0, aheadN: 0 }
  : kind === 'daily' ? { assigned: 0, within: 0, sameDay: 0, carried: 0, carriedWithComments: 0, open: 0, openToday: 0, extended: 0 } : { days: [] };

const bump = (buckets, field, n = 1) => buckets.forEach(bucket => { bucket[field] += n; });

/* `bucketsFor(day)` returns the [day, week, month, overall] buckets a result on that day belongs to. */
function addTask(kind, task, bucketsFor, range, today, now, flag, off, startOverride) {
  const closed = task.closedDate && Number(task.status) === 5 ? task.closedDate : null;
  if (kind === 'onTime') {
    if (!task.deadline || [6, 7].includes(Number(task.status))) return;
    const due = etDay(task.deadline);
    if (due < range.from || due > range.to || due > today) return;
    const buckets = bucketsFor(due);
    if (closed) {
      bump(buckets, 'due');
      if (new Date(closed) <= new Date(task.deadline)) {
        bump(buckets, 'onTime');
        if (new Date(closed) < new Date(task.deadline)) bump(buckets, 'ahead');
        bump(buckets, 'aheadHoursSum', (new Date(task.deadline) - new Date(closed)) / 3_600_000);
        bump(buckets, 'aheadN');
      } else {
        bump(buckets, 'late');
        flag(task, 'Late', (new Date(closed) - new Date(task.deadline)) / 3_600_000);
      }
    } else if (new Date(task.deadline) < now) {
      bump(buckets, 'due');
      bump(buckets, 'openOverdue');
      flag(task, 'Still open', (now - new Date(task.deadline)) / 3_600_000);
    }
  } else if (kind === 'daily') {
    if ([6, 7].includes(Number(task.status))) return;
    const created = startOverride || etDay(task.createdDate);
    if (created < range.from || created > range.to) return;
    if (off && off(created)) return; /* created while on approved leave: not scored */
    const buckets = bucketsFor(created);
    const { state, fast, extended } = judgeDaily({ start: created, closedDay: closed ? etDay(closed) : null, deadlineDay: task.deadline ? etDay(task.deadline) : null, today, off });
    bump(buckets, 'assigned');
    if (extended && state !== 'carried') { bump(buckets, 'extended'); flag(task, 'Deadline extended by manager', null); }
    if (state === 'within') {
      bump(buckets, 'within');
      if (fast) bump(buckets, 'sameDay');
    } else if (state === 'carried') {
      bump(buckets, 'carried');
      if (Number(task.commentsCount) > 0) bump(buckets, 'carriedWithComments');
      flag(task, 'Carried over', null);
    } else {
      bump(buckets, 'open');
      if (fast) bump(buckets, 'openToday');
    }
  } else if (closed) {
    const day = etDay(closed);
    if (day < range.from || day > range.to) return;
    const days = businessDays(etDay(task.createdDate), day);
    bucketsFor(day).forEach(bucket => bucket.days.push(days));
  }
}

async function calculate({ from, to }) {
  const users = await getUsers();
  /* approved leave from the OOO Tracker; if it cannot be read, nothing is skipped */
  let leaveRows = {};
  try { leaveRows = (await leave({})).people || {}; } catch { leaveRows = {}; }
  const now = new Date();
  const today = etDay(now);
  const portal = bitrix.portal();
  const weeks = [];
  for (let monday = mondayOf(from); monday <= to; monday = addDays(monday, 7)) weeks.push({ start: monday, end: addDays(monday, 6), inProgress: addDays(monday, 6) >= today });
  const range = { from, to };
  const months = [];
  for (let month = from.slice(0, 7); month <= to.slice(0, 7); ) {
    const [y, m] = month.split('-').map(Number);
    months.push({ month, inProgress: fromUtc(Date.UTC(y, m, 0)) >= today });
    month = fromUtc(Date.UTC(y, m, 1)).slice(0, 7);
  }

  const kpis = [];
  for (const def of DEFS) {
    const people = users.filter(user => def.title.test(user.title));
    const tasks = people.length ? await fetchTasks(def, people.map(person => Number(person.id)), from) : [];
    const results = await Promise.all(people.map(async person => {
      const weekly = new Map(weeks.map(week => [week.start, emptyBucket(def.kind)]));
      const monthly = new Map(months.map(month => [month.month, emptyBucket(def.kind)]));
      const days = new Map();
      const total = emptyBucket(def.kind);
      const bucketsFor = day => {
        if (!days.has(day)) days.set(day, emptyBucket(def.kind));
        return [days.get(day), weekly.get(mondayOf(day)), monthly.get(day.slice(0, 7)), total];
      };
      const offFor = def.kind === 'daily' ? day => (leaveRows[person.id] || []).some(row => row.start <= day && day <= row.end) : null;
      const flagged = [];
      const flag = (task, reason, hours) => flagged.push({
        id: String(task.id), title: String(task.title || '').slice(0, 140), reason,
        deadline: task.deadline || null, closed: task.closedDate || null,
        hours: hours == null ? null : Math.round(hours * 10) / 10, comments: Number(task.commentsCount) || 0,
        url: `${portal}/workgroups/group/${task.groupId || def.group}/tasks/task/view/${task.id}/`
      });
      const mine = tasks.filter(task => String(task.responsibleId) === person.id || (def.participants && (task.accomplices || []).map(String).includes(person.id)));
      const starts = def.kind === 'daily' ? await grantStarts(mine, person.id, today, offFor) : new Map();
      mine.forEach(task => addTask(def.kind, task, bucketsFor, range, today, now, flag, offFor, starts.get(String(task.id))));
      return {
        bitrixId: person.id,
        name: person.name,
        total: summarise(def.kind, total),
        weekly: weeks.map(week => ({ start: week.start, ...summarise(def.kind, weekly.get(week.start)) })),
        monthly: months.map(month => ({ month: month.month, ...summarise(def.kind, monthly.get(month.month)) })),
        days: [...days.entries()].sort(([x], [y]) => (x < y ? -1 : 1)).map(([day, bucket]) => ({ day, ...summarise(def.kind, bucket) })),
        flagged: flagged.sort((x, y) => (x.deadline || x.closed || '') < (y.deadline || y.closed || '') ? -1 : 1).slice(-200)
      };
    }));
    kpis.push({ id: def.id, name: def.name, role: def.role, kind: def.kind, group: def.group, people: results });
  }

  return {
    range, timezone: TIME_ZONE, weeks, months, kpis, provisional: true,
    notes: [
      'Credit goes to the responsible person on each Bitrix task. Roles are matched by Bitrix job title. Operations Associates are also credited for tasks where they are a participant.',
      'Daily Tasks Completed: a task created on a day the person is on approved leave (OOO Tracker) is not scored, and leave days do not count toward the 2-business-day window.',
      'Daily Tasks Completed: a task is judged against the later of 2 business days (1 for Exceptional) and its current deadline, whoever set it, so deadlines moved or set long by a manager do not count against the associate. The clock starts when the person was added as a participant or made responsible. "extended" counts the tasks the deadline kept inside the window.',
      'Audit Tasks On Time: tasks in the Auditing project count up to Nov 26 2026 and tasks in the Automation project count from Nov 27 2026, each by the day its deadline falls, for the task\'s responsible person.',
      'Working days count Monday to Friday in ET, skipping US holidays.',
      'Not automated: whether work was accurate, "ahead of deadline" consistency, approved carry-over reasons, and deadline adjustments made for the stage or team a task is waiting on.'
    ]
  };
}

async function taskKpis({ from, to, force }) {
  const today = reportToday();
  const end = to ? validDay(to, 'to') : today;
  const requested = from ? validDay(from, 'from') : config.COUNT_FROM;
  const floor = addDays(mondayOf(end), -(MAX_WEEKS - 1) * 7);
  const start = requested < config.COUNT_FROM ? config.COUNT_FROM : !from && requested < floor ? floor : requested;
  if (start > end) throw new Error('from must not be after to');
  if ((toUtc(end) - toUtc(mondayOf(start))) / DAY / 7 > MAX_WEEKS) throw new Error(`Range is limited to ${MAX_WEEKS} weeks`);
  const result = await bitrix.loadCached(`kpi:task-kpis:${start}:${end}`, () => calculate({ from: start, to: end }), force);
  return { ...result.data, cached: result.cached, stale: result.stale, cacheError: result.error || null };
}

module.exports = { taskKpis, _test: { judgeDaily, businessDays, grantDayFromHistory, grantStarts, addTask } };
