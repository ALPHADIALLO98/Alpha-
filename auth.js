const db = require('./db');
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : (req.body && req.body.token) || null;
}
const requireAuth = wrap(async (req, res, next) => {
  const token = bearer(req);
  const user = await db.userByToken(token);
  if (!user) return res.status(401).json({ error: 'Please sign in again.' });
  req.user = user; req.token = token; next();
});
const requireRole = (...roles) => [requireAuth, (req, res, next) =>
  roles.includes(req.user.role) ? next() : res.status(403).json({ error: 'You do not have access to this area.' })];

// small in-memory limiter for login attempts (per email + IP)
const fails = new Map();
function limited(key) {
  const now = Date.now(), rec = (fails.get(key) || []).filter(t => now - t < 15 * 60 * 1000);
  fails.set(key, rec); return rec.length >= 8;
}
function noteFail(key) { const r = fails.get(key) || []; r.push(Date.now()); fails.set(key, r); }
function clearFails(key) { fails.delete(key); }
module.exports = { wrap, requireAuth, requireRole, limited, noteFail, clearFails, bearer };
