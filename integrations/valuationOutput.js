const bitrix = require('./bitrix');
const { isWorkingDay } = require('./holidays');
const { TIME_ZONE, etDay, addDays, toUtc, listPaged, listItems, chunk, fullName, historyFor, entriesInto, resolveRange } = require('./crmHistory');

/* Valuation and proposal output per working day (Score Card Mapping KPIs 3, 4 and 7):
   - Valuation Reviews per Day (Valuation Team Lead): deals moved out of Valuation Model For Review to Video Presentation, Seller Call or Axed
   - Valuation Models Built per Day (Financial Analyst): deals moved out of Valuation Modeling to Valuation Model For Review or Axed,
     credited to the person the "Valuation Modeling" activity was assigned to (the activity need not be ticked as done)
   - Proposal Videos per Day (Proposal Specialist): "Video Presentation" activities completed, credited to the activity's responsible person
   Cutoff: work that arrives after 4:00 PM ET (or on a weekend or US holiday) is assessed on the next working day.
   A day below the goal is a "KPI gap" only when work was left unfinished (more arrived than was done). If everything that arrived was done, it is "low volume". */
const DEFAULT_WEEKS = 4;
const MAX_WEEKS = 60;
const WARMUP_DAYS = 8; /* covers a long weekend or holiday run, so work that arrived after the previous cutoff is included */
const HISTORY_LOOKBACK_DAYS = 45;
const CUTOFF_MINUTES = 16 * 60;

const STAGE = { MODELING: 'FINANCIAL_MODEL', REVIEW: 'MODEL_REVIEW', PRESENTATION: 'DEAL_PRESENTATION', SELLER_CALL: 'SELLER_CALL', AXED: 'LOSE' };
/* a review is done when the deal leaves Valuation Model For Review to Video Presentation, Seller Call or Axed */
const reviewDone = stageId => stageId === STAGE.PRESENTATION || stageId === STAGE.SELLER_CALL || stageId === STAGE.AXED;
const SPECS = {
  reviews: { name: 'Valuation Reviews per Day', title: /^valuation team lead$/i, goal: 60, exceptional: 80, floor: 60 },
  models: { name: 'Valuation Models Built per Day', title: /^financial analyst$/i, goal: 20, exceptional: 30, floor: 20 },
  videos: { name: 'Proposal Videos per Day', title: /^(deal )?proposal specialist$/i, goal: 20, exceptional: 21, floor: 15 }
};

const workingOnOrAfter = day => { while (!isWorkingDay(day)) day = addDays(day, 1); return day; };
const minutesEt = value => {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(new Date(value));
  return (Number(parts.find(p => p.type === 'hour').value) % 24) * 60 + Number(parts.find(p => p.type === 'minute').value);
};
/* the working day a piece of work arriving at this time is assessed on */
const assessedOn = value => workingOnOrAfter(minutesEt(value) <= CUTOFF_MINUTES ? etDay(value) : addDays(etDay(value), 1));
/* the working day a completion counts on */
const completedOn = value => workingOnOrAfter(etDay(value));

function workingDays(start, end) {
  const days = [];
  for (let day = start; day <= end; day = addDays(day, 1)) if (isWorkingDay(day)) days.push(day);
  return days;
}

async function activities(subject, createdSince) {
  return listPaged('crm.activity.list', {
    filter: { OWNER_TYPE_ID: 2, SUBJECT: subject, '>=CREATED': `${createdSince}T00:00:00-04:00` },
    select: ['ID', 'OWNER_ID', 'RESPONSIBLE_ID', 'COMPLETED', 'CREATED', 'LAST_UPDATED'],
    order: { ID: 'ASC' }
  }, listItems);
}

/* what arrived for a day's assessment but was not finished that day, per day. Each item is a deal, when it arrived and
   where it stands: 'open' (not finished yet), 'other' (moved somewhere that does not count), or the later day it was finished. */
const LIST_CAP = 80; /* items sent per day; the full count is always sent */
const addPending = (map, day, item) => { if (!map.has(day)) map.set(day, []); map.get(day).push(item); };

/* one row per working day: what was done, what arrived for that day's assessment, and the result */
function dailyTable(spec, from, to, warmStart, arrivals, built, pending, left) {
  return workingDays(from, to).map(day => {
    const arrived = arrivals.get(day) || 0, done = built.get(day) || 0;
    /* with a "left" map (reviews), a day under the goal is a gap only when a deal that arrived by 4 PM (that day or earlier) was still waiting at the end of the day */
    const state = done >= spec.goal ? 'met'
      : left ? ((left.get(day) || 0) > 0 ? 'gap' : arrived > 0 ? 'low' : 'none')
      : arrived > done ? 'gap' : arrived > 0 ? 'low' : 'none';
    const row = { day, built: done, arrived, state };
    if (left) row.left = left.get(day) || 0;
    const list = pending && pending.get(day);
    if (list && list.length) {
      row.notDone = list.length;
      row.notDoneList = list.slice().sort((a, b) => (a.t < b.t ? -1 : 1)).slice(0, LIST_CAP);
    }
    return row;
  });
}

