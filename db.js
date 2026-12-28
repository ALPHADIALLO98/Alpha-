// Alpha Learning Academy: Postgres data layer.
// Set DATABASE_URL (Render gives you this when you create a PostgreSQL database).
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
async function createUser({ name, email, password, role = 'student', phone = null, mustChange = false, status = 'active' }) {
  if (await getUserByEmail(email)) throw new Error('An account with that email already exists.');
  const r = await q(`INSERT INTO users (name,email,password_hash,role,phone,must_change_password,status)
                     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [String(name).trim(), norm(email), hashPassword(password), role, phone, mustChange, status]);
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
async function toPublicUser(u, token) {
  return { id: u.id, name: u.name, email: u.email, role: u.role,
           enrollments: await enrollmentsOf(u.id), mustChangePassword: u.must_change_password,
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
  if (ex) await q("UPDATE users SET role='admin' WHERE id=$1", [ex.id]);
  else await createUser({ name: 'Administrator', email: ADMIN_EMAIL, password: ADMIN_PASSWORD, role: 'admin' });
  return 'created';
}

module.exports = { pool, q, migrate, hashPassword, checkPassword, createSession, userByToken, destroySession,
  destroyUserSessions, getUserByEmail, createUser, verifyLogin, addEnrollment, enrollmentsOf, toPublicUser, audit, ensureAdmin, norm, notify, parentIds, familyOf, setting };
