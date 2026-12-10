const bitrix = require('./bitrix');
const { TIME_ZONE, etDay, mondayOf, addDays, listPaged, listItems, chunk, fullName, historyFor, entriesInto, weeksBetween, resolveRange } = require('./crmHistory');

/* Deal Acceptance Rate (Score Card Mapping KPI 27, Assistant Deal Manager) and
   Sourcing Quality (KPI 28, Deal Sourcing Team Lead). Both are read from Bitrix deal stage history.
   Acceptance: of the deals that left Video Presentation, how many went to Broker Intro Call, Seller Call or IOI Stage (accepted)
   versus Axed. Moving straight to LOI Stage is shown separately and is not in the rate.
   Sourcing quality: of the deals an associate moved into Valuation Modeling / Valuation Model For Review, how many
   later reached Video Presentation. */
const VALUATION = ['FINANCIAL_MODEL', 'MODEL_REVIEW'];
const PRESENTATION = 'DEAL_PRESENTATION';
const ACCEPTED = ['INTRO_CALL', 'SELLER_CALL', 'IOI_STAGE'];
const LOI = 'NEGOTIATION';
const AXED = 'LOSE';
/* the deal's "Reason for Axed" list field; option 993 is "Other - Internal" */
const AXED_REASON_FIELD = 'UF_CRM_1755636401';
const OTHER_INTERNAL = '993';
const TEAM_LEADER_FIELD = 'UF_USR_1779466932710';
/* the deal's "Previous Team Lead" (employee field): when filled, the deal counts for that lead, not the associate's current lead */
const PREVIOUS_LEAD_FIELD = 'UF_CRM_1791215613';
/* the "Team Leader Name" text on an associate's profile -> the lead's full name in Bitrix */
const LEAD_ALIAS = { ea: 'Emmanuel Dominguez Amboya', rox: 'Ma. Roxette Molina Rojas', moeez: 'Moeez Ul Hassan Khan', rana: 'Rana Kamilah Macauba Torres', lemon: 'Lemmuel Rafael De Guzman' };
const normName = text => String(text).trim().replace(/\s+/g, ' ').toLowerCase();
const sameName = (a, b) => normName(a) === normName(b);
const DEFAULT_WEEKS = 8;
const MAX_WEEKS = 60;
const LOOKBACK_DAYS = 120;
const MAX_LISTED = 150;

const rate = (num, den) => (den ? Math.round(num / den * 1000) / 10 : null);
const emptyAcceptance = () => ({ accepted: 0, axed: 0, toLoi: 0, other: 0 });
const emptySourcing = () => ({ transferred: 0, advanced: 0, axed: 0, pending: 0 });