async function calculate({ from, to }) {
  const warmStart = addDays(from, -WARMUP_DAYS);
  const [users, modelingActs, videoActs, reviewEntries] = await Promise.all([
    listPaged('user.get', { FILTER: { ACTIVE: true } }, listItems),
    activities('Valuation Modeling', addDays(warmStart, -21)), /* a deal can be sent back and finished weeks after its activity was created */
    activities('Video Presentation', warmStart),
    entriesInto([STAGE.REVIEW], addDays(warmStart, -14)) /* also deals that have been waiting in Review for up to two more weeks */
  ]);
  const people = key => users.filter(user => SPECS[key].title.test(user.WORK_POSITION || '')).map(user => ({ bitrixId: String(user.ID), name: fullName(user) }));
  const roster = { reviews: people('reviews'), models: people('models'), videos: people('videos') };

  const dealIds = new Set([
    ...modelingActs.filter(a => roster.models.some(p => p.bitrixId === String(a.RESPONSIBLE_ID))).map(a => String(a.OWNER_ID)),
    ...videoActs.map(a => String(a.OWNER_ID)),
    ...reviewEntries.map(entry => String(entry.OWNER_ID))
  ]);
  const history = await historyFor(dealIds, addDays(warmStart, -HISTORY_LOOKBACK_DAYS));
  const tally = () => new Map();
  const bump = (map, key) => map.set(key, (map.get(key) || 0) + 1);

  /* models */
  const modelArrivals = new Map(roster.models.map(p => [p.bitrixId, tally()]));
  const modelBuilt = new Map(roster.models.map(p => [p.bitrixId, tally()]));
  const modelExcluded = new Map(roster.models.map(p => [p.bitrixId, 0]));
  const modelPending = new Map(roster.models.map(p => [p.bitrixId, new Map()]));
  /* a deal's modeling activities in the order they were created: a move out of Valuation Modeling belongs to the latest activity created before it */
  const actsByDeal = new Map();
  for (const act of modelingActs) {
    const key = String(act.OWNER_ID);
    if (!actsByDeal.has(key)) actsByDeal.set(key, []);
    actsByDeal.get(key).push(act);
  }
  for (const list of actsByDeal.values()) list.sort((a, b) => new Date(a.CREATED) - new Date(b.CREATED));
  const builtSeen = new Set(); /* one build per deal per working day */
  for (const act of modelingActs) {
    const person = String(act.RESPONSIBLE_ID);
    if (!modelArrivals.has(person)) continue;
    const arrivedOn = assessedOn(act.CREATED);
    bump(modelArrivals.get(person), arrivedOn);
    let status = 'open'; /* open, other (moved where it does not count), or the day it was finished */
    /* credited on the stage move alone (the activity need not be ticked as done). Every move out of Valuation Modeling to
       Review or Axed counts, once per deal per day. A move back to the M&A Associate (New) or to Action Required does not count,
       so a deal sent back and returned to Modeling is counted once, when it finally leaves Modeling for Review or Axed. */
    {
      const dealId = String(act.OWNER_ID);
      const rows = history.get(dealId) || [];
      const list = actsByDeal.get(dealId) || [];
      const next = list[list.indexOf(act) + 1];
      const start = new Date(act.CREATED), end = next ? new Date(next.CREATED) : null;
      rows.forEach((row, index) => {
        const at = new Date(row.CREATED_TIME);
        if (at < start || (end && at >= end) || index === 0 || rows[index - 1].STAGE_ID !== STAGE.MODELING || row.STAGE_ID === STAGE.MODELING) return;
        const day = completedOn(row.CREATED_TIME);
        const counts = row.STAGE_ID === STAGE.REVIEW || row.STAGE_ID === STAGE.AXED;
        if (counts) {
          if (status === 'open' || status === 'other') status = day;
          const seen = `${dealId}|${day}`;
          if (day >= from && day <= to && !builtSeen.has(seen)) { builtSeen.add(seen); bump(modelBuilt.get(person), day); }
        } else {
          if (status === 'open') status = 'other';
          if (day >= from && day <= to) modelExcluded.set(person, modelExcluded.get(person) + 1);
        }
      });
    }
    if (!(status !== 'open' && status !== 'other' && status <= arrivedOn)) addPending(modelPending.get(person), arrivedOn, { d: String(act.OWNER_ID), t: act.CREATED, s: status });
  }

  /* reviews */
  const reviewArrivals = tally(), reviewBuilt = tally(), reviewPending = new Map(), reviewLeft = tally();
  for (const [dealId, rows] of history.entries()) {
    rows.forEach((row, index) => {
      if (row.STAGE_ID === STAGE.REVIEW) {
        const arrivedOn = assessedOn(row.CREATED_TIME);
        bump(reviewArrivals, arrivedOn);
        const next = rows[index + 1];
        /* waiting: counted on every working day from the day it was assessed (arrived by 4 PM) until the end of the day it left Review */
        const leftReviewOn = next ? etDay(next.CREATED_TIME) : null;
        for (let day = arrivedOn > from ? arrivedOn : from; day <= to && (!leftReviewOn || day < leftReviewOn); day = addDays(day, 1)) if (isWorkingDay(day)) bump(reviewLeft, day);
        let status = 'open';
        if (next) status = reviewDone(next.STAGE_ID) ? completedOn(next.CREATED_TIME) : 'other';
        if (!(status !== 'open' && status !== 'other' && status <= arrivedOn)) addPending(reviewPending, arrivedOn, { d: String(dealId), t: row.CREATED_TIME, s: status });
      }
      if (index > 0 && rows[index - 1].STAGE_ID === STAGE.REVIEW && reviewDone(row.STAGE_ID)) {
        const day = completedOn(row.CREATED_TIME);
        if (day >= from && day <= to) bump(reviewBuilt, day);
      }
    });
  }

  /* videos */
  const videoArrivals = new Map(roster.videos.map(p => [p.bitrixId, tally()]));
  const videoBuilt = new Map(roster.videos.map(p => [p.bitrixId, tally()]));
  const videoPending = new Map(roster.videos.map(p => [p.bitrixId, new Map()]));
  for (const act of videoActs) {
    const person = String(act.RESPONSIBLE_ID);
    if (!videoArrivals.has(person)) continue;
    const arrivedOn = assessedOn(act.CREATED);
    bump(videoArrivals.get(person), arrivedOn);
    const doneDay = act.COMPLETED === 'Y' ? completedOn(act.LAST_UPDATED) : null;
    if (doneDay && doneDay >= from && doneDay <= to) bump(videoBuilt.get(person), doneDay);
    if (!doneDay || doneDay > arrivedOn) addPending(videoPending.get(person), arrivedOn, { d: String(act.OWNER_ID), t: act.CREATED, s: doneDay || 'open' });
  }

  const build = (key, arrivalsOf, builtOf, extra = () => ({}), pendingOf, leftOf) => ({
    ...SPECS[key], title: undefined,
    people: roster[key].map(person => ({ ...person, ...extra(person), daily: dailyTable(SPECS[key], from, to, warmStart, arrivalsOf(person), builtOf(person), pendingOf && pendingOf(person), leftOf && leftOf(person)) }))
  });
  const portal = bitrix.portal();
  return {
    range: { from, to }, timezone: TIME_ZONE, portal, provisional: true, listCap: LIST_CAP,
    reviews: build('reviews', () => reviewArrivals, () => reviewBuilt, undefined, () => reviewPending, () => reviewLeft),
    models: build('models', p => modelArrivals.get(p.bitrixId), p => modelBuilt.get(p.bitrixId), p => ({ notCounted: modelExcluded.get(p.bitrixId) }), p => modelPending.get(p.bitrixId)),
    videos: build('videos', p => videoArrivals.get(p.bitrixId), p => videoBuilt.get(p.bitrixId), undefined, p => videoPending.get(p.bitrixId)),
    notes: [
      'Work that arrives after 4:00 PM ET, or on a weekend, is assessed on the next working day. Completions on a weekend count on the next working day.',
      'Reviews are credited to the Valuation Team Lead role, because Bitrix does not assign a review to a person. Models and videos are credited to the person the Bitrix activity is assigned to.',
      'A model counts only when the deal moves out of Valuation Modeling to Valuation Model For Review or Axed. The Valuation Modeling activity does not have to be ticked as done. A deal counts once per day, and a deal sent back and later finished counts when it finally moves to Review or Axed. Deals sent back to the M&A Associate or to Action Required are not counted.',
      'A day below the goal is a KPI gap only when more arrived than was done, so work was left unfinished. If everything that arrived was done, the day shows "Low volume". Days with no arrivals show "No work arrived".',
      'Valuation Reviews: a day below 60 is a KPI gap only when a deal that reached Valuation Model For Review by 4:00 PM ET (that day or an earlier day) was still waiting there at the end of the day. Deals that arrive after 4:00 PM count for the next working day. If nothing like that was left, the day shows "Low volume".',
      'Videos are counted when the "Video Presentation" activity is marked done, on the day it was last updated.',
      'US holidays are not working days: no goal is set for them and work arriving then is assessed on the next working day.'
    ]
  };
}

async function valuationOutput({ from, to, force }) {
  const { start, end } = resolveRange({ from, to }, DEFAULT_WEEKS, MAX_WEEKS);
  const result = await bitrix.loadCached(`kpi:valuation-output:${start}:${end}`, () => calculate({ from: start, to: end }), force);
  return { ...result.data, cached: result.cached, stale: result.stale, cacheError: result.error || null };
}

module.exports = { valuationOutput };
