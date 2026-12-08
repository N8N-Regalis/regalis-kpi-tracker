const crypto = require('crypto');

/* Sessions only. People sign in with Google (integrations/googleAuth.js); the session is a signed cookie, so nothing is stored on the server. */

const COOKIE = 'kpi_session';
const SESSION_HOURS = 12;

const secret = () => process.env.SESSION_SECRET?.trim() || '';
const sign = payload => crypto.createHmac('sha256', secret()).update(payload).digest('base64url');

function same(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function configured() {
  return Boolean(secret());
}

function readCookie(req) {
  const header = req.get('cookie') || '';
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === COOKIE) return rest.join('=');
  }
  return '';
}

/* the session holds the access level (viewer/admin) and, for a Google sign-in, who the person is */
function sessionUser(req) {
  if (!secret()) return null;
  const [payload, mac] = readCookie(req).split('.');
  if (!payload || !mac || !same(mac, sign(payload))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!['viewer', 'admin'].includes(data.role) || data.exp < Date.now()) return null;
    return { role: data.role, email: data.email || null, name: data.name || null, position: data.position || null, title: data.title || null };
  } catch {
    return null;
  }
}

const sessionRole = req => sessionUser(req)?.role || null;

/* Lax (not Strict) so the cookie is still sent when Google sends the person back to the site */
function startSession(req, res, role, who = {}) {
  const payload = Buffer.from(JSON.stringify({ role, ...who, exp: Date.now() + SESSION_HOURS * 3600 * 1000 })).toString('base64url');
  const secure = req.secure || req.get('x-forwarded-proto') === 'https';
  res.append('Set-Cookie', `${COOKIE}=${payload}.${sign(payload)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_HOURS * 3600}${secure ? '; Secure' : ''}`);
}

function endSession(res) {
  res.append('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

module.exports = { configured, sessionRole, sessionUser, startSession, endSession };
