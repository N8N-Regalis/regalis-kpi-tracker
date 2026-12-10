const sheets = require('./sheets');
const googleAuth = require('./googleAuth');

/* Comments on a person's KPIs, kept in the "Comments" tab of the admin sheet (the only tab ever written).
   Columns: Comment ID | Date and time | Author email | Author name | About (Bitrix ID | person | KPI | period) | Kind | Text | Status | Decided by | Decided on.
   A Note is shown only. A Review request starts Pending; Ops decides it (Approved or Rejected). Decisions never change a score. */
const TAB = 'Comments';
const KINDS = { note: 'Note', review: 'Review request' };
const MAX_TEXT = 1000;
const clean = (value, max) => String(value || '').replace(/[|\r\n]+/g, ' ').replace(/ +/g, ' ').trim().slice(0, max);

const parse = (row, index) => {
  const [bitrixId, person, kpi, period] = String(row[4] || '').split(' | ');
  return { rowNumber: index + 1, id: row[0] || '', at: row[1] || '', authorEmail: row[2] || '', authorName: row[3] || '', personId: bitrixId || '', person: person || '', kpi: kpi || '', period: period || '',
    kind: row[5] || '', text: row[6] || '', status: row[7] || '', decidedBy: row[8] || '', decidedOn: row[9] || '' };
};
const publicView = comment => { const { rowNumber, ...rest } = comment; return rest; };

async function all() {
  const rows = await sheets.readRows(googleAuth.sheetId(), TAB);
  return rows.slice(1).map((row, index) => parse(row, index + 1)).filter(comment => comment.id);
}

/* a person's comments, oldest first */
async function forPerson(personId) {
  return (await all()).filter(comment => comment.personId === String(personId)).map(publicView);
}

const sent = new Map();
function tooFast(email) {
  const now = Date.now();
  const recent = (sent.get(email) || []).filter(time => now - time < 60_000);
  sent.set(email, recent);
  if (recent.length >= 20) return true;
  recent.push(now);
  return false;
}

async function add({ user, isOps, personId, personName, kpi, period, kind, text }) {
  const body = clean(text, MAX_TEXT);
  if (!body) throw Object.assign(new Error('Write a comment first'), { status: 400 });
  if (tooFast(user.email)) throw Object.assign(new Error('Too many comments, wait a minute'), { status: 429 });
  /* Ops only writes notes; a review request is for the people Ops decides on */
  const finalKind = isOps || kind !== 'review' ? KINDS.note : KINDS.review;
  const id = 'C-' + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 5).toUpperCase();
  const row = [id, new Date().toISOString(), user.email, clean(user.name, 80), [clean(personId, 20), clean(personName, 100), clean(kpi, 120) || 'General', clean(period, 80) || 'Latest full period'].join(' | '),
    finalKind, body, finalKind === KINDS.review ? 'Pending' : 'Note', '', ''];
  await sheets.appendRow(googleAuth.sheetId(), TAB, row);
  return publicView(parse(row, 0));
}

const rowOf = comment => [comment.id, comment.at, comment.authorEmail, comment.authorName, [comment.personId, comment.person, comment.kpi, comment.period].join(' | '),
  comment.kind, comment.text, comment.status, comment.decidedBy, comment.decidedOn];
const fail = (message, status) => Object.assign(new Error(message), { status });

/* every Pending Review request, oldest first (Ops queue) */
async function queue() {
  return (await all()).filter(comment => comment.kind === KINDS.review && comment.status === 'Pending').map(publicView);
}

async function find(id) {
  const comment = (await all()).find(item => item.id === id);
  if (!comment) throw fail('Comment not found', 404);
  return comment;
}

/* Ops approves or rejects a Pending Review request. The decision is only shown; it never changes a score. */
async function decide({ id, decision, user }) {
  const status = { approved: 'Approved', rejected: 'Rejected' }[decision];
  if (!status) throw fail('decision must be approved or rejected', 400);
  const comment = await find(id);
  if (comment.kind !== KINDS.review) throw fail('Only a Review request can be decided', 400);
  if (comment.status !== 'Pending') throw fail('This request has already been ' + comment.status.toLowerCase(), 409);
  Object.assign(comment, { status, decidedBy: clean(user.name, 80), decidedOn: new Date().toISOString() });
  await sheets.updateRow(googleAuth.sheetId(), TAB, comment.rowNumber, rowOf(comment));
  return publicView(comment);
}

/* the author can withdraw their own Review request, only while it is Pending */
async function withdraw({ id, user }) {
  const comment = await find(id);
  if (String(comment.authorEmail).toLowerCase() !== String(user.email).toLowerCase()) throw fail('Only the author can withdraw a comment', 403);
  if (comment.kind !== KINDS.review || comment.status !== 'Pending') throw fail('Only a Pending Review request can be withdrawn', 409);
  Object.assign(comment, { status: 'Withdrawn', decidedBy: clean(user.name, 80), decidedOn: new Date().toISOString() });
  await sheets.updateRow(googleAuth.sheetId(), TAB, comment.rowNumber, rowOf(comment));
  return publicView(comment);
}

/* the latest comments on the people a user can see (for the bell), and how many Review requests are Pending per person (for the badges) */
async function feed(inScope) {
  const visible = (await all()).filter(comment => inScope(comment.personId));
  const pending = {};
  visible.forEach(comment => { if (comment.kind === KINDS.review && comment.status === 'Pending') pending[comment.personId] = (pending[comment.personId] || 0) + 1; });
  return { items: visible.map(publicView).sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 60), pending };
}

/* every comment on the people a user can see, newest first (the Comments page) */
async function allFor(inScope) {
  return (await all()).filter(comment => inScope(comment.personId)).map(publicView).sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 2000);
}

module.exports = { forPerson, add, all, queue, decide, withdraw, feed, allFor, KINDS };
