// Alpha Learning Academy: Postgres data layer.
// Set DATABASE_URL (Render gives you this when you create a PostgreSQL database).
const perms = require('./perms');
const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const useSsl = process.env.DATABASE_SSL === 'true' ||
  (process.env.DATABASE_URL && /render\.com|neon\.tech|supabase/.test(process.env.DATABASE_URL));
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: useSsl ? { rejectUnauthorized: false } : undefined,
  max: 10,
});
const q = (text, params) => pool.query(text, params);

async function migrate() {
  await q(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
}

// ---------- passwords (scrypt, built into Node) ----------
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return 's1$' + salt + '$' + crypto.scryptSync(password, salt, 64).toString('hex');
}
function checkPassword(password, stored) {
  const [v, salt, hash] = String(stored).split('$');
  if (v !== 's1' || !salt || !hash) return false;
  const a = Buffer.from(crypto.scryptSync(password, salt, 64).toString('hex'));
  const b = Buffer.from(hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

// ---------- sessions ----------
async function createSession(userId, days = 30) {
  const token = crypto.randomBytes(32).toString('hex');
  await q('INSERT INTO sessions (token_hash,user_id,expires_at) VALUES ($1,$2, now() + ($3 || \' days\')::interval)', [sha(token), userId, String(days)]);
  return token;
}
async function userByToken(token) {
  if (!token) return null;
  const r = await q(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
                     WHERE s.token_hash=$1 AND s.expires_at > now() AND u.status='active'`, [sha(token)]);
  return r.rows[0] || null;
}
async function destroySession(token) { await q('DELETE FROM sessions WHERE token_hash=$1', [sha(token)]); }
async function destroyUserSessions(userId) { await q('DELETE FROM sessions WHERE user_id=$1', [userId]); }

// ---------- users ----------
const norm = (e) => String(e || '').trim().toLowerCase();
async function getUserByEmail(email) { return (await q('SELECT * FROM users WHERE email=$1', [norm(email)])).rows[0] || null; }
async function enrollmentsOf(userId) {
  return (await q("SELECT school_id FROM enrollments WHERE user_id=$1 AND status='active' ORDER BY school_id", [userId])).rows.map(r => r.school_id);
}
async function createUser({ name, email, password, role = 'student', phone = null, mustChange = false, status = 'active', adminLevel = null }) {
  if (await getUserByEmail(email)) throw new Error('An account with that email already exists.');
  const level = role === 'admin' ? (adminLevel || 'full') : null;
  const r = await q(`INSERT INTO users (name,email,password_hash,role,phone,must_change_password,status,admin_level)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [String(name).trim(), norm(email), hashPassword(password), role, phone, mustChange, status, level]);
  return r.rows[0];
}
async function verifyLogin(email, password) {
  const u = await getUserByEmail(email);
  if (!u || u.status !== 'active' || !checkPassword(password, u.password_hash)) return null;
  await q('UPDATE users SET last_login=now() WHERE id=$1', [u.id]);
  return u;
}
async function addEnrollment(userId, schoolId, source = 'admin') {
  await q(`INSERT INTO enrollments (user_id,school_id,status,source) VALUES ($1,$2,'active',$3)
           ON CONFLICT (user_id,school_id) DO UPDATE SET status='active'`, [userId, schoolId, source]);
}
// A student asks for a school: the enrolment waits as 'pending' and an unpaid invoice is created.
async function requestSchool(userId, schoolId) {
  const sc = (await q('SELECT id, name, monthly_price_cents FROM schools WHERE id=$1', [schoolId])).rows[0];
  if (!sc) throw new Error('Unknown school.');
  const cur = (await q('SELECT status FROM enrollments WHERE user_id=$1 AND school_id=$2', [userId, schoolId])).rows[0];
  if (cur && cur.status === 'active') throw new Error('You are already enrolled in ' + sc.name + '.');
  await q(`INSERT INTO enrollments (user_id,school_id,status,source) VALUES ($1,$2,'pending','signup')
           ON CONFLICT (user_id,school_id) DO UPDATE SET status='pending'`, [userId, schoolId]);
  const period = new Date().toISOString().slice(0, 7);
  const days = Number(await setting('invoice_due_days', '7')) || 7;
  const due = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
  await q(`INSERT INTO invoices (user_id,school_id,period,amount_cents,due_on) VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (user_id,school_id,period) DO UPDATE SET status='unpaid' WHERE invoices.status='void'`, [userId, schoolId, period, sc.monthly_price_cents, due]);
  const inv = (await q("SELECT id, amount_cents, due_on FROM invoices WHERE user_id=$1 AND school_id=$2 AND period=$3", [userId, schoolId, period])).rows[0];
  return { school_id: sc.id, school: sc.name, invoice_id: inv.id, amount_cents: inv.amount_cents, due_on: inv.due_on };
}
// Marks an unpaid invoice as paid, records the payment, opens a pending school.
// Safe to call twice: the second call changes nothing and returns {already:true}.
async function settleInvoice(invoiceId, provider, providerRef, note, currency = 'usd') {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const i = (await c.query('SELECT * FROM invoices WHERE id=$1 FOR UPDATE', [invoiceId])).rows[0];
    if (!i) { await c.query('ROLLBACK'); return { missing: true }; }
    if (i.status !== 'unpaid') { await c.query('ROLLBACK'); return { already: true, status: i.status, invoice: i }; }
    const p = (await c.query(`INSERT INTO payments (user_id,school_id,amount_cents,currency,status,provider,provider_ref,note) VALUES ($1,$2,$3,$4,'paid',$5,$6,$7) RETURNING id`,
      [i.user_id, i.school_id, i.amount_cents, currency, provider, providerRef || null, String(note || ('Invoice ' + i.period)).slice(0, 200)])).rows[0];
    await c.query("UPDATE invoices SET status='paid', paid_at=now(), payment_id=$1 WHERE id=$2", [p.id, invoiceId]);
    const act = await c.query("UPDATE enrollments SET status='active' WHERE user_id=$1 AND school_id=$2 AND status='pending'", [i.user_id, i.school_id]);
    await c.query('COMMIT');
    return { ok: true, activated: act.rowCount > 0, invoice: i };
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}
// "GHS=15.5, XOF=600" -> { GHS: 15.5, XOF: 600 }
function parseRates(text) {
  const out = {};
  String(text || '').split(/[,\n;]+/).map(x => x.trim()).filter(Boolean).forEach(part => {
    const m = part.match(/^([A-Za-z]{3})\s*[=:]\s*([0-9]+(?:\.[0-9]+)?)$/);
    if (m && Number(m[2]) > 0 && m[1].toUpperCase() !== 'USD') out[m[1].toUpperCase()] = Number(m[2]);
  });
  return out;
}
async function paymentInfo() {
  return { online: !!process.env.FLW_SECRET_KEY, rates: parseRates(await setting('pay_rates', '')), instructions: await setting('payment_instructions', ''), whatsapp: await setting('academy_whatsapp', ''), email: await setting('academy_email', '') };
}
async function pendingSchoolsOf(userId) {
  return (await q(`SELECT e.school_id, s.name AS school, i.id AS invoice_id, i.amount_cents, i.due_on, i.status AS invoice_status
      FROM enrollments e JOIN schools s ON s.id=e.school_id
      LEFT JOIN LATERAL (SELECT * FROM invoices x WHERE x.user_id=e.user_id AND x.school_id=e.school_id AND x.status='unpaid' ORDER BY x.period DESC LIMIT 1) i ON TRUE
      WHERE e.user_id=$1 AND e.status='pending' ORDER BY e.school_id`, [userId])).rows;
}
async function toPublicUser(u, token) {
  return { id: u.id, name: u.name, email: u.email, role: u.role, phone: u.phone || null,
           adminLevel: u.role === 'admin' ? (u.admin_level || 'full') : null, perms: u.role === 'admin' ? perms.permsOf(u.admin_level || 'full') : null,
           enrollments: await enrollmentsOf(u.id), pendingSchools: await pendingSchoolsOf(u.id), payment: await paymentInfo(), mustChangePassword: u.must_change_password,
           sessionToken: token };
}
async function audit(actorId, action, entity, entityId, detail) {
  await q('INSERT INTO audit_log (actor_id,action,entity,entity_id,detail) VALUES ($1,$2,$3,$4,$5)',
    [actorId || null, action, entity || null, entityId == null ? null : String(entityId), detail ? JSON.stringify(detail) : null]);
}
// ---------- notifications ----------
async function notify(userIds, kind, title, body, link) {
  const ids = [...new Set([].concat(userIds).filter(Boolean))];
  for (const id of ids) await q('INSERT INTO notifications (user_id,kind,title,body,link) VALUES ($1,$2,$3,$4,$5)', [id, kind, title, body || null, link || null]);
}
async function parentIds(studentId) {
  return (await q('SELECT parent_id FROM parent_links WHERE student_id=$1', [studentId])).rows.map(r => r.parent_id);
}
// the student and their parents
async function familyOf(studentId) { return [studentId, ...(await parentIds(studentId))]; }
async function setting(key, def = '') {
  const r = (await q('SELECT value FROM settings WHERE key=$1', [key])).rows[0];
  return r ? r.value : def;
}
// make sure there is at least one admin (set ADMIN_EMAIL and ADMIN_PASSWORD on the server)
async function ensureAdmin() {
  const n = (await q("SELECT count(*)::int AS n FROM users WHERE role='admin'")).rows[0].n;
  if (n > 0) return null;
  const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) return 'no-admin-configured';
  if (ADMIN_PASSWORD.length < 10) throw new Error('ADMIN_PASSWORD must be at least 10 characters.');
  const ex = await getUserByEmail(ADMIN_EMAIL);
  if (ex) await q("UPDATE users SET role='admin', admin_level='owner' WHERE id=$1", [ex.id]);
  else await createUser({ name: 'Administrator', email: ADMIN_EMAIL, password: ADMIN_PASSWORD, role: 'admin', adminLevel: 'owner' });
  return 'created';
}

module.exports = { pool, q, migrate, hashPassword, checkPassword, createSession, userByToken, destroySession,
  destroyUserSessions, getUserByEmail, createUser, verifyLogin, addEnrollment, requestSchool, settleInvoice, parseRates, paymentInfo, pendingSchoolsOf, enrollmentsOf, toPublicUser, audit, ensureAdmin, norm, notify, parentIds, familyOf, setting };
