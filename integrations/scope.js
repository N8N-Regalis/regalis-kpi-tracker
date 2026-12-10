/* Server-side limits on what a signed-in person can see. Ops sees everything. Everyone else gets only the people in their scope
   (themselves plus the members of their team, see googleAuth.scopeFor). Responses are rebuilt as copies, never edited in place, because
   the calculators hand out cached objects. Anything not listed here is refused for non-Ops (default deny). */

const sum = (list, pick) => list.reduce((total, item) => total + (Number(pick(item)) || 0), 0);
const rate = (num, den) => (den ? Math.round(num / den * 1000) / 10 : null);

/* the paths (under /api) every signed-in person may call: connection status and the person list/KPIs that are filtered below */
const OPEN = new Set(['/comments', '/session', '/health', '/bitrix/test', '/notion/test', '/sheets/test', '/bitrix/stages']);

const SHEET_ASSISTANTS = { 189: 'Brian', 103: 'Aldwin' };

const FILTERS = {
  /* Time to Fill and Audits are credited to named people (Talent Administrators, Auditing Specialists): shown only when one of them is in scope */
  '/kpi/time-to-fill': (d, allow) => {
    const admins = (d.admins || []).filter(a => allow(a.bitrixId));
    return admins.length ? { ...d, admins } : { ...d, admins: [], hires: [] };
  },

  '/kpi/audits': (d, allow) => {
    const specialists = (d.specialists || []).filter(a => allow(a.bitrixId));
    return specialists.length ? { ...d, specialists } : { ...d, specialists: [], items: [] };
  },

  /* the Deal Operations tracker: the Jessa tab is Jessa's own, and the Raw Log has one row per answered LOI with the Assistant's first name */
  '/sheets/Jessa': (d, allow) => (allow('107') ? d : { ...d, rows: [] }),

  '/sheets/Raw Log': (d, allow) => {
    const names = Object.entries(SHEET_ASSISTANTS).filter(([id]) => allow(id)).map(([, name]) => name);
    const rows = d.rows || [];
    const column = (rows[0] || []).indexOf('Assistant');
    return { ...d, rows: rows.length && column >= 0 ? [rows[0], ...rows.slice(1).filter(row => names.includes(row[column]))] : [] };
  },

  '/bitrix/users': (d, allow) => ({ ...d, users: (d.users || []).filter(user => allow(user.id)) }),

  '/kpi/signed-lois': (d, allow) => {
    const analysts = (d.analysts || []).filter(a => allow(a.bitrixId));
    return {
      ...d, analysts, leads: (d.leads || []).filter(l => allow(l.bitrixId)),
      team: {
        ...d.team, headcount: analysts.length, target: analysts.length,
        weekly: (d.weeks || []).map((week, index) => ({ start: week.start, total: sum(analysts, a => a.weekly[index]), inProgress: week.inProgress })),
        daily: analysts.reduce((all, a) => { Object.entries(a.daily || {}).forEach(([day, n]) => { all[day] = (all[day] || 0) + n; }); return all; }, {})
      },
      unattributed: { total: 0, noClient: 0, noAnalyst: 0, notCurrentAnalyst: {}, unknownOption: 0 },
      totalSignedInRange: sum(analysts, a => a.total)
    };
  },

  '/kpi/tasks': (d, allow) => ({ ...d, kpis: (d.kpis || []).map(kpi => ({ ...kpi, people: (kpi.people || []).filter(p => allow(p.bitrixId)) })) }),

  '/kpi/deals-presented': (d, allow) => {
    const associates = (d.associates || []).filter(a => allow(a.bitrixId));
    return {
      ...d, associates,
      totals: { clients: sum(associates, a => a.clients.length), associates: associates.length, dealsPresented: sum(associates, a => sum(a.clients, c => c.deals.length)),
        autoAxedNotCounted: 0, dealsNotMatchedToAClient: 0, dealFlowClientsWithoutAnAssociate: 0 }
    };
  },

  '/kpi/seller-calls': (d, allow) => ({ ...d, coordinators: (d.coordinators || []).filter(c => allow(c.bitrixId)), skipped: { neverInSellerCall: 0, noCoordinatingActivity: 0, notACoordinator: {} } }),

  '/leave': (d, allow) => ({
    ...d, people: Object.fromEntries(Object.entries(d.people || {}).filter(([id]) => allow(id))),
    unmapped: [], unknownNames: [], skippedUnexcused: 0
  }),

  '/kpi/valuation-output': (d, allow) => {
    const trim = block => (block && block.people ? { ...block, people: block.people.filter(p => allow(p.bitrixId)) } : block);
    return { ...d, reviews: trim(d.reviews), models: trim(d.models), videos: trim(d.videos) };
  },

  '/kpi/team-sourcing-health': (d, allow) => {
    const associates = (d.associates || []).filter(a => allow(a.bitrixId));
    return {
      ...d, associates, dealManagers: (d.dealManagers || []).filter(m => allow(m.bitrixId)),
      months: (d.months || []).map(row => {
        const met = associates.filter(a => (a.monthly[row.month] || 0) >= d.baseline).length;
        return { ...row, headcount: associates.length, met, share: associates.length ? Math.round(met / associates.length * 1000) / 10 : null,
          teamTotal: sum(associates, a => a.monthly[row.month]), teamTarget: associates.length * d.baseline };
      })
    };
  },

  '/kpi/closing-agreements': (d, allow) => ({ ...d, analysts: (d.analysts || []).filter(a => allow(a.bitrixId)), unassigned: { total: 0, deals: [] }, notScored: {} }),

  '/kpi/onboarding': (d, allow) => ({ ...d, people: (d.people || []).filter(p => allow(p.bitrixId)), notScored: {}, unattributed: { total: 0, clients: [] }, notCompleted: 0 }),

  '/kpi/team-loi-closing': (d, allow) => ({
    ...d,
    months: (d.months || []).map(row => {
      const members = (row.members || []).filter(m => allow(m.bitrixId));
      const scored = members.filter(m => m.scored), met = scored.filter(m => m.met).length;
      return { ...row, members, headcount: scored.length, met, share: scored.length ? Math.round(met / scored.length * 1000) / 10 : null };
    })
  }),

  /* Deal Acceptance Rate is a company-wide figure credited to the Assistant Deal Managers, so it is shown only when one of them is in scope */
  '/kpi/deal-quality': (d, allow) => {
    const acceptance = d.acceptance || {};
    const assistants = (acceptance.assistantDealManagers || []).filter(m => allow(m.bitrixId));
    const zero = () => ({ accepted: 0, axed: 0, toLoi: 0, other: 0, rate: null });
    const visibleAcceptance = assistants.length
      ? { ...acceptance, assistantDealManagers: assistants }
      : { weekly: (d.weeks || []).map(zero), monthly: {}, total: zero(), daily: {}, axedDeals: [], axedDealsTotal: 0, excludedInternal: 0, assistantDealManagers: [] };
    const sourcing = d.sourcing || {};
    const sumBuckets = list => list.reduce((acc, b) => { ['transferred', 'advanced', 'axed', 'pending'].forEach(k => { acc[k] += b[k] || 0; }); return acc; }, { transferred: 0, advanced: 0, axed: 0, pending: 0 });
    const withRate = b => ({ ...b, rate: rate(b.advanced, b.transferred) });
    const leads = (sourcing.leads || []).map(lead => {
      const associates = (lead.associates || []).filter(a => allow(a.bitrixId));
      if (!associates.length && !allow(lead.bitrixId)) return null;
      const daily = {};
      associates.forEach(a => Object.entries(a.daily || {}).forEach(([day, b]) => { daily[day] = sumBuckets([daily[day] || {}, b]); }));
      return { ...lead, associates,
        weekly: (d.weeks || []).map((week, index) => withRate(sumBuckets(associates.map(a => a.weekly[index] || {})))),
        total: withRate(sumBuckets(associates.map(a => a.total || {}))), daily };
    }).filter(Boolean);
    return { ...d, acceptance: visibleAcceptance, sourcing: { ...sourcing, leads, dealsNotUnderALead: 0, dealsCreditedByPreviousLead: 0, unmappedAssociates: [] } };
  }
};

/* returns { status } to refuse, or { filter } to apply to the JSON the route sends, or {} to leave it alone */
function rule(rawPath, scope, titles) {
  let path = rawPath;
  try { path = decodeURIComponent(rawPath); } catch { /* keep the raw path */ }
  if (scope.all || OPEN.has(path) && !FILTERS[path]) return {};
  /* comments check the person's scope and the user's role inside their own routes, so the gate lets every /comments path through */
  if (path === '/comments' || path.startsWith('/comments/')) return {};
  /* LOI and Closing Conversion is a company-wide figure credited to the Assistant Deal Execution Managers: shown only when one is in scope */
  if (path === '/kpi/conversion') return titles && [...scope.ids].some(id => /^assistant deal exec(ution)? manager$/i.test(titles.get(id) || '')) ? {} : { status: 403 };
  const filter = FILTERS[path];
  if (!filter) return { status: 403 };
  const allow = id => scope.ids.has(String(id));
  return { filter: data => filter(data, allow) };
}

module.exports = { rule };
