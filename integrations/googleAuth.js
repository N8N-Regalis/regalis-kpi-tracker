const crypto = require('crypto');
const sheets = require('./sheets');

/* Google sign-in. The person signs in with their Google account; the email Google confirms is then looked up on the
   "Access list" tab of the admin Google Sheet. Not on the list (or Active is not Yes) = no access.
   Ops gets the admin level; Manager, TL and Contractor get the viewer level until the team filter is built. */

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const STATE_COOKIE = 'kpi_oauth';
const ACCESS_TAB = 'Access list';
const CACHE_MS = 60 * 1000;
/* Contractors do not sign in: a Contractor row (or any unknown role) is refused */
const ROLES = { ops: 'Ops', manager: 'Manager', tl: 'TL' };

const clientId = () => process.env.GOOGLE_OAUTH_CLIENT_ID?.trim() || '';
const clientSecret = () => process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() || '';
const sheetId = () => process.env.GOOGLE_ADMIN_SHEET_ID?.trim() || '1rA7KW4j08yjPhIy87BiGvSc-qTUFGW9p3kwnQS-otmM';

const configured = () => Boolean(clientId() && clientSecret());

/* the address people use (Netlify when hosted), because the redirect back from Google must match what is registered in Google Cloud */
function redirectUri(req) {
  const base = process.env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, '');
  if (base) return `${base}/auth/google/callback`;
  return `${req.protocol}://${req.get('host')}/auth/google/callback`;
}

function readState(req) {
  for (const part of (req.get('cookie') || '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === STATE_COOKIE) return rest.join('=');
  }
  return '';
}

const secureCookie = req => req.secure || req.get('x-forwarded-proto') === 'https' || /^https:/i.test(process.env.PUBLIC_BASE_URL || '');

function start(req, res) {
  const state = crypto.randomBytes(24).toString('base64url');
  res.append('Set-Cookie', `${STATE_COOKIE}=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secureCookie(req) ? '; Secure' : ''}`);
  const params = new URLSearchParams({
    client_id: clientId(), redirect_uri: redirectUri(req), response_type: 'code', scope: 'openid email profile',
    state, prompt: 'select_account'
  });
  res.redirect(`${AUTH_URL}?${params}`);
}

/* the Access list and the Teams tab, re-read from the sheet at most once a minute (a stale copy is kept if the sheet cannot be read) */
const TEAMS_TAB = 'Teams';
let cache = null;
async function directory() {
  if (cache && cache.expires > Date.now()) return cache;
  try {
    const book = await sheets.getWorkbook(sheetId());
    const table = name => {
      const rows = book.tabs[name] || [];
      const header = (rows[0] || []).map(cell => String(cell || '').trim().toLowerCase());
      return { rows: rows.slice(1), at: key => header.indexOf(key) };
    };
    const text = (row, index) => (index < 0 ? '' : String(row[index] ?? '').trim());
    const access = table(ACCESS_TAB);
    const col = { email: access.at('email'), name: access.at('name'), position: access.at('position'), department: access.at('department'), role: access.at('role'), active: access.at('active'), bitrix: access.at('bitrix id') };
    if (col.email < 0 || col.role < 0) throw new Error('Access list needs Email and Role columns');
    const people = access.rows.map(row => ({
      email: text(row, col.email).toLowerCase(), name: text(row, col.name), position: text(row, col.position), department: text(row, col.department),
      title: ROLES[text(row, col.role).toLowerCase()] || '', bitrixId: text(row, col.bitrix).replace(/\D/g, ''),
      active: /^(yes|y|true|1)$/i.test(text(row, col.active))
    })).filter(person => person.email);
    const teamTable = table(TEAMS_TAB);
    const tc = { lead: teamTable.at('lead email'), member: teamTable.at('member bitrix id'), department: teamTable.at('department') };
    const teams = tc.lead < 0 || tc.member < 0 ? [] : teamTable.rows
      .map(row => ({ lead: text(row, tc.lead).toLowerCase(), member: text(row, tc.member).replace(/\D/g, ''), department: text(row, tc.department) })).filter(row => row.lead && row.member);
    cache = { people, teams, expires: Date.now() + CACHE_MS };
  } catch (error) {
    if (!cache) throw error;
    cache = { ...cache, expires: Date.now() + 15_000 };
  }
  return cache;
}

const accessList = async () => (await directory()).people;

/* who is this email? null when they are not listed, are switched off, or have no valid role */
async function findPerson(email) {
  const person = (await accessList()).find(item => item.email === String(email || '').toLowerCase());
  if (!person || !person.active || !person.title) return null;
  return person;
}

/* "Deal Team, Valuation" -> a set of lower-case names with single spaces; empty cells give an empty set */
const departments = value => new Set(String(value || '').split(',').map(name => name.trim().replace(/s+/g, ' ').toLowerCase()).filter(Boolean));

/* Which Bitrix users this person may see. Ops: everyone. A Manager: themselves, everyone in their department (the Access list and the Teams tab
   are both checked), and anyone listed for them on the Teams tab. A TL: themselves and the members listed for them on the Teams tab, nothing more. */
async function scopeFor(person) {
  if (person.title === 'Ops') return { all: true, ids: new Set() };
  const { people, teams } = await directory();
  const ids = new Set(person.bitrixId ? [person.bitrixId] : []);
  teams.filter(row => row.lead === person.email).forEach(row => ids.add(row.member));
  if (person.title === 'Manager') {
    const mine = departments(person.department);
    const inMine = value => [...departments(value)].some(name => mine.has(name));
    if (mine.size) {
      people.filter(item => item.active && item.bitrixId && inMine(item.department)).forEach(item => ids.add(item.bitrixId));
      teams.filter(row => inMine(row.department)).forEach(row => ids.add(row.member));
    }
  }
  return { all: false, ids };
}

async function exchange(code, req) {
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: clientId(), client_secret: clientSecret(), redirect_uri: redirectUri(req), grant_type: 'authorization_code' }),
    signal: AbortSignal.timeout(30_000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.id_token) throw new Error(data.error || 'Google sign-in failed');
  /* the token came straight from Google over HTTPS in answer to our own secret, so it is read, not re-verified */
  const claims = JSON.parse(Buffer.from(data.id_token.split('.')[1], 'base64url').toString());
  if (claims.aud !== clientId() || !/^https:\/\/accounts\.google\.com$|^accounts\.google\.com$/.test(claims.iss) || claims.exp * 1000 < Date.now()) throw new Error('Google sign-in failed');
  if (!claims.email || claims.email_verified !== true) throw new Error('Email not verified');
  return { email: String(claims.email).toLowerCase(), googleName: claims.name || '' };
}

/* returns { person } or { error } where error is one of: state, google, denied, sheet */
async function finish(req, res) {
  const expected = readState(req);
  res.append('Set-Cookie', `${STATE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  const { code, state, error } = req.query;
  if (error || !code) return { error: 'google' };
  if (!expected || typeof state !== 'string' || state.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(expected))) return { error: 'state' };
  let identity;
  try {
    identity = await exchange(String(code), req);
  } catch {
    return { error: 'google' };
  }
  try {
    const person = await findPerson(identity.email);
    return person ? { person: { ...person, name: person.name || identity.googleName } } : { error: 'denied' };
  } catch {
    return { error: 'sheet' };
  }
}

module.exports = { configured, start, finish, findPerson, accessList, directory, scopeFor, sheetId };
