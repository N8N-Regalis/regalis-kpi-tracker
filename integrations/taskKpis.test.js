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
