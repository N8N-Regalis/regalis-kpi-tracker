const test = require('node:test');
const assert = require('node:assert/strict');
const { _test } = require('./taskKpis');
const { judgeDaily } = _test;

/* Mon 2026-11-16 is the usual start. No US holiday falls between 16 and 24 Nov 2026. */
const judge = (start, closedDay, deadlineDay, today = '2026-11-20') => {
  const { state, fast, extended } = judgeDaily({ start, closedDay, deadlineDay, today });
  return { state, fast, extended };
};

test('no deadline, closed the same day: within and fast', () => {
  assert.deepEqual(judge('2026-11-16', '2026-11-16', null), { state: 'within', fast: true, extended: false });
});

test('no deadline, closed after 1 business day: within and still fast (exceptional window)', () => {
  assert.deepEqual(judge('2026-11-16', '2026-11-17', null), { state: 'within', fast: true, extended: false });
});

test('no deadline, closed after 2 business days: within but not fast', () => {
  assert.deepEqual(judge('2026-11-16', '2026-11-18', null), { state: 'within', fast: false, extended: false });
});

test('no deadline, closed after 3 business days: carried over', () => {
  assert.deepEqual(judge('2026-11-16', '2026-11-19', null), { state: 'carried', fast: false, extended: false });
});

test('deadline moved out and task closed by it: within, fast and extended', () => {
  assert.deepEqual(judge('2026-11-16', '2026-11-23', '2026-11-23'), { state: 'within', fast: true, extended: true });
});

test('task given on the day it was closed (task 50863 for Sean): within and fast', () => {
  assert.deepEqual(judge('2026-11-23', '2026-11-23', '2026-11-23'), { state: 'within', fast: true, extended: false });
});

test('closed after both the window and the deadline: still carried over', () => {
  assert.deepEqual(judge('2026-11-16', '2026-11-24', '2026-11-23'), { state: 'carried', fast: false, extended: false });
});

test('open with a future deadline: not judged yet', () => {
  assert.deepEqual(judge('2026-11-16', null, '2026-11-24'), { state: 'open', fast: true, extended: true });
});

test('open past the window with no deadline: carried over', () => {
  assert.deepEqual(judge('2026-11-16', null, null), { state: 'carried', fast: false, extended: false });
});

test('deadline earlier than the window: the normal window still protects', () => {
  assert.deepEqual(judge('2026-11-16', '2026-11-18', '2026-11-16'), { state: 'within', fast: false, extended: false });
});

test('weekend days do not count toward the window', () => {
  assert.deepEqual(judge('2026-11-21', '2026-11-23', null), { state: 'within', fast: true, extended: false });
});

const { grantDayFromHistory } = _test;
const ev = (field, valueFrom, valueTo, createdDate) => ({ field, valueFrom, valueTo, createdDate });

/* Task 50863: the manager created it on 16 Nov, added Sean (215) as a participant on 23 Nov and closed it 2 seconds later. */
const task50863 = [
  ev('NEW', '', '', '2026-11-16T18:08:03+03:00'),
  ev('ACCOMPLICES', '', '215', '2026-11-23T19:29:39+03:00'),
  ev('STATUS', '2', '5', '2026-11-23T19:29:41+03:00')
];

test('grant day: the day a participant was added', () => {
  assert.equal(grantDayFromHistory(task50863, '215'), '2026-11-23');
});

test('grant day: nothing for someone who was never added', () => {
  assert.equal(grantDayFromHistory(task50863, '11'), null);
});

test('grant day: a person already on the task is not re-added', () => {
  const events = [ev('ACCOMPLICES', '300', '215,300', '2026-11-20T10:00:00-05:00')];
  assert.equal(grantDayFromHistory(events, '215'), '2026-11-20');
  assert.equal(grantDayFromHistory(events, '300'), null);
});