async function calculate({ from, to }) {
  const portal = bitrix.portal();
  const weeks = weeksBetween(from, to);
  const weekIndex = new Map(weeks.map((week, index) => [week.start, index]));
  const months = [...new Set(weeks.flatMap(week => [week.start.slice(0, 7), week.end.slice(0, 7)]))].sort();

  const [users, allUsers, outcomeEntries, valuationEntries] = await Promise.all([
    listPaged('user.get', { FILTER: { ACTIVE: true } }, listItems),
    listPaged('user.get', { FILTER: {} }, listItems),
    entriesInto([...ACCEPTED, LOI, AXED], addDays(from, -1)),
    entriesInto(VALUATION, addDays(from, -1))
  ]);
  const dealIds = new Set([...outcomeEntries, ...valuationEntries].map(entry => String(entry.OWNER_ID)));
  const history = await historyFor(dealIds, addDays(from, -LOOKBACK_DAYS));

  /* ---- Deal Acceptance Rate ---- */
  const acceptance = { weekly: weeks.map(emptyAcceptance), monthly: Object.fromEntries(months.map(month => [month, emptyAcceptance()])), total: emptyAcceptance(), daily: {} };
  const axedDeals = [];
  const exits = [];
  for (const [dealId, rows] of history) {
    rows.forEach((row, index) => {
      if (index === 0 || rows[index - 1].STAGE_ID !== PRESENTATION || row.STAGE_ID === PRESENTATION) return;
      const day = etDay(row.CREATED_TIME);
      if (day < from || day > to) return;
      const kind = ACCEPTED.includes(row.STAGE_ID) ? 'accepted' : row.STAGE_ID === AXED ? 'axed' : row.STAGE_ID === LOI ? 'toLoi' : 'other';
      exits.push({ dealId, day, kind });
    });
  }
  /* deals Axed with the reason "Other - Internal" are not the deal's fault, so they stay out of the rate */
  const internalAxed = new Set();
  const axedIds = [...new Set(exits.filter(exit => exit.kind === 'axed').map(exit => exit.dealId))];
  for (const ids of chunk(axedIds, 50)) {
    (await listPaged('crm.deal.list', { filter: { ID: ids }, select: ['ID', AXED_REASON_FIELD] }, listItems))
      .forEach(deal => { if (String(deal[AXED_REASON_FIELD]) === OTHER_INTERNAL) internalAxed.add(String(deal.ID)); });
  }
  let excludedInternal = 0;
  for (const { dealId, day, kind } of exits) {
    if (kind === 'axed' && internalAxed.has(String(dealId))) { excludedInternal++; continue; }
    for (const bucket of [acceptance.weekly[weekIndex.get(mondayOf(day))], acceptance.monthly[day.slice(0, 7)], acceptance.total]) bucket[kind]++;
    (acceptance.daily[day] = acceptance.daily[day] || emptyAcceptance())[kind]++;
    if (kind === 'axed') axedDeals.push({ id: dealId, day, url: `${portal}/crm/deal/details/${dealId}/` });
  }
  axedDeals.sort((a, b) => (a.day < b.day ? 1 : -1));
  const addRates = bucket => ({ ...bucket, rate: rate(bucket.accepted, bucket.accepted + bucket.axed) });
  const assistantDealManagers = users.filter(user => /^assistant deal manager$/i.test(user.WORK_POSITION || '')).map(user => ({ bitrixId: String(user.ID), name: fullName(user) }));

  /* ---- Sourcing Quality ---- */
  const transfers = new Map();
  for (const [dealId, rows] of history) {
    const first = rows.findIndex(row => VALUATION.includes(row.STAGE_ID));
    if (first < 0) continue;
    const day = etDay(rows[first].CREATED_TIME);
    if (day < from || day > to) continue;
    const after = rows.slice(first + 1);
    const outcome = after.some(row => row.STAGE_ID === PRESENTATION) ? 'advanced' : after.some(row => row.STAGE_ID === AXED) ? 'axed' : 'pending';
    transfers.set(dealId, { dealId, day, week: weekIndex.get(mondayOf(day)), outcome });
  }
  const responsible = new Map();
  for (const ids of chunk([...transfers.keys()], 50)) {
    (await listPaged('crm.deal.list', { filter: { ID: ids }, select: ['ID', 'ASSIGNED_BY_ID'] }, listItems))
      .forEach(deal => responsible.set(String(deal.ID), String(deal.ASSIGNED_BY_ID)));
  }
  const previousLead = new Map();
  for (const ids of chunk([...transfers.keys()], 50)) {
    (await listPaged('crm.deal.list', { filter: { ID: ids }, select: ['ID', PREVIOUS_LEAD_FIELD] }, listItems))
      .forEach(deal => { const value = [].concat(deal[PREVIOUS_LEAD_FIELD] || [])[0]; if (value && String(value) !== '0') previousLead.set(String(deal.ID), String(value)); });
  }

  const leads = users.filter(user => /^deal sourcing (team )?lead$/i.test(user.WORK_POSITION || '')).map(user => ({ bitrixId: String(user.ID), name: fullName(user), associates: new Map() }));
  const leadFor = text => { const full = LEAD_ALIAS[String(text || '').trim().toLowerCase()]; return full ? leads.find(lead => sameName(lead.name, full)) : null; };
  /* everyone with a Team Leader Name on their profile (active, offboarded, or moved to another role) mapped to that lead */
  const userById = new Map(allUsers.map(user => [String(user.ID), user]));
  const rowFor = (lead, id) => {
    let row = lead.associates.get(id);
    if (!row) {
      const user = userById.get(id);
      const name = user ? fullName(user) : `User ${id}`;
      row = { bitrixId: id, name: user && !user.ACTIVE ? `${name} (no longer active)` : name, weekly: weeks.map(emptySourcing), total: emptySourcing(), daily: {} };
      lead.associates.set(id, row);
    }
    return row;
  };
  const currentLead = new Map();
  const unmappedAssociates = [];
  for (const user of allUsers) {
    const associate = /^m&a associate$/i.test(user.WORK_POSITION || '');
    const lead = leadFor(user[TEAM_LEADER_FIELD]);
    if (!lead) { if (associate && user.ACTIVE) unmappedAssociates.push(fullName(user)); continue; }
    currentLead.set(String(user.ID), lead);
    if (associate && user.ACTIVE) rowFor(lead, String(user.ID)).member = true; /* on this lead's team by profile */
  }
  /* a deal counts for the lead in its Previous Team Lead field when filled, otherwise for the owner's current lead */
  let notUnderALead = 0, viaPreviousLead = 0;
  for (const transfer of transfers.values()) {
    const owner = responsible.get(transfer.dealId);
    const previous = leads.find(lead => lead.bitrixId === previousLead.get(transfer.dealId));
    const lead = previous || currentLead.get(owner);
    if (!lead) { notUnderALead++; continue; }
    if (previous) viaPreviousLead++;
    const associate = rowFor(lead, owner);
    for (const bucket of [associate.weekly[transfer.week], associate.total]) {
      bucket.transferred++;
      bucket[transfer.outcome]++;
    }
    const dayBucket = (associate.daily[transfer.day] = associate.daily[transfer.day] || emptySourcing());
    dayBucket.transferred++;
    dayBucket[transfer.outcome]++;
  }
  const sum = list => list.reduce((acc, item) => { Object.keys(acc).forEach(key => { acc[key] += item[key]; }); return acc; }, emptySourcing());
  const mergeDaily = list => list.reduce((all, daily) => { Object.entries(daily).forEach(([day, b]) => { const e = (all[day] = all[day] || emptySourcing()); Object.keys(e).forEach(k => { e[k] += b[k]; }); }); return all; }, {});
  const sourcingRates = bucket => ({ ...bucket, rate: rate(bucket.advanced, bucket.transferred) });
  const sourcingLeads = leads.map(lead => {
    const associates = [...lead.associates.values()];
    return {
      bitrixId: lead.bitrixId, name: lead.name,
      weekly: weeks.map((week, index) => sourcingRates(sum(associates.map(a => a.weekly[index])))),
      total: sourcingRates(sum(associates.map(a => a.total))),
      daily: mergeDaily(associates.map(a => a.daily)),
      associates: associates.map(a => ({ bitrixId: a.bitrixId, name: a.name, member: Boolean(a.member), weekly: a.weekly.map(sourcingRates), total: sourcingRates(a.total), daily: a.daily }))
        .sort((x, y) => x.name.localeCompare(y.name))
    };
  });

  return {
    range: { from, to }, timezone: TIME_ZONE, weeks, months, provisional: true,
    acceptance: {
      weekly: acceptance.weekly.map(addRates),
      monthly: Object.fromEntries(Object.entries(acceptance.monthly).map(([month, bucket]) => [month, addRates(bucket)])),
      total: addRates(acceptance.total),
      daily: acceptance.daily,
      axedDeals: axedDeals.slice(0, MAX_LISTED), axedDealsTotal: axedDeals.length, excludedInternal,
      assistantDealManagers
    },
    sourcing: { leads: sourcingLeads, dealsNotUnderALead: notUnderALead, dealsCreditedByPreviousLead: viaPreviousLead, unmappedAssociates },
    notes: [
      'Deal Acceptance Rate = deals moved from Video Presentation to Broker Intro Call, Seller Call or IOI Stage, divided by those plus deals Axed from Video Presentation. Deals Axed with the reason "Other - Internal" are not counted. Deals that went straight to LOI Stage, or to any other stage, are shown separately and are not in the rate. Deals still sitting in Video Presentation are not counted yet.',
      'Bitrix has no link between an Assistant Deal Manager and specific associates, so the acceptance rate is calculated across all associates and shown on each Assistant Deal Manager.',
      'Sourcing Quality = deals moved into Valuation Modeling or Valuation Model For Review that later reached Video Presentation, divided by all deals moved in. Deals still in valuation count as not yet advanced, so recent weeks are not final. Deals are credited to the deal\'s Responsible person.',
      'A deal counts for the lead named in its Previous Team Lead field when that field is filled (whoever owns the deal, and even if the owner has since left); a deal with no Previous Team Lead counts for the lead on the profile of the deal owner (Team Leader Name), even if the owner has moved to another role or left. An associate belongs to a Deal Sourcing Lead through the "Team Leader Name" text on their Bitrix profile (Rox, Moeez, Lemon, EA, Rana), matched to the lead by full name (EA = Emmanuel Dominguez Amboya, Rox = Ma. Roxette Molina Rojas, Moeez = Moeez Ul Hassan Khan, Rana = Rana Kamilah Macauba Torres, Lemon = Lemmuel Rafael De Guzman).'
    ]
  };
}

async function dealQuality({ from, to, force }) {
  const { start, end } = resolveRange({ from, to }, DEFAULT_WEEKS, MAX_WEEKS);
  const result = await bitrix.loadCached(`kpi:deal-quality:${start}:${end}`, () => calculate({ from: start, to: end }), force);
  return { ...result.data, cached: result.cached, stale: result.stale, cacheError: result.error || null };
}

module.exports = { dealQuality };
