// Messages between people who are allowed to talk, plus notifications.
const express = require('express');
const db = require('../db');
const { wrap, requireAuth } = require('../auth');
const { q } = db;
const r = express.Router();
r.use(requireAuth);
const bad = (res, m, c = 400) => res.status(c).json({ error: m });
const int = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : 0; };

// Who may this user write to?
async function contactsOf(u) {
  if (u.role === 'admin') return (await q(`SELECT id,name,role FROM users WHERE id<>$1 AND status='active' ORDER BY role, name LIMIT 500`, [u.id])).rows;
  let sql;
  if (u.role === 'teacher') sql = `SELECT DISTINCT x.id, x.name, x.role FROM users x WHERE x.status='active' AND (
      x.id IN (SELECT st.user_id FROM class_students st JOIN classes k ON k.id=st.class_id WHERE k.teacher_id=$1)
      OR x.id IN (SELECT pl.parent_id FROM parent_links pl JOIN class_students st ON st.user_id=pl.student_id JOIN classes k ON k.id=st.class_id WHERE k.teacher_id=$1)
      OR x.role='admin')`;
  else if (u.role === 'student') sql = `SELECT DISTINCT x.id, x.name, x.role FROM users x WHERE x.status='active' AND (
      x.id IN (SELECT k.teacher_id FROM class_students st JOIN classes k ON k.id=st.class_id WHERE st.user_id=$1 AND k.teacher_id IS NOT NULL)
      OR x.role='admin')`;
  else sql = `SELECT DISTINCT x.id, x.name, x.role FROM users x WHERE x.status='active' AND (
      x.id IN (SELECT k.teacher_id FROM parent_links pl JOIN class_students st ON st.user_id=pl.student_id JOIN classes k ON k.id=st.class_id WHERE pl.parent_id=$1 AND k.teacher_id IS NOT NULL)
      OR x.role='admin')`;
  return (await q(sql + ' ORDER BY 2', [u.id])).rows;
}
async function mayMessage(u, toId) {
  if (toId === u.id) return false;
  const other = (await q("SELECT id,role,status FROM users WHERE id=$1", [toId])).rows[0];
  if (!other || other.status !== 'active') return false;
  if (u.role === 'admin' || other.role === 'admin') return true;
  return (await contactsOf(u)).some(c => c.id === toId);
}

r.get('/contacts', wrap(async (req, res) => res.json({ contacts: await contactsOf(req.user) })));
r.get('/unread', wrap(async (req, res) => {
  const [m, n] = await Promise.all([
    q('SELECT count(*)::int AS n FROM messages WHERE recipient_id=$1 AND read_at IS NULL', [req.user.id]),
    q('SELECT count(*)::int AS n FROM notifications WHERE user_id=$1 AND read_at IS NULL', [req.user.id])]);
  res.json({ messages: m.rows[0].n, notifications: n.rows[0].n });
}));
r.get('/threads', wrap(async (req, res) => {
  const rows = (await q(`SELECT DISTINCT ON (t.other) t.other AS user_id, u.name, u.role, t.body, t.created_at, t.sender_id,
        (SELECT count(*)::int FROM messages m2 WHERE m2.recipient_id=$1 AND m2.sender_id=t.other AND m2.read_at IS NULL) AS unread
      FROM (SELECT CASE WHEN sender_id=$1 THEN recipient_id ELSE sender_id END AS other, body, created_at, sender_id
            FROM messages WHERE sender_id=$1 OR recipient_id=$1) t JOIN users u ON u.id=t.other
      ORDER BY t.other, t.created_at DESC`, [req.user.id])).rows;
  rows.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  res.json({ threads: rows });
}));
r.get('/with/:id', wrap(async (req, res) => {
  const id = int(req.params.id);
  const other = (await q('SELECT id,name,role FROM users WHERE id=$1', [id])).rows[0];
  if (!other) return bad(res, 'Person not found.', 404);
  const rows = (await q(`SELECT id, sender_id, body, created_at, read_at FROM messages
      WHERE (sender_id=$1 AND recipient_id=$2) OR (sender_id=$2 AND recipient_id=$1) ORDER BY created_at DESC LIMIT 100`, [req.user.id, id])).rows.reverse();
  await q('UPDATE messages SET read_at=now() WHERE recipient_id=$1 AND sender_id=$2 AND read_at IS NULL', [req.user.id, id]);
  res.json({ with: other, messages: rows, me: req.user.id });
}));
r.post('/send', wrap(async (req, res) => {
  const to = int(req.body.to), body = String(req.body.body || '').trim();
  if (!body) return bad(res, 'Write a message first.');
  if (body.length > 2000) return bad(res, 'Keep the message under 2000 characters.');
  if (!(await mayMessage(req.user, to))) return bad(res, 'You cannot send a message to this person.', 403);
  const m = (await q('INSERT INTO messages (sender_id,recipient_id,body) VALUES ($1,$2,$3) RETURNING id, created_at', [req.user.id, to, body])).rows[0];
  await db.notify(to, 'message', `New message from ${req.user.name}`, body.slice(0, 120), 'messages.html?with=' + req.user.id);
  res.status(201).json({ message: m });
}));

// ---- notifications ----
r.get('/notifications', wrap(async (req, res) => res.json({ notifications: (await q(
  'SELECT id,kind,title,body,link,created_at,read_at FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 40', [req.user.id])).rows })));
r.post('/notifications/read', wrap(async (req, res) => {
  await q('UPDATE notifications SET read_at=now() WHERE user_id=$1 AND read_at IS NULL', [req.user.id]);
  res.json({ ok: true });
}));

module.exports = r;