test('grant day: becoming responsible counts, in Eastern time', () => {
  const events = [ev('RESPONSIBLE_ID', '11', '215', '2026-11-24T02:00:00+08:00')];
  assert.equal(grantDayFromHistory(events, '215'), '2026-11-23');
});

test('grant day: the earliest grant wins', () => {
  const events = [ev('RESPONSIBLE_ID', '11', '215', '2026-11-25T10:00:00-05:00'), ev('ACCOMPLICES', '', '215', '2026-11-20T10:00:00-05:00')];
  assert.equal(grantDayFromHistory(events, '215'), '2026-11-20');
});

test('grant day: no history, no answer', () => {
  assert.equal(grantDayFromHistory([], '215'), null);
});

/* Wiring: grantStarts looks up Bitrix history, addTask scores the task on the day the person got it. */
const bitrix = require('./bitrix');
const { grantStarts, addTask } = _test;
const withHistory = async (list, run) => {
  const real = bitrix.call; let calls = 0;
  bitrix.call = async () => { calls++; if (list instanceof Error) throw list; return { result: { list } }; };
  try { return await run(() => calls); } finally { bitrix.call = real; }
};
const added = (day) => [{ field: 'ACCOMPLICES', value: { from: '', to: '215' }, createdDate: `${day}T10:00:00-05:00` }];
const mk = (over = {}) => ({ id: '1', status: '5', createdDate: '2026-11-16T10:00:00-05:00', closedDate: '2026-11-18T10:00:00-05:00', deadline: null, commentsCount: null, ...over });

test('late-added person on a task that is within but not fast: the clock starts when they were added', async () => {
  await withHistory(added('2026-11-17'), async () => {
    const starts = await grantStarts([mk()], '215', '2026-11-20');
    assert.equal(starts.get('1'), '2026-11-17');
  });
});

test('a task already within the exceptional window needs no history lookup', async () => {
  await withHistory(added('2026-11-17'), async calls => {
    const starts = await grantStarts([mk({ closedDate: '2026-11-17T10:00:00-05:00' })], '215', '2026-11-20');
    assert.equal(starts.size, 0);
    assert.equal(calls(), 0);
  });
});

test('person added after the task closed: start is clamped to the closed day', async () => {
  await withHistory(added('2026-11-25'), async () => {
    const starts = await grantStarts([mk({ closedDate: '2026-11-23T10:00:00-05:00' })], '215', '2026-11-30');
    assert.equal(starts.get('1'), '2026-11-23');
  });
});

test('history unreadable: no override, nothing thrown', async () => {
  await withHistory(new Error('rate limited'), async () => {
    const starts = await grantStarts([mk({ closedDate: '2026-11-23T10:00:00-05:00' })], '215', '2026-11-30');
    assert.equal(starts.size, 0);
  });
});

test('deleted and deferred tasks are never looked up', async () => {
  await withHistory(added('2026-11-17'), async calls => {
    await grantStarts([mk({ status: '6' }), mk({ id: '2', status: '7' })], '215', '2026-11-20');
    assert.equal(calls(), 0);
  });
});

test('addTask scores a late-added task on the day the person got it, and checks leave on that day', () => {
  const seen = [];
  const bucketsFor = day => { const b = { assigned: 0, within: 0, sameDay: 0, carried: 0, carriedWithComments: 0, open: 0, openToday: 0, extended: 0 }; seen.push([day, b]); return [b]; };
  const range = { from: '2026-11-01', to: '2026-11-30' };
  const task = mk({ closedDate: '2026-11-23T10:00:00-05:00' });
  const off = day => day === '2026-11-16'; /* on leave the day it was created, not the day they got it */
  addTask('daily', task, bucketsFor, range, '2026-11-30', new Date('2026-11-30T12:00:00Z'), () => {}, off, '2026-11-23');
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], '2026-11-23');
  assert.deepEqual([seen[0][1].assigned, seen[0][1].within, seen[0][1].sameDay, seen[0][1].carried], [1, 1, 1, 0]);
});
