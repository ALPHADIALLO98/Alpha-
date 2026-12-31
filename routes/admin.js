const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { wrap, requireRole } = require('../auth');
const r = express.Router();
r.use(requireRole('admin'));
const perms = require('../perms');
r.use(perms.guard);
const isOwner = (u) => (u.admin_level || 'full') === 'owner';
const { q } = db;

const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });
const intOr = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };
const ROLES = ['student', 'teacher', 'admin', 'parent'];
const emailOk = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(e || ''));
const tempPassword = () => crypto.randomBytes(9).toString('base64').replace(/[^A-Za-z0-9]/g, 'x').slice(0, 12);
const page = (req) => { const limit = Math.min(intOr(req.query.limit, 25), 200); const p = Math.max(intOr(req.query.page, 1), 1); return { limit, offset: (p - 1) * limit, page: p }; };
const like = (s) => '%' + String(s).replace(/[%_\\]/g, '\\$&') + '%';
const csv = (rows, cols) => [cols.join(','), ...rows.map(o => cols.map(c => { const v = o[c] == null ? '' : String(o[c]); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }).join(','))].join('\n');
async function tx(fn) {
  const c = await db.pool.connect();
  try { await c.query('BEGIN'); const out = await fn(c); await c.query('COMMIT'); return out; }
  catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const pub = (u) => { const { password_hash, ...rest } = u; return rest; };

// ---------- overview ----------
r.get('/stats', wrap(async (req, res) => {
  const one = async (sql, p) => (await q(sql, p)).rows;
  const [roles, schools, rev, upcoming, recent, classes, trend] = await Promise.all([
    one("SELECT role, count(*)::int AS n FROM users WHERE status='active' GROUP BY role"),
    one(`SELECT s.id, s.name, count(e.id) FILTER (WHERE e.status='active')::int AS students
         FROM schools s LEFT JOIN enrollments e ON e.school_id=s.id GROUP BY s.id ORDER BY s.id`),
    one("SELECT coalesce(sum(amount_cents),0)::int AS cents FROM payments WHERE status='paid' AND created_at > now() - interval '30 days'"),
    one(`SELECT cs.id, cs.topic, cs.starts_at, cs.duration_min, c.title AS class_title, u.name AS teacher
         FROM class_sessions cs JOIN classes c ON c.id=cs.class_id LEFT JOIN users u ON u.id=c.teacher_id
         WHERE cs.starts_at > now() AND cs.status='scheduled' ORDER BY cs.starts_at LIMIT 8`),
    one("SELECT id,name,email,role,created_at FROM users ORDER BY created_at DESC LIMIT 6"),
    one("SELECT count(*)::int AS n FROM classes WHERE status='open'"),
    one(`SELECT to_char(d::date,'YYYY-MM-DD') AS day, count(u.id)::int AS n
         FROM generate_series(now()::date - 13, now()::date, '1 day') d
         LEFT JOIN users u ON u.created_at::date = d::date GROUP BY d ORDER BY d`),
  ]);
  const by = Object.fromEntries(roles.map(x => [x.role, x.n]));
  res.json({ students: by.student || 0, teachers: by.teacher || 0, parents: by.parent || 0, admins: by.admin || 0,
    revenue30dCents: rev[0].cents, openClasses: classes[0].n, schools, upcoming, recent, signupTrend: trend });
}));

// ---------- users ----------
r.get('/users', wrap(async (req, res) => {
  const { limit, offset, page: p } = page(req);
  const w = [], v = [];
  if (ROLES.includes(req.query.role)) { v.push(req.query.role); w.push(`u.role=$${v.length}`); }
  if (['active', 'suspended'].includes(req.query.status)) { v.push(req.query.status); w.push(`u.status=$${v.length}`); }
  if (req.query.q) { v.push(like(req.query.q)); w.push(`(u.name ILIKE $${v.length} OR u.email ILIKE $${v.length})`); }
  const where = w.length ? 'WHERE ' + w.join(' AND ') : '';
  const total = (await q(`SELECT count(*)::int AS n FROM users u ${where}`, v)).rows[0].n;
  const rows = (await q(`SELECT u.id,u.name,u.email,u.role,u.status,u.phone,u.created_at,u.last_login,
      coalesce((SELECT array_agg(e.school_id ORDER BY e.school_id) FROM enrollments e WHERE e.user_id=u.id AND e.status='active'),'{}') AS schools
      FROM users u ${where} ORDER BY u.created_at DESC LIMIT ${limit} OFFSET ${offset}`, v)).rows;
  res.json({ users: rows, total, page: p, limit });
}));
r.get('/users.csv', wrap(async (req, res) => {
  const rows = (await q('SELECT id,name,email,role,status,phone,created_at,last_login FROM users ORDER BY id')).rows;
  res.type('text/csv').attachment('users.csv').send(csv(rows, ['id', 'name', 'email', 'role', 'status', 'phone', 'created_at', 'last_login']));
}));
r.get('/users/:id', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0);
  const u = (await q('SELECT * FROM users WHERE id=$1', [id])).rows[0];
  if (!u) return bad(res, 'User not found.', 404);
  const [enr, classes, pays] = await Promise.all([
    q('SELECT e.id,e.school_id,e.status,e.source,e.created_at FROM enrollments e WHERE e.user_id=$1 ORDER BY e.created_at', [id]),
    q(`SELECT c.id,c.title,'student' AS as FROM class_students cs JOIN classes c ON c.id=cs.class_id WHERE cs.user_id=$1
       UNION ALL SELECT c.id,c.title,'teacher' FROM classes c WHERE c.teacher_id=$1`, [id]),
    q('SELECT id,school_id,amount_cents,currency,status,provider,created_at FROM payments WHERE user_id=$1 ORDER BY created_at DESC LIMIT 20', [id])]);
  const kids = (await q(`SELECT s.id,s.name,pl.relation FROM parent_links pl JOIN users s ON s.id=pl.student_id WHERE pl.parent_id=$1 ORDER BY s.name`, [id])).rows;
  const parents = (await q(`SELECT p.id,p.name,p.phone,pl.relation FROM parent_links pl JOIN users p ON p.id=pl.parent_id WHERE pl.student_id=$1 ORDER BY p.name`, [id])).rows;
  res.json({ user: pub(u), enrollments: enr.rows, classes: classes.rows, payments: pays.rows, children: kids, parents });
}));
// Only the owner may create, change, suspend, reset or delete administrator accounts, and nobody may touch the owner (except the owner editing their own details).
function adminTargetBlock(req, target, body = {}) {
  if (!target || target.role !== 'admin') return null;
  if (req.user.id === target.id && (body.role !== undefined || body.status !== undefined)) return null; // the self-change rule answers this
  if (!isOwner(req.user)) return 'Only the owner can change administrator accounts.';
  if (target.admin_level === 'owner' && !(req.user.id === target.id && body.role === undefined && body.status === undefined)) return 'The owner account cannot be changed here.';
  return null;
}
r.post('/users', wrap(async (req, res) => {
  const { name, email, role = 'student', phone } = req.body;
  if (role === 'admin') return bad(res, 'Add administrators from the Team & admins page.', 403);
  if (!name || !String(name).trim()) return bad(res, 'Name is required.');
  if (!emailOk(email)) return bad(res, 'A valid email is required.');
  if (!ROLES.includes(role)) return bad(res, 'Role must be student, teacher, parent or admin.');
  let pw = req.body.password, generated = false;
  if (!pw) { pw = tempPassword(); generated = true; }
  else if (String(pw).length < 8) return bad(res, 'Password must be at least 8 characters.');
  let u;
  try { u = await db.createUser({ name, email, password: pw, role, phone: phone || null, mustChange: generated }); }
  catch (e) { return bad(res, e.message, 409); }
  await db.audit(req.user.id, 'user.create', 'user', u.id, { email: u.email, role });
  res.status(201).json({ user: pub(u), temporaryPassword: generated ? pw : undefined });
}));
async function lastAdminGuard(id, newRole, newStatus) {
  const u = (await q('SELECT role,status FROM users WHERE id=$1', [id])).rows[0];
  if (!u || u.role !== 'admin' || u.status !== 'active') return null;
  if ((newRole && newRole !== 'admin') || newStatus === 'suspended') {
    const n = (await q("SELECT count(*)::int AS n FROM users WHERE role='admin' AND status='active'")).rows[0].n;
    if (n <= 1) return 'You cannot remove or suspend the last active administrator.';
  }
  return null;
}
// Permanent delete. Only for accounts with no money or teaching history; otherwise suspend instead.
r.delete('/users/:id', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0);
  const u = (await q('SELECT id, name, role, status FROM users WHERE id=$1', [id])).rows[0];
  if (!u) return bad(res, 'User not found.', 404);
  if (id === req.user.id) return bad(res, 'You cannot delete your own account.');
  const blk0 = adminTargetBlock(req, (await q('SELECT * FROM users WHERE id=$1', [id])).rows[0]); if (blk0) return bad(res, blk0, 403);
  if (u.role === 'admin' && u.status === 'active' && (await q("SELECT count(*)::int AS n FROM users WHERE role='admin' AND status='active'")).rows[0].n <= 1) return bad(res, 'This is the last administrator. Create another one first.');
  const used = (await q(`SELECT
      (SELECT count(*) FROM payments WHERE user_id=$1 AND status='paid')::int AS pays,
      (SELECT count(*) FROM invoices WHERE user_id=$1 AND status='paid')::int AS invs,
      (SELECT count(*) FROM payroll_payments WHERE teacher_id=$1)::int AS payroll,
      (SELECT count(*) FROM certificates WHERE user_id=$1)::int AS certs,
      (SELECT count(*) FROM classes WHERE teacher_id=$1)::int AS classes`, [id])).rows[0];
  if (used.pays || used.invs || used.payroll || used.certs || used.classes) {
    return bad(res, u.role === 'teacher' && used.classes ? 'This teacher still has classes. Give the classes to another teacher first, then suspend the account (suspending keeps the history and pay records).'
      : 'This person has payments, pay records or certificates, so deleting would erase the academy records. Use Suspend instead: they can no longer sign in, and the records stay.');
  }
  await q('DELETE FROM users WHERE id=$1', [id]);
  await db.audit(req.user.id, 'user.delete', 'user', id, { name: u.name, role: u.role });
  res.json({ ok: true });
}));
r.patch('/users/:id', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0); const b = req.body; const sets = [], v = [];
  const cur = (await q('SELECT * FROM users WHERE id=$1', [id])).rows[0];
  if (!cur) return bad(res, 'User not found.', 404);
  { const blk = adminTargetBlock(req, cur, b); if (blk) return bad(res, blk, 403); }
  if (b.role === 'admin' && cur.role !== 'admin') return bad(res, 'Add administrators from the Team & admins page.', 403);
  if (b.role !== undefined && !ROLES.includes(b.role)) return bad(res, 'Invalid role.');
  if (b.status !== undefined && !['active', 'suspended'].includes(b.status)) return bad(res, 'Invalid status.');
  if (id === req.user.id && ((b.role && b.role !== 'admin') || b.status === 'suspended')) return bad(res, 'You cannot change your own role or suspend yourself.');
  const g = await lastAdminGuard(id, b.role, b.status); if (g) return bad(res, g);
  if (b.name !== undefined) { if (!String(b.name).trim()) return bad(res, 'Name cannot be empty.'); v.push(String(b.name).trim()); sets.push(`name=$${v.length}`); }
  if (b.email !== undefined) {
    if (!emailOk(b.email)) return bad(res, 'A valid email is required.');
    const ex = await db.getUserByEmail(b.email); if (ex && ex.id !== id) return bad(res, 'That email is already used.', 409);
    v.push(db.norm(b.email)); sets.push(`email=$${v.length}`);
  }
  if (b.phone !== undefined) { v.push(b.phone || null); sets.push(`phone=$${v.length}`); }
  if (b.role !== undefined) { v.push(b.role); sets.push(`role=$${v.length}`); if (b.role !== 'admin') sets.push('admin_level=NULL'); }
  if (b.status !== undefined) { v.push(b.status); sets.push(`status=$${v.length}`); }
  if (!sets.length) return bad(res, 'Nothing to update.');
  v.push(id);
  const u = (await q(`UPDATE users SET ${sets.join(',')} WHERE id=$${v.length} RETURNING *`, v)).rows[0];
  if (b.status === 'suspended' || (b.role && b.role !== cur.role)) await db.destroyUserSessions(id);
  await db.audit(req.user.id, 'user.update', 'user', id, { changed: Object.keys(b) });
  res.json({ user: pub(u) });
}));
r.post('/users/:id/reset-password', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0);
  { const t = (await q('SELECT * FROM users WHERE id=$1', [id])).rows[0]; const blk = adminTargetBlock(req, t); if (blk && !(t && t.id === req.user.id)) return bad(res, blk, 403); }
  const pw = tempPassword();
  const u = (await q('UPDATE users SET password_hash=$1, must_change_password=TRUE WHERE id=$2 RETURNING id,email', [db.hashPassword(pw), id])).rows[0];
  if (!u) return bad(res, 'User not found.', 404);
  await db.destroyUserSessions(id);
  await db.audit(req.user.id, 'user.reset_password', 'user', id);
  res.json({ temporaryPassword: pw });
}));

// ---------- schools & courses ----------
r.get('/schools', wrap(async (req, res) => res.json({ schools: (await q('SELECT * FROM schools ORDER BY id')).rows })));
r.patch('/schools/:id', wrap(async (req, res) => {
  const { monthly_price_cents, active, name } = req.body; const sets = [], v = [];
  if (monthly_price_cents !== undefined) { const n = intOr(monthly_price_cents, -1); if (n < 0 || n > 1000000) return bad(res, 'Price must be between 0 and 10000.00.'); v.push(n); sets.push(`monthly_price_cents=$${v.length}`); }
  if (active !== undefined) { v.push(!!active); sets.push(`active=$${v.length}`); }
  if (name) { v.push(String(name).trim()); sets.push(`name=$${v.length}`); }
  if (!sets.length) return bad(res, 'Nothing to update.');
  v.push(req.params.id);
  const s = (await q(`UPDATE schools SET ${sets.join(',')} WHERE id=$${v.length} RETURNING *`, v)).rows[0];
  if (!s) return bad(res, 'School not found.', 404);
  await db.audit(req.user.id, 'school.update', 'school', s.id, req.body);
  res.json({ school: s });
}));
r.get('/courses', wrap(async (req, res) => {
  const v = [], w = [];
  if (req.query.school) { v.push(req.query.school); w.push(`c.school_id=$${v.length}`); }
  if (req.query.q) { v.push(like(req.query.q)); w.push(`c.title ILIKE $${v.length}`); }
  const rows = (await q(`SELECT c.*, (SELECT count(*)::int FROM classes k WHERE k.course_id=c.id) AS classes
     FROM courses c ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY c.school_id, c.track, c.title`, v)).rows;
  res.json({ courses: rows });
}));
const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
r.post('/courses', wrap(async (req, res) => {
  const { school_id, track, title, level, description, lessons } = req.body;
  if (!school_id || !track || !title) return bad(res, 'School, track and title are required.');
  try {
    const c = (await q(`INSERT INTO courses (school_id,track,slug,title,level,description,lessons) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [school_id, slugify(track), slugify(req.body.slug || title), String(title).trim(), level || null, description || null, intOr(lessons, 0)])).rows[0];
    await db.audit(req.user.id, 'course.create', 'course', c.id, { title: c.title });
    res.status(201).json({ course: c });
  } catch (e) { return bad(res, e.code === '23505' ? 'That course already exists in this track.' : e.code === '23503' ? 'Unknown school.' : e.message, 409); }
}));
r.patch('/courses/:id', wrap(async (req, res) => {
  const b = req.body, sets = [], v = [];
  for (const k of ['title', 'level', 'description']) if (b[k] !== undefined) { v.push(b[k]); sets.push(`${k}=$${v.length}`); }
  if (b.lessons !== undefined) { v.push(intOr(b.lessons, 0)); sets.push(`lessons=$${v.length}`); }
  if (b.active !== undefined) { v.push(!!b.active); sets.push(`active=$${v.length}`); }
  if (!sets.length) return bad(res, 'Nothing to update.');
  v.push(intOr(req.params.id, 0));
  const c = (await q(`UPDATE courses SET ${sets.join(',')} WHERE id=$${v.length} RETURNING *`, v)).rows[0];
  if (!c) return bad(res, 'Course not found.', 404);
  await db.audit(req.user.id, 'course.update', 'course', c.id, b);
  res.json({ course: c });
}));

// ---------- enrollments ----------
r.get('/enrollments', wrap(async (req, res) => {
  const { limit, offset, page: p } = page(req); const v = [], w = [];
  if (req.query.school) { v.push(req.query.school); w.push(`e.school_id=$${v.length}`); }
  if (req.query.status) { v.push(req.query.status); w.push(`e.status=$${v.length}`); }
  if (req.query.q) { v.push(like(req.query.q)); w.push(`(u.name ILIKE $${v.length} OR u.email ILIKE $${v.length})`); }
  const where = w.length ? 'WHERE ' + w.join(' AND ') : '';
  const total = (await q(`SELECT count(*)::int AS n FROM enrollments e JOIN users u ON u.id=e.user_id ${where}`, v)).rows[0].n;
  const rows = (await q(`SELECT e.id,e.school_id,e.status,e.source,e.created_at,u.id AS user_id,u.name,u.email
     FROM enrollments e JOIN users u ON u.id=e.user_id ${where} ORDER BY e.created_at DESC LIMIT ${limit} OFFSET ${offset}`, v)).rows;
  res.json({ enrollments: rows, total, page: p, limit });
}));
r.post('/enrollments', wrap(async (req, res) => {
  const uid = intOr(req.body.user_id, 0), sid = req.body.school_id;
  const u = (await q('SELECT id,role FROM users WHERE id=$1', [uid])).rows[0];
  if (!u) return bad(res, 'User not found.', 404);
  if (u.role !== 'student') return bad(res, 'Only students can be enrolled in a school.');
  if (!(await q('SELECT 1 FROM schools WHERE id=$1', [sid])).rowCount) return bad(res, 'Unknown school.');
  await db.addEnrollment(uid, sid, 'admin');
  await db.audit(req.user.id, 'enrollment.add', 'user', uid, { school: sid });
  res.status(201).json({ ok: true });
}));
r.patch('/enrollments/:id', wrap(async (req, res) => {
  if (!['active', 'cancelled', 'expired'].includes(req.body.status)) return bad(res, 'Invalid status.');
  const e = (await q('UPDATE enrollments SET status=$1 WHERE id=$2 RETURNING *', [req.body.status, intOr(req.params.id, 0)])).rows[0];
  if (!e) return bad(res, 'Enrollment not found.', 404);
  await db.audit(req.user.id, 'enrollment.update', 'enrollment', e.id, { status: e.status });
  res.json({ enrollment: e });
}));

// ---------- classes & sessions ----------
const CLASS_SQL = `SELECT k.*, c.title AS course_title, c.school_id, t.name AS teacher_name,
   (SELECT count(*)::int FROM class_students s WHERE s.class_id=k.id) AS students,
   (SELECT count(*)::int FROM class_sessions s WHERE s.class_id=k.id) AS sessions
   FROM classes k JOIN courses c ON c.id=k.course_id LEFT JOIN users t ON t.id=k.teacher_id`;
async function teacherCheck(res, tid) {
  if (tid == null || tid === '') return true;
  const t = (await q('SELECT role,status FROM users WHERE id=$1', [intOr(tid, 0)])).rows[0];
  if (!t || t.role !== 'teacher' || t.status !== 'active') { bad(res, 'The teacher must be an active teacher account.'); return false; }
  return true;
}
r.get('/classes', wrap(async (req, res) => {
  const v = [], w = [];
  if (req.query.school) { v.push(req.query.school); w.push(`c.school_id=$${v.length}`); }
  if (req.query.status) { v.push(req.query.status); w.push(`k.status=$${v.length}`); }
  res.json({ classes: (await q(`${CLASS_SQL} ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY k.created_at DESC`, v)).rows });
}));
r.get('/classes/:id', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0);
  const k = (await q(`${CLASS_SQL} WHERE k.id=$1`, [id])).rows[0];
  if (!k) return bad(res, 'Class not found.', 404);
  const [st, se] = await Promise.all([
    q('SELECT u.id,u.name,u.email FROM class_students s JOIN users u ON u.id=s.user_id WHERE s.class_id=$1 ORDER BY u.name', [id]),
    q('SELECT * FROM class_sessions WHERE class_id=$1 ORDER BY starts_at', [id])]);
  res.json({ class: k, students: st.rows, sessions: se.rows });
}));
r.post('/classes', wrap(async (req, res) => {
  const { course_id, title, teacher_id, capacity, notes } = req.body;
  if (!(await q('SELECT 1 FROM courses WHERE id=$1', [intOr(course_id, 0)])).rowCount) return bad(res, 'Choose a valid course.');
  if (!title || !String(title).trim()) return bad(res, 'Class title is required.');
  const cap = intOr(capacity, 30); if (cap < 1 || cap > 500) return bad(res, 'Capacity must be between 1 and 500.');
  if (!(await teacherCheck(res, teacher_id))) return;
  const k = (await q('INSERT INTO classes (course_id,title,teacher_id,capacity,notes) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [intOr(course_id, 0), String(title).trim(), teacher_id ? intOr(teacher_id, 0) : null, cap, notes || null])).rows[0];
  await db.audit(req.user.id, 'class.create', 'class', k.id, { title });
  res.status(201).json({ class: (await q(`${CLASS_SQL} WHERE k.id=$1`, [k.id])).rows[0] });
}));
r.patch('/classes/:id', wrap(async (req, res) => {
  const b = req.body, sets = [], v = [], id = intOr(req.params.id, 0);
  if (b.title !== undefined) { if (!String(b.title).trim()) return bad(res, 'Title cannot be empty.'); v.push(String(b.title).trim()); sets.push(`title=$${v.length}`); }
  if (b.teacher_id !== undefined) { if (!(await teacherCheck(res, b.teacher_id))) return; v.push(b.teacher_id ? intOr(b.teacher_id, 0) : null); sets.push(`teacher_id=$${v.length}`); }
  if (b.capacity !== undefined) {
    const cap = intOr(b.capacity, 0); const n = (await q('SELECT count(*)::int AS n FROM class_students WHERE class_id=$1', [id])).rows[0].n;
    if (cap < Math.max(1, n)) return bad(res, `Capacity cannot be lower than the ${n} students already in the class.`);
    v.push(cap); sets.push(`capacity=$${v.length}`);
  }
  if (b.status !== undefined) { if (!['open', 'closed', 'archived'].includes(b.status)) return bad(res, 'Invalid status.'); v.push(b.status); sets.push(`status=$${v.length}`); }
  if (b.notes !== undefined) { v.push(b.notes || null); sets.push(`notes=$${v.length}`); }
  if (!sets.length) return bad(res, 'Nothing to update.');
  v.push(id);
  const k = (await q(`UPDATE classes SET ${sets.join(',')} WHERE id=$${v.length} RETURNING id`, v)).rows[0];
  if (!k) return bad(res, 'Class not found.', 404);
  await db.audit(req.user.id, 'class.update', 'class', id, b);
  res.json({ class: (await q(`${CLASS_SQL} WHERE k.id=$1`, [id])).rows[0] });
}));
r.post('/classes/:id/students', wrap(async (req, res) => {
  const cid = intOr(req.params.id, 0), uid = intOr(req.body.user_id, 0);
  try {
    await tx(async (c) => {
      const k = (await c.query(`SELECT k.capacity, k.status, co.school_id FROM classes k JOIN courses co ON co.id=k.course_id WHERE k.id=$1 FOR UPDATE OF k`, [cid])).rows[0];
      if (!k) throw Object.assign(new Error('Class not found.'), { code: 404 });
      if (k.status !== 'open') throw new Error('This class is not open for new students.');
      const u = (await c.query('SELECT role,status FROM users WHERE id=$1', [uid])).rows[0];
      if (!u || u.role !== 'student' || u.status !== 'active') throw new Error('Choose an active student.');
      const en = await c.query("SELECT 1 FROM enrollments WHERE user_id=$1 AND school_id=$2 AND status='active'", [uid, k.school_id]);
      if (!en.rowCount) throw new Error('This student is not enrolled in the school of this course. Enrol them first.');
      const n = (await c.query('SELECT count(*)::int AS n FROM class_students WHERE class_id=$1', [cid])).rows[0].n;
      if (n >= k.capacity) throw new Error('This class is full.');
      await c.query('INSERT INTO class_students (class_id,user_id) VALUES ($1,$2)', [cid, uid]);
    });
  } catch (e) { return bad(res, e.code === '23505' ? 'The student is already in this class.' : e.message, e.code === 404 ? 404 : e.code === '23505' ? 409 : 400); }
  await db.audit(req.user.id, 'class.add_student', 'class', cid, { user_id: uid });
  res.status(201).json({ ok: true });
}));
r.delete('/classes/:id/students/:uid', wrap(async (req, res) => {
  await q('DELETE FROM class_students WHERE class_id=$1 AND user_id=$2', [intOr(req.params.id, 0), intOr(req.params.uid, 0)]);
  await db.audit(req.user.id, 'class.remove_student', 'class', req.params.id, { user_id: req.params.uid });
  res.json({ ok: true });
}));
r.post('/classes/:id/sessions', wrap(async (req, res) => {
  const cid = intOr(req.params.id, 0); const { topic, starts_at } = req.body;
  const dur = intOr(req.body.duration_min, 60), weeks = Math.min(Math.max(intOr(req.body.repeat_weeks, 1), 1), 52);
  if (!(await q('SELECT 1 FROM classes WHERE id=$1', [cid])).rowCount) return bad(res, 'Class not found.', 404);
  if (!topic || !String(topic).trim()) return bad(res, 'Topic is required.');
  const start = new Date(starts_at); if (isNaN(start)) return bad(res, 'Choose a valid start date and time.');
  if (dur < 5 || dur > 480) return bad(res, 'Duration must be between 5 and 480 minutes.');
  const tch = (await q('SELECT teacher_id FROM classes WHERE id=$1', [cid])).rows[0].teacher_id;
  if (tch && req.body.force !== true) {
    for (let i = 0; i < weeks; i++) {
      const s0 = new Date(start.getTime() + i * 7 * 86400000), e0 = new Date(s0.getTime() + dur * 60000);
      const c = (await q(`SELECT cs.topic, cs.starts_at, k.title FROM class_sessions cs JOIN classes k ON k.id=cs.class_id
          WHERE k.teacher_id=$1 AND cs.status<>'cancelled' AND cs.starts_at < $3 AND cs.starts_at + (cs.duration_min || ' minutes')::interval > $2 LIMIT 1`, [tch, s0.toISOString(), e0.toISOString()])).rows[0];
      if (c) return bad(res, `Clash: this teacher already teaches "${c.title}" at ${new Date(c.starts_at).toISOString().slice(0, 16).replace('T', ' ')} UTC. Choose another time.`, 409);
    }
  }
  const made = [];
  const zoom = require('./zoom');
  const ct = (await q('SELECT title FROM classes WHERE id=$1', [cid])).rows[0].title;
  for (let i = 0; i < weeks; i++) {
    const d = new Date(start.getTime() + i * 7 * 86400000);
    let join = 'https://meet.jit.si/ALA-' + crypto.randomBytes(8).toString('hex'), startUrl = null, zid = null, zpw = null;
    if (zoom.configured()) {
      try { const m = await zoom.createMeeting({ topic: `${ct}: ${String(topic).trim()}`, startsAt: d, durationMin: dur }); join = m.joinUrl; startUrl = m.startUrl; zid = m.id; zpw = m.passcode; } catch (e) { /* keep the automatic room if Zoom refuses */ }
    }
    made.push((await q('INSERT INTO class_sessions (class_id,topic,starts_at,duration_min,join_url,start_url,zoom_meeting_id,zoom_passcode) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *', [cid, String(topic).trim(), d.toISOString(), dur, join, startUrl, zid, zpw])).rows[0]);
  }
  await db.audit(req.user.id, 'session.create', 'class', cid, { count: made.length, first: made[0].starts_at });
  res.status(201).json({ sessions: made });
}));
r.patch('/sessions/:id', wrap(async (req, res) => {
  const b = req.body, sets = [], v = [];
  if (b.topic !== undefined) { v.push(String(b.topic).trim()); sets.push(`topic=$${v.length}`); }
  if (b.starts_at !== undefined) { const d = new Date(b.starts_at); if (isNaN(d)) return bad(res, 'Invalid date.'); v.push(d.toISOString()); sets.push(`starts_at=$${v.length}`); }
  if (b.duration_min !== undefined) { const n = intOr(b.duration_min, 0); if (n < 5 || n > 480) return bad(res, 'Duration must be between 5 and 480 minutes.'); v.push(n); sets.push(`duration_min=$${v.length}`); }
  if (b.status !== undefined) { if (!['scheduled', 'live', 'completed', 'cancelled'].includes(b.status)) return bad(res, 'Invalid status.'); v.push(b.status); sets.push(`status=$${v.length}`);  if (b.status !== 'completed') sets.push('confirmed_at=NULL, confirmed_by=NULL'); }
  if (!sets.length) return bad(res, 'Nothing to update.');
  v.push(intOr(req.params.id, 0));
  const s = (await q(`UPDATE class_sessions SET ${sets.join(',')} WHERE id=$${v.length} RETURNING *`, v)).rows[0];
  if (!s) return bad(res, 'Session not found.', 404);
  await db.audit(req.user.id, 'session.update', 'session', s.id, b);
  res.json({ session: s });
}));
r.delete('/sessions/:id', wrap(async (req, res) => {
  const n = (await q('DELETE FROM class_sessions WHERE id=$1', [intOr(req.params.id, 0)])).rowCount;
  if (!n) return bad(res, 'Session not found.', 404);
  await db.audit(req.user.id, 'session.delete', 'session', req.params.id);
  res.json({ ok: true });
}));
r.get('/timetable', wrap(async (req, res) => {
  const from = new Date(req.query.from || Date.now() - 86400000), to = new Date(req.query.to || Date.now() + 14 * 86400000);
  if (isNaN(from) || isNaN(to)) return bad(res, 'Invalid date range.');
  res.json({ sessions: (await q(`SELECT cs.*, k.title AS class_title, c.school_id, t.name AS teacher_name
     FROM class_sessions cs JOIN classes k ON k.id=cs.class_id JOIN courses c ON c.id=k.course_id LEFT JOIN users t ON t.id=k.teacher_id
     WHERE cs.starts_at BETWEEN $1 AND $2 ORDER BY cs.starts_at`, [from.toISOString(), to.toISOString()])).rows });
}));

// ---------- payments ----------
const PAY_SQL = `SELECT p.*, u.name, u.email FROM payments p JOIN users u ON u.id=p.user_id`;
r.get('/payments', wrap(async (req, res) => {
  const { limit, offset, page: p } = page(req); const v = [], w = [];
  if (req.query.status) { v.push(req.query.status); w.push(`p.status=$${v.length}`); }
  if (req.query.school) { v.push(req.query.school); w.push(`p.school_id=$${v.length}`); }
  if (req.query.q) { v.push(like(req.query.q)); w.push(`(u.name ILIKE $${v.length} OR u.email ILIKE $${v.length})`); }
  const where = w.length ? 'WHERE ' + w.join(' AND ') : '';
  const total = (await q(`SELECT count(*)::int AS n, coalesce(sum(p.amount_cents) FILTER (WHERE p.status='paid'),0)::int AS paid FROM payments p JOIN users u ON u.id=p.user_id ${where}`, v)).rows[0];
  const rows = (await q(`${PAY_SQL} ${where} ORDER BY p.created_at DESC LIMIT ${limit} OFFSET ${offset}`, v)).rows;
  res.json({ payments: rows, total: total.n, paidCents: total.paid, page: p, limit });
}));
r.get('/payments.csv', wrap(async (req, res) => {
  const rows = (await q(`${PAY_SQL} ORDER BY p.created_at DESC`)).rows.map(x => ({ ...x, amount: (x.amount_cents / 100).toFixed(2) }));
  res.type('text/csv').attachment('payments.csv').send(csv(rows, ['id', 'name', 'email', 'school_id', 'amount', 'currency', 'status', 'provider', 'provider_ref', 'created_at']));
}));
r.post('/payments', wrap(async (req, res) => {
  const { user_id, school_id, amount_cents, status = 'paid', note, enroll } = req.body;
  const amt = intOr(amount_cents, -1);
  if (amt < 0 || amt > 100000000) return bad(res, 'Enter a valid amount.');
  if (!['paid', 'pending', 'failed', 'refunded'].includes(status)) return bad(res, 'Invalid status.');
  if (!(await q('SELECT 1 FROM users WHERE id=$1', [intOr(user_id, 0)])).rowCount) return bad(res, 'User not found.', 404);
  if (school_id && !(await q('SELECT 1 FROM schools WHERE id=$1', [school_id])).rowCount) return bad(res, 'Unknown school.');
  const p = (await q(`INSERT INTO payments (user_id,school_id,amount_cents,status,provider,note) VALUES ($1,$2,$3,$4,'manual',$5) RETURNING *`,
    [intOr(user_id, 0), school_id || null, amt, status, note || null])).rows[0];
  if (enroll && status === 'paid' && school_id) await db.addEnrollment(p.user_id, school_id, 'payment');
  await db.audit(req.user.id, 'payment.create', 'payment', p.id, { amount_cents: amt, status });
  res.status(201).json({ payment: p });
}));
r.patch('/payments/:id', wrap(async (req, res) => {
  if (!['paid', 'pending', 'failed', 'refunded'].includes(req.body.status)) return bad(res, 'Invalid status.');
  const p = (await q('UPDATE payments SET status=$1 WHERE id=$2 RETURNING *', [req.body.status, intOr(req.params.id, 0)])).rows[0];
  if (!p) return bad(res, 'Payment not found.', 404);
  await db.audit(req.user.id, 'payment.update', 'payment', p.id, { status: p.status });
  res.json({ payment: p });
}));

// ---------- announcements ----------
r.get('/announcements', wrap(async (req, res) => res.json({ announcements: (await q(
  'SELECT a.*, u.name AS author FROM announcements a LEFT JOIN users u ON u.id=a.author_id ORDER BY a.pinned DESC, a.created_at DESC LIMIT 100')).rows })));
r.post('/announcements', wrap(async (req, res) => {
  const { title, body, audience = 'all', school_id, pinned } = req.body;
  if (!title || !body) return bad(res, 'Title and message are required.');
  if (!['all', 'students', 'teachers', 'parents'].includes(audience)) return bad(res, 'Invalid audience.');
  if (school_id && !(await q('SELECT 1 FROM schools WHERE id=$1', [school_id])).rowCount) return bad(res, 'Unknown school.');
  const a = (await q('INSERT INTO announcements (author_id,title,body,audience,school_id,pinned) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
    [req.user.id, String(title).trim(), String(body).trim(), audience, school_id || null, !!pinned])).rows[0];
  await db.audit(req.user.id, 'announcement.create', 'announcement', a.id, { title });
  res.status(201).json({ announcement: a });
}));
r.patch('/announcements/:id', wrap(async (req, res) => {
  const b = req.body, sets = [], v = [];
  for (const k of ['title', 'body']) if (b[k] !== undefined) { v.push(String(b[k]).trim()); sets.push(`${k}=$${v.length}`); }
  if (b.pinned !== undefined) { v.push(!!b.pinned); sets.push(`pinned=$${v.length}`); }
  if (!sets.length) return bad(res, 'Nothing to update.');
  v.push(intOr(req.params.id, 0));
  const a = (await q(`UPDATE announcements SET ${sets.join(',')} WHERE id=$${v.length} RETURNING *`, v)).rows[0];
  if (!a) return bad(res, 'Announcement not found.', 404);
  res.json({ announcement: a });
}));
r.delete('/announcements/:id', wrap(async (req, res) => {
  const n = (await q('DELETE FROM announcements WHERE id=$1', [intOr(req.params.id, 0)])).rowCount;
  if (!n) return bad(res, 'Announcement not found.', 404);
  await db.audit(req.user.id, 'announcement.delete', 'announcement', req.params.id);
  res.json({ ok: true });
}));

// ---------- parents, WhatsApp number, notes ----------
r.get('/settings', wrap(async (req, res) => {
  const rows = (await q("SELECT key,value FROM settings")).rows;
  res.json({ settings: Object.fromEntries(rows.map(x => [x.key, x.value])), payOnline: !!process.env.FLW_SECRET_KEY, payWebhook: !!process.env.FLW_SECRET_HASH });
}));
r.put('/settings', wrap(async (req, res) => {
  const b = req.body || {};
  const put = (k, v) => q(`INSERT INTO settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [k, String(v)]);
  if (b.academy_whatsapp !== undefined) {
    const digits = String(b.academy_whatsapp).replace(/[\s()+-]/g, '');
    if (digits && !/^\d{8,15}$/.test(digits)) return bad(res, 'Enter the WhatsApp number with country code, digits only, for example 233241234567.');
    await put('academy_whatsapp', digits);
  }
  if (b.payment_instructions !== undefined) { const t = String(b.payment_instructions).trim(); if (t.length > 1000) return bad(res, 'Payment instructions must be 1000 characters or fewer.'); await put('payment_instructions', t); }
  if (b.pay_rates !== undefined) {
    const t = String(b.pay_rates).trim();
    const parsed = db.parseRates(t);
    const parts = t.split(/[,\n;]+/).map(x => x.trim()).filter(Boolean);
    if (parts.length !== Object.keys(parsed).length) return bad(res, 'Write local prices like this: GHS=15.5, XOF=600  (3-letter currency code, then how many you get for 1 US dollar).');
    await put('pay_rates', Object.entries(parsed).map(([k, v]) => k + '=' + v).join(', '));
  }
  if (b.academy_email !== undefined) { const t = String(b.academy_email).trim(); if (t && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t)) return bad(res, 'Enter a valid email address.'); await put('academy_email', t); }
  if (b.require_approval !== undefined) await put('require_approval', b.require_approval === true || b.require_approval === 'true' ? 'true' : 'false');
  if (b.sibling_discount_percent !== undefined) {
    const n = Number(b.sibling_discount_percent); if (!Number.isInteger(n) || n < 0 || n > 100) return bad(res, 'The sibling discount must be a whole number from 0 to 100.');
    await put('sibling_discount_percent', n);
  }
  if (b.invoice_due_days !== undefined) {
    const n = Number(b.invoice_due_days); if (!Number.isInteger(n) || n < 0 || n > 90) return bad(res, 'Days until an invoice is due must be from 0 to 90.');
    await put('invoice_due_days', n);
  }
  await db.audit(req.user.id, 'settings.update', 'settings', null, Object.keys(b));
  const rows = (await q("SELECT key,value FROM settings")).rows;
  res.json({ settings: Object.fromEntries(rows.map(x => [x.key, x.value])) });
}));
r.get('/parent-links', wrap(async (req, res) => res.json({ links: (await q(
  `SELECT pl.parent_id, pl.student_id, pl.relation, p.name AS parent_name, p.phone AS parent_phone, s.name AS student_name
   FROM parent_links pl JOIN users p ON p.id=pl.parent_id JOIN users s ON s.id=pl.student_id ORDER BY p.name, s.name`)).rows })));
r.post('/parent-links', wrap(async (req, res) => {
  const pid = intOr(req.body.parent_id, 0), sid = intOr(req.body.student_id, 0);
  const rel = req.body.relation ? String(req.body.relation).trim().slice(0, 40) : null;
  const p = (await q('SELECT role,status FROM users WHERE id=$1', [pid])).rows[0];
  const s = (await q('SELECT role,status FROM users WHERE id=$1', [sid])).rows[0];
  if (!p || p.role !== 'parent') return bad(res, 'Choose a parent account.');
  if (!s || s.role !== 'student') return bad(res, 'Choose a student account.');
  await q(`INSERT INTO parent_links (parent_id,student_id,relation) VALUES ($1,$2,$3)
           ON CONFLICT (parent_id,student_id) DO UPDATE SET relation=EXCLUDED.relation`, [pid, sid, rel]);
  await db.audit(req.user.id, 'parent.link', 'user', pid, { student_id: sid });
  res.status(201).json({ ok: true });
}));
r.delete('/parent-links/:parent/:student', wrap(async (req, res) => {
  const n = (await q('DELETE FROM parent_links WHERE parent_id=$1 AND student_id=$2', [intOr(req.params.parent, 0), intOr(req.params.student, 0)])).rowCount;
  if (!n) return bad(res, 'Link not found.', 404);
  await db.audit(req.user.id, 'parent.unlink', 'user', req.params.parent, { student_id: req.params.student });
  res.json({ ok: true });
}));
r.get('/users/:id/notes', wrap(async (req, res) => res.json({ notes: (await q(
  `SELECT n.id, n.body, n.created_at, u.name AS author FROM progress_notes n LEFT JOIN users u ON u.id=n.author_id
   WHERE n.student_id=$1 ORDER BY n.created_at DESC LIMIT 50`, [intOr(req.params.id, 0)])).rows })));
r.post('/users/:id/notes', wrap(async (req, res) => {
  const body = String(req.body.body || '').trim();
  if (!body) return bad(res, 'Write a note first.');
  if (body.length > 1000) return bad(res, 'Keep the note under 1000 characters.');
  const s = (await q('SELECT role FROM users WHERE id=$1', [intOr(req.params.id, 0)])).rows[0];
  if (!s || s.role !== 'student') return bad(res, 'Notes can only be added to students.');
  const n = (await q('INSERT INTO progress_notes (student_id,author_id,body) VALUES ($1,$2,$3) RETURNING *', [intOr(req.params.id, 0), req.user.id, body])).rows[0];
  await db.notify(await db.familyOf(intOr(req.params.id, 0)), 'comment', 'New comment from the academy', body.slice(0, 120), 'student.html');
  await db.audit(req.user.id, 'note.create', 'user', req.params.id);
  res.status(201).json({ note: n });
}));

// ---------- approvals (when new sign-ups need approval) ----------
r.get('/pending', wrap(async (req, res) => res.json({ users: (await q("SELECT id,name,email,phone,created_at FROM users WHERE status='pending' ORDER BY created_at")).rows })));
r.post('/users/:id/approve', wrap(async (req, res) => {
  const u = (await q("UPDATE users SET status='active' WHERE id=$1 AND status='pending' RETURNING id,name,email,phone", [intOr(req.params.id, 0)])).rows[0];
  if (!u) return bad(res, 'No pending registration found.', 404);
  await db.audit(req.user.id, 'user.approve', 'user', u.id); res.json({ user: u });
}));
r.post('/users/:id/reject', wrap(async (req, res) => {
  const n = (await q("DELETE FROM users WHERE id=$1 AND status='pending'", [intOr(req.params.id, 0)])).rowCount;
  if (!n) return bad(res, 'No pending registration found.', 404);
  await db.audit(req.user.id, 'user.reject', 'user', req.params.id); res.json({ ok: true });
}));

// ---------- team & administrator levels ----------
const levelInfo = () => Object.entries(perms.LEVELS).map(([id, l]) => ({ id, label: l.label, desc: l.desc, perms: l.perms }));
r.get('/team', wrap(async (req, res) => {
  const admins = (await q(`SELECT id,name,email,phone,status,admin_level,created_at,last_login FROM users WHERE role='admin' ORDER BY (admin_level='owner') DESC, created_at`)).rows
    .map(x => ({ ...x, admin_level: x.admin_level || 'full' }));
  res.json({ admins, levels: levelInfo(), me: { id: req.user.id, level: req.user.admin_level || 'full', perms: perms.permsOf(req.user.admin_level || 'full'), isOwner: isOwner(req.user) } });
}));
const ownerOnly = (req, res, next) => isOwner(req.user) ? next() : bad(res, 'Only the owner can manage administrators.', 403);
r.post('/team', ownerOnly, wrap(async (req, res) => {
  const { name, email, phone } = req.body; const level = req.body.level || 'full';
  if (!name || !String(name).trim()) return bad(res, 'Name is required.');
  if (!emailOk(email)) return bad(res, 'A valid email is required.');
  if (!perms.HIRED.includes(level)) return bad(res, 'Choose Full administrator, Finance, Academic or Support.');
  const pw = tempPassword(); let u;
  try { u = await db.createUser({ name, email, password: pw, role: 'admin', phone: phone || null, mustChange: true, adminLevel: level }); }
  catch (e) { return bad(res, e.message, 409); }
  await db.audit(req.user.id, 'admin.create', 'user', u.id, { email: u.email, level });
  res.status(201).json({ admin: pub(u), temporaryPassword: pw });
}));
async function hiredTarget(req, res) {
  const t = (await q("SELECT * FROM users WHERE id=$1 AND role='admin'", [intOr(req.params.id, 0)])).rows[0];
  if (!t) { bad(res, 'Administrator not found.', 404); return null; }
  if (t.admin_level === 'owner') { bad(res, 'The owner account cannot be changed.', 403); return null; }
  if (t.id === req.user.id) { bad(res, 'You cannot change your own administrator account.', 403); return null; }
  return t;
}
r.patch('/team/:id', ownerOnly, wrap(async (req, res) => {
  const t = await hiredTarget(req, res); if (!t) return;
  const { level, status } = req.body; const sets = [], v = [];
  if (level !== undefined) { if (!perms.HIRED.includes(level)) return bad(res, 'Invalid level.'); v.push(level); sets.push(`admin_level=$${v.length}`); }
  if (status !== undefined) { if (!['active', 'suspended'].includes(status)) return bad(res, 'Invalid status.'); v.push(status); sets.push(`status=$${v.length}`); }
  if (!sets.length) return bad(res, 'Nothing to update.');
  v.push(t.id);
  const u = (await q(`UPDATE users SET ${sets.join(',')} WHERE id=$${v.length} RETURNING *`, v)).rows[0];
  if (status === 'suspended') await db.destroyUserSessions(t.id);
  await db.audit(req.user.id, 'admin.update', 'user', t.id, { level, status });
  res.json({ admin: pub(u) });
}));
r.delete('/team/:id', ownerOnly, wrap(async (req, res) => {
  const t = await hiredTarget(req, res); if (!t) return;
  try {
    await q('DELETE FROM users WHERE id=$1', [t.id]);
    await db.audit(req.user.id, 'admin.delete', 'user', t.id, { name: t.name, email: t.email });
    res.json({ ok: true });
  } catch (e) {
    if (e.code !== '23503') throw e; // this admin has recorded actions: keep the records, remove access
    await q("UPDATE users SET status='suspended' WHERE id=$1", [t.id]); await db.destroyUserSessions(t.id);
    await db.audit(req.user.id, 'admin.suspend', 'user', t.id, { reason: 'has records' });
    res.json({ ok: true, suspended: true, message: 'This administrator has recorded actions, so the account was suspended instead of deleted. Their history stays.' });
  }
}));
r.post('/team/:id/reset-password', ownerOnly, wrap(async (req, res) => {
  const t = (await q("SELECT * FROM users WHERE id=$1 AND role='admin'", [intOr(req.params.id, 0)])).rows[0];
  if (!t) return bad(res, 'Administrator not found.', 404);
  if (t.admin_level === 'owner' && t.id !== req.user.id) return bad(res, 'The owner account cannot be changed.', 403);
  const pw = tempPassword();
  await q('UPDATE users SET password_hash=$1, must_change_password=TRUE WHERE id=$2', [db.hashPassword(pw), t.id]);
  await db.destroyUserSessions(t.id);
  await db.audit(req.user.id, 'user.reset_password', 'user', t.id);
  res.json({ temporaryPassword: pw });
}));


// ---------- teacher applications (the "Teach with us" form) ----------
const APP_STATUS = ['new', 'shortlisted', 'interview', 'rejected', 'hired'];
r.get('/applications', wrap(async (req, res) => {
  const st = APP_STATUS.includes(req.query.status) ? req.query.status : null, term = String(req.query.q || '').trim();
  const params = [], where = [];
  if (st) { params.push(st); where.push(`status=$${params.length}`); }
  if (term) { params.push('%' + term.toLowerCase() + '%'); where.push(`(lower(name) LIKE $${params.length} OR lower(email) LIKE $${params.length})`); }
  const rows = (await q(`SELECT * FROM teacher_applications ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY (status='new') DESC, created_at DESC LIMIT 200`, params)).rows;
  const counts = Object.fromEntries((await q('SELECT status, count(*)::int AS n FROM teacher_applications GROUP BY status')).rows.map(x => [x.status, x.n]));
  res.json({ applications: rows, counts });
}));
r.patch('/applications/:id', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0), b = req.body || {};
  const a = (await q('SELECT * FROM teacher_applications WHERE id=$1', [id])).rows[0];
  if (!a) return bad(res, 'Application not found.', 404);
  if (a.status === 'hired') return bad(res, 'This person is already hired. Manage them in Users.');
  const status = b.status === undefined ? a.status : b.status;
  if (!APP_STATUS.includes(status) || status === 'hired') return bad(res, 'Choose New, Shortlisted, Interview or Rejected. Use the Hire button to hire.');
  const notes = b.notes === undefined ? a.notes : String(b.notes || '').slice(0, 2000);
  const x = (await q('UPDATE teacher_applications SET status=$1, notes=$2, reviewed_by=$3, reviewed_at=now() WHERE id=$4 RETURNING *', [status, notes, req.user.id, id])).rows[0];
  await db.audit(req.user.id, 'application.review', 'application', id, { status });
  res.json({ application: x });
}));
r.post('/applications/:id/hire', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0);
  const a = (await q('SELECT * FROM teacher_applications WHERE id=$1', [id])).rows[0];
  if (!a) return bad(res, 'Application not found.', 404);
  if (a.status === 'hired') return bad(res, 'This person is already hired.');
  const pw = tempPassword(); let u;
  try { u = await db.createUser({ name: a.name, email: a.email, password: pw, role: 'teacher', phone: a.phone || null, mustChange: true }); }
  catch (e) { return bad(res, 'An account with this email already exists. Open it in Users instead.', 409); }
  await q("UPDATE teacher_applications SET status='hired', user_id=$1, reviewed_by=$2, reviewed_at=now() WHERE id=$3", [u.id, req.user.id, id]);
  await db.audit(req.user.id, 'application.hire', 'user', u.id, { application: id, email: u.email });
  res.status(201).json({ user: pub(u), temporaryPassword: pw });
}));
r.delete('/applications/:id', wrap(async (req, res) => {
  const a = (await q('SELECT status FROM teacher_applications WHERE id=$1', [intOr(req.params.id, 0)])).rows[0];
  if (!a) return bad(res, 'Application not found.', 404);
  if (a.status !== 'rejected') return bad(res, 'Only rejected applications can be deleted.');
  await q('DELETE FROM teacher_applications WHERE id=$1', [intOr(req.params.id, 0)]);
  res.json({ ok: true });
}));


// ---------- staff shifts and timesheets ----------
const iso = (v) => { const d = new Date(v); return isNaN(d) ? null : d; };
r.get('/shifts/staff', wrap(async (req, res) => res.json({ staff: (await q("SELECT id,name,role,email FROM users WHERE role IN ('teacher','admin') AND status='active' ORDER BY role, name")).rows })));
r.get('/shifts', wrap(async (req, res) => {
  const from = iso(req.query.from) || new Date(Date.now() - 86400000), to = iso(req.query.to) || new Date(Date.now() + 14 * 86400000);
  const params = [from, to]; let w = '';
  if (intOr(req.query.user_id, 0)) { params.push(intOr(req.query.user_id, 0)); w = ` AND sh.user_id=$${params.length}`; }
  const rows = (await q(`SELECT sh.*, u.name AS person, u.role, u.phone FROM shifts sh JOIN users u ON u.id=sh.user_id
      WHERE sh.starts_at >= $1 AND sh.starts_at < $2${w} ORDER BY sh.starts_at LIMIT 500`, params)).rows;
  res.json({ shifts: rows });
}));
r.post('/shifts', wrap(async (req, res) => {
  const b = req.body || {}, uid = intOr(b.user_id, 0), title = String(b.title || '').trim().slice(0, 120), a = iso(b.starts_at), z = iso(b.ends_at);
  const weeks = Math.min(12, Math.max(0, intOr(b.repeat_weeks, 0)));
  if (!title) return bad(res, 'Give the shift a title, for example "Support desk".');
  if (!a || !z) return bad(res, 'Choose the start and end time.');
  if (z <= a) return bad(res, 'The shift must end after it starts.');
  if (z - a > 16 * 3600000) return bad(res, 'A shift can be 16 hours long at most.');
  const u = (await q("SELECT id,name,role,status FROM users WHERE id=$1", [uid])).rows[0];
  if (!u || !['teacher', 'admin'].includes(u.role) || u.status !== 'active') return bad(res, 'Choose an active teacher or administrator.');
  const made = [];
  for (let i = 0; i <= weeks; i++) {
    const s0 = new Date(a.getTime() + i * 7 * 86400000), e0 = new Date(z.getTime() + i * 7 * 86400000);
    if ((await q("SELECT 1 FROM shifts WHERE user_id=$1 AND status='scheduled' AND starts_at < $3 AND ends_at > $2", [uid, s0, e0])).rowCount)
      return bad(res, `${u.name} already has a shift at that time${i ? ' (week ' + (i + 1) + ')' : ''}.`, 409);
    made.push([s0, e0]);
  }
  const out = [];
  for (const [s0, e0] of made) out.push((await q('INSERT INTO shifts (user_id,title,starts_at,ends_at,notes,created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *', [uid, title, s0, e0, String(b.notes || '').slice(0, 500) || null, req.user.id])).rows[0]);
  await db.notify([uid], 'shift', 'New shift for you', `${title}: ${a.toISOString().slice(0, 16).replace('T', ' ')} UTC${weeks ? ' (repeats weekly for ' + (weeks + 1) + ' weeks)' : ''}.`, u.role === 'admin' ? 'admin/index.html#myshifts' : 'teacher.html');
  await db.audit(req.user.id, 'shift.create', 'user', uid, { title, count: out.length });
  res.status(201).json({ shifts: out });
}));
r.patch('/shifts/:id', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0), b = req.body || {};
  const s = (await q('SELECT * FROM shifts WHERE id=$1', [id])).rows[0];
  if (!s) return bad(res, 'Shift not found.', 404);
  if (s.clock_in) return bad(res, 'This shift already has clock times. Adjust it in Timesheets.');
  const title = b.title === undefined ? s.title : String(b.title).trim().slice(0, 120), a = b.starts_at ? iso(b.starts_at) : new Date(s.starts_at), z = b.ends_at ? iso(b.ends_at) : new Date(s.ends_at);
  const status = b.status === undefined ? s.status : b.status;
  if (!title || !a || !z || z <= a) return bad(res, 'Check the title and times.');
  if (!['scheduled', 'cancelled'].includes(status)) return bad(res, 'Invalid status.');
  if (status === 'scheduled' && (await q("SELECT 1 FROM shifts WHERE user_id=$1 AND id<>$2 AND status='scheduled' AND starts_at < $4 AND ends_at > $3", [s.user_id, id, a, z])).rowCount) return bad(res, 'This overlaps another shift of the same person.', 409);
  const x = (await q('UPDATE shifts SET title=$1, starts_at=$2, ends_at=$3, status=$4, notes=$5, noshow_alerted_at=NULL WHERE id=$6 RETURNING *', [title, a, z, status, b.notes === undefined ? s.notes : String(b.notes || '').slice(0, 500) || null, id])).rows[0];
  await db.audit(req.user.id, 'shift.update', 'user', s.user_id, { shift: id, status });
  res.json({ shift: x });
}));
r.delete('/shifts/:id', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0), s = (await q('SELECT clock_in FROM shifts WHERE id=$1', [id])).rows[0];
  if (!s) return bad(res, 'Shift not found.', 404);
  if (s.clock_in) return bad(res, 'This shift already has clock times and cannot be deleted. Cancel it or adjust it in Timesheets.');
  await q('DELETE FROM shifts WHERE id=$1', [id]); res.json({ ok: true });
}));
const TSSQL = `SELECT sh.id, sh.title, sh.starts_at, sh.ends_at, sh.clock_in, sh.clock_out, sh.approved_at, sh.approved_minutes, u.id AS user_id, u.name AS person, u.role,
    (extract(epoch FROM (coalesce(sh.clock_out, least(now(), sh.ends_at)) - sh.clock_in))/60)::int AS worked_min
    FROM shifts sh JOIN users u ON u.id=sh.user_id WHERE sh.clock_in IS NOT NULL`;
r.get('/timesheets', wrap(async (req, res) => {
  const st = req.query.status, from = iso(req.query.from) || new Date(Date.now() - 31 * 86400000), to = iso(req.query.to) || new Date(Date.now() + 86400000);
  let w = ' AND sh.starts_at >= $1 AND sh.starts_at < $2';
  if (st === 'pending') w += ' AND sh.approved_at IS NULL'; else if (st === 'approved') w += ' AND sh.approved_at IS NOT NULL';
  const rows = (await q(`${TSSQL}${w} ORDER BY sh.starts_at DESC LIMIT 300`, [from, to])).rows;
  const noshows = await require('../noshow').current();
  res.json({ timesheets: rows, noshows });
}));
r.post('/timesheets/:id/approve', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0), s = (await q('SELECT * FROM shifts WHERE id=$1', [id])).rows[0];
  if (!s || !s.clock_in) return bad(res, 'Timesheet not found.', 404);
  if (!s.clock_out) return bad(res, 'This person has not clocked out yet. Use "Close shift" if they forgot.');
  if (s.approved_at) return bad(res, 'Already approved.');
  const worked = Math.max(0, Math.round((new Date(s.clock_out) - new Date(s.clock_in)) / 60000));
  const minutes = req.body && req.body.minutes != null && req.body.minutes !== '' ? intOr(req.body.minutes, -1) : worked;
  if (minutes < 0 || minutes > 960) return bad(res, 'Minutes must be between 0 and 960.');
  const x = (await q('UPDATE shifts SET approved_at=now(), approved_by=$1, approved_minutes=$2 WHERE id=$3 RETURNING *', [req.user.id, minutes, id])).rows[0];
  await db.audit(req.user.id, 'timesheet.approve', 'user', s.user_id, { shift: id, minutes });
  res.json({ shift: x });
}));
r.post('/timesheets/:id/close', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0), s = (await q('SELECT * FROM shifts WHERE id=$1', [id])).rows[0];
  if (!s || !s.clock_in) return bad(res, 'Timesheet not found.', 404);
  if (s.clock_out) return bad(res, 'Already closed.');
  const when = new Date(Math.min(Date.now(), new Date(s.ends_at).getTime()));
  const x = (await q('UPDATE shifts SET clock_out=$1 WHERE id=$2 RETURNING *', [when, id])).rows[0];
  await db.audit(req.user.id, 'timesheet.close', 'user', s.user_id, { shift: id });
  res.json({ shift: x });
}));


// ---------- staff tasks ----------
const TASK_PRI = ['low', 'normal', 'high'], TASK_ST = ['open', 'in_progress', 'done'];
r.get('/tasks', wrap(async (req, res) => {
  const where = [], params = [];
  if (TASK_ST.includes(req.query.status)) { params.push(req.query.status); where.push(`t.status=$${params.length}`); }
  else if (req.query.status === 'active') where.push("t.status<>'done'");
  if (intOr(req.query.assignee, 0)) { params.push(intOr(req.query.assignee, 0)); where.push(`t.assignee_id=$${params.length}`); }
  const rows = (await q(`SELECT t.*, a.name AS assignee, a.role AS assignee_role, a.phone AS assignee_phone, c.name AS created_by_name,
      (t.status<>'done' AND t.due_at IS NOT NULL AND t.due_at < now()) AS overdue
      FROM tasks t JOIN users a ON a.id=t.assignee_id LEFT JOIN users c ON c.id=t.created_by ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY (t.status='done'), (t.due_at IS NULL), t.due_at, t.id DESC LIMIT 300`, params)).rows;
  res.json({ tasks: rows });
}));
r.post('/tasks', wrap(async (req, res) => {
  const b = req.body || {}, title = String(b.title || '').trim().slice(0, 160), uid = intOr(b.assignee_id, 0);
  const due = b.due_at ? new Date(b.due_at) : null, pri = b.priority || 'normal';
  if (!title) return bad(res, 'Give the task a title.');
  if (due && isNaN(due)) return bad(res, 'Check the due date.');
  if (!TASK_PRI.includes(pri)) return bad(res, 'Priority must be low, normal or high.');
  const u = (await q("SELECT id,name,role,status FROM users WHERE id=$1", [uid])).rows[0];
  if (!u || !['teacher', 'admin'].includes(u.role) || u.status !== 'active') return bad(res, 'Choose an active teacher or administrator.');
  const t = (await q('INSERT INTO tasks (title,details,assignee_id,created_by,priority,due_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *', [title, String(b.details || '').trim().slice(0, 2000) || null, uid, req.user.id, pri, due])).rows[0];
  if (uid !== req.user.id) await db.notify([uid], 'task', `New task: ${title}`, `${req.user.name} gave you a task${due ? ' due ' + due.toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : ''}.`, u.role === 'admin' ? 'admin/index.html#mytasks' : 'teacher.html');
  await db.audit(req.user.id, 'task.create', 'user', uid, { task: t.id, title });
  res.status(201).json({ task: t });
}));
r.patch('/tasks/:id', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0), b = req.body || {}, t = (await q('SELECT * FROM tasks WHERE id=$1', [id])).rows[0];
  if (!t) return bad(res, 'Task not found.', 404);
  const title = b.title === undefined ? t.title : String(b.title).trim().slice(0, 160), pri = b.priority === undefined ? t.priority : b.priority, status = b.status === undefined ? t.status : b.status;
  const due = b.due_at === undefined ? t.due_at : (b.due_at ? new Date(b.due_at) : null);
  if (!title || !TASK_PRI.includes(pri) || !TASK_ST.includes(status) || (due && isNaN(new Date(due)))) return bad(res, 'Check the task details.');
  let assignee = t.assignee_id;
  if (b.assignee_id !== undefined && intOr(b.assignee_id, 0) !== t.assignee_id) {
    const u = (await q("SELECT id,role,status FROM users WHERE id=$1", [intOr(b.assignee_id, 0)])).rows[0];
    if (!u || !['teacher', 'admin'].includes(u.role) || u.status !== 'active') return bad(res, 'Choose an active teacher or administrator.');
    assignee = u.id; await db.notify([u.id], 'task', `New task: ${title}`, `${req.user.name} gave you a task.`, u.role === 'admin' ? 'admin/index.html#mytasks' : 'teacher.html');
  }
  const x = (await q(`UPDATE tasks SET title=$1, details=$2, priority=$3, status=$4, due_at=$5, assignee_id=$6, done_at=CASE WHEN $4='done' THEN coalesce(done_at, now()) ELSE NULL END WHERE id=$7 RETURNING *`,
    [title, b.details === undefined ? t.details : String(b.details || '').slice(0, 2000) || null, pri, status, due, assignee, id])).rows[0];
  res.json({ task: x });
}));
r.delete('/tasks/:id', wrap(async (req, res) => { await q('DELETE FROM tasks WHERE id=$1', [intOr(req.params.id, 0)]); res.json({ ok: true }); }));


// ---------- quality audits ----------
r.get('/quality/criteria', wrap(async (req, res) => res.json({ criteria: (await q('SELECT * FROM quality_criteria ORDER BY active DESC, sort, id')).rows })));
r.post('/quality/criteria', wrap(async (req, res) => {
  const label = String((req.body || {}).label || '').trim().slice(0, 140);
  if (!label) return bad(res, 'Write the question.');
  const n = (await q('SELECT coalesce(max(sort),0)+1 AS n FROM quality_criteria')).rows[0].n;
  res.status(201).json({ criterion: (await q('INSERT INTO quality_criteria (label, sort) VALUES ($1,$2) RETURNING *', [label, n])).rows[0] });
}));
r.patch('/quality/criteria/:id', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0), b = req.body || {}, c = (await q('SELECT * FROM quality_criteria WHERE id=$1', [id])).rows[0];
  if (!c) return bad(res, 'Not found.', 404);
  const label = b.label === undefined ? c.label : String(b.label).trim().slice(0, 140), active = b.active === undefined ? c.active : !!b.active;
  if (!label) return bad(res, 'Write the question.');
  if (!active && c.active && (await q('SELECT count(*)::int AS n FROM quality_criteria WHERE active AND id<>$1', [id])).rows[0].n < 1) return bad(res, 'Keep at least one question active.');
  res.json({ criterion: (await q('UPDATE quality_criteria SET label=$1, active=$2 WHERE id=$3 RETURNING *', [label, active, id])).rows[0] });
}));
r.get('/quality/summary', wrap(async (req, res) => {
  const rows = (await q(`SELECT u.id, u.name, count(a.id)::int AS audits, round(avg(a.score_pct))::int AS avg_pct, max(a.created_at) AS last_at,
      (SELECT score_pct FROM quality_audits x WHERE x.teacher_id=u.id ORDER BY created_at DESC LIMIT 1) AS last_pct,
      (SELECT round(avg(score_pct))::int FROM (SELECT score_pct FROM quality_audits x WHERE x.teacher_id=u.id ORDER BY created_at DESC OFFSET 1 LIMIT 3) y) AS before_pct
      FROM users u LEFT JOIN quality_audits a ON a.teacher_id=u.id WHERE u.role='teacher' AND u.status='active' GROUP BY u.id ORDER BY (count(a.id)=0) DESC, avg(a.score_pct) NULLS FIRST, u.name`)).rows;
  res.json({ teachers: rows });
}));
r.get('/quality/audits', wrap(async (req, res) => {
  const params = [], w = [];
  if (intOr(req.query.teacher, 0)) { params.push(intOr(req.query.teacher, 0)); w.push(`a.teacher_id=$${params.length}`); }
  res.json({ audits: (await q(`SELECT a.*, t.name AS teacher, b.name AS auditor, cs.topic, k.title AS class_title
      FROM quality_audits a JOIN users t ON t.id=a.teacher_id LEFT JOIN users b ON b.id=a.audited_by LEFT JOIN class_sessions cs ON cs.id=a.session_id LEFT JOIN classes k ON k.id=cs.class_id
      ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY a.created_at DESC LIMIT 100`, params)).rows });
}));
r.get('/quality/sessions/:teacherId', wrap(async (req, res) => res.json({ sessions: (await q(`SELECT cs.id, cs.topic, cs.starts_at, k.title AS class_title FROM class_sessions cs JOIN classes k ON k.id=cs.class_id
    WHERE k.teacher_id=$1 AND cs.starts_at < now() AND cs.status<>'cancelled' ORDER BY cs.starts_at DESC LIMIT 15`, [intOr(req.params.teacherId, 0)])).rows })));
r.post('/quality/audits', wrap(async (req, res) => {
  const b = req.body || {}, tid = intOr(b.teacher_id, 0);
  const t = (await q("SELECT id,name FROM users WHERE id=$1 AND role='teacher'", [tid])).rows[0];
  if (!t) return bad(res, 'Choose a teacher.');
  const crit = (await q('SELECT id,label FROM quality_criteria WHERE active ORDER BY sort,id')).rows;
  const given = b.scores || {}, scores = []; let sum = 0, n = 0;
  for (const c of crit) {
    const v = given[c.id]; if (v === null || v === undefined || v === '' || v === 'na') { scores.push({ id: c.id, label: c.label, score: null }); continue; }
    const x = intOr(v, 0); if (x < 1 || x > 5) return bad(res, 'Scores go from 1 to 5.');
    scores.push({ id: c.id, label: c.label, score: x }); sum += x; n++;
  }
  if (!n) return bad(res, 'Score at least one question.');
  const pct = Math.round(sum / (5 * n) * 100);
  let sid = null;
  if (b.session_id) { sid = intOr(b.session_id, 0); if (!(await q('SELECT 1 FROM class_sessions cs JOIN classes k ON k.id=cs.class_id WHERE cs.id=$1 AND k.teacher_id=$2', [sid, tid])).rowCount) return bad(res, 'That class does not belong to this teacher.'); }
  const comments = String(b.comments || '').trim().slice(0, 2000) || null;
  let taskId = null;
  const fu = b.follow_up;
  if (fu && String(fu.title || '').trim()) {
    const due = fu.due_at ? new Date(fu.due_at) : null; if (due && isNaN(due)) return bad(res, 'Check the follow-up due date.');
    taskId = (await q('INSERT INTO tasks (title,details,assignee_id,created_by,priority,due_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [String(fu.title).trim().slice(0, 160), comments, tid, req.user.id, pct < 60 ? 'high' : 'normal', due])).rows[0].id;
  }
  const a = (await q('INSERT INTO quality_audits (teacher_id,session_id,audited_by,scores,score_pct,comments,task_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *', [tid, sid, req.user.id, JSON.stringify(scores), pct, comments, taskId])).rows[0];
  await db.notify([tid], 'quality', `Quality review: ${pct}%`, `${req.user.name} reviewed your teaching and scored ${pct}%.${comments ? '\n\n' + comments : ''}${taskId ? '\n\nA follow-up task was added for you.' : ''}`, 'teacher.html');
  await db.audit(req.user.id, 'quality.audit', 'user', tid, { audit: a.id, pct });
  res.status(201).json({ audit: a });
}));
r.delete('/quality/audits/:id', wrap(async (req, res) => { await q('DELETE FROM quality_audits WHERE id=$1', [intOr(req.params.id, 0)]); res.json({ ok: true }); }));


// ---------- class recordings ----------
r.get('/recordings', wrap(async (req, res) => {
  const missing = req.query.missing === '1';
  res.json({ sessions: (await q(`SELECT cs.id, cs.topic, cs.starts_at, cs.recording_url, cs.recording_added_at, k.title AS class_title, t.name AS teacher
      FROM class_sessions cs JOIN classes k ON k.id=cs.class_id LEFT JOIN users t ON t.id=k.teacher_id
      WHERE cs.status<>'cancelled' AND cs.starts_at + (cs.duration_min || ' minutes')::interval < now() ${missing ? 'AND cs.recording_url IS NULL' : ''}
      ORDER BY cs.starts_at DESC LIMIT 200`)).rows });
}));
r.put('/sessions/:id/recording', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0), url = String((req.body || {}).recording_url || '').trim();
  if (url && !/^https:\/\/[^\s]{4,500}$/.test(url)) return bad(res, 'Paste a full link that starts with https://');
  const s = (await q('SELECT cs.id, cs.class_id, cs.topic, cs.recording_url, k.title AS class_title FROM class_sessions cs JOIN classes k ON k.id=cs.class_id WHERE cs.id=$1', [id])).rows[0];
  if (!s) return bad(res, 'Session not found.', 404);
  await q('UPDATE class_sessions SET recording_url=$1, recording_added_at=CASE WHEN $1::text IS NULL THEN NULL ELSE now() END WHERE id=$2', [url || null, id]);
  if (url && !s.recording_url) {
    const stu = (await q('SELECT user_id FROM class_students WHERE class_id=$1', [s.class_id])).rows.map(x => x.user_id);
    for (const u of stu) await db.notify(await db.familyOf(u), 'class', 'Class recording available', `${s.class_title}: ${s.topic}`, 'student.html');
  }
  await db.audit(req.user.id, 'recording.set', 'session', id, { has: !!url });
  res.json({ ok: true });
}));


// ---------- website editor: banner, contact, public team ----------
const putSetting = (k, v) => q('INSERT INTO settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [k, String(v)]);
r.get('/site', wrap(async (req, res) => res.json({
  banner: { on: (await db.setting('site_banner_on', '0')) === '1', text: await db.setting('site_banner_text', ''), link: await db.setting('site_banner_link', '') },
  contact: { email: await db.setting('academy_email', ''), whatsapp: await db.setting('academy_whatsapp', '') },
  team: (await q('SELECT * FROM site_team ORDER BY sort, id')).rows })));
r.put('/site', wrap(async (req, res) => {
  const b = req.body || {};
  if (b.banner) {
    const text = String(b.banner.text || '').trim(), link = String(b.banner.link || '').trim();
    if (text.length > 200) return bad(res, 'The banner text can be 200 characters at most.');
    if (link && !/^https?:\/\/[^\s]{4,300}$/.test(link) && !/^[\w./-]+\.html$/.test(link)) return bad(res, 'The banner link must start with https:// (or be a page of the site such as contact.html).');
    if (b.banner.on && !text) return bad(res, 'Write the banner text first.');
    await putSetting('site_banner_text', text); await putSetting('site_banner_link', link); await putSetting('site_banner_on', b.banner.on ? '1' : '0');
  }
  if (b.contact) {
    const em = String(b.contact.email || '').trim(), wa = String(b.contact.whatsapp || '').replace(/[\s()+-]/g, '');
    if (em && !emailOk(em)) return bad(res, 'Enter a valid email address.');
    if (wa && !/^\d{8,15}$/.test(wa)) return bad(res, 'Enter the WhatsApp number with country code, digits only, for example 233241234567.');
    await putSetting('academy_email', em); await putSetting('academy_whatsapp', wa);
  }
  await db.audit(req.user.id, 'site.update', 'site', 0, {});
  res.json({ ok: true });
}));
const teamBody = (b, cur = {}) => {
  const name = b.name === undefined ? cur.name : String(b.name).trim().slice(0, 100), title = b.title === undefined ? cur.title : String(b.title || '').trim().slice(0, 100), bio = b.bio === undefined ? cur.bio : String(b.bio || '').trim().slice(0, 600);
  const school = b.school_id === undefined ? cur.school_id : (b.school_id || null), visible = b.visible === undefined ? (cur.visible === undefined ? true : cur.visible) : !!b.visible;
  if (!name) return { err: 'Enter the name.' };
  if (school && !['english', 'french', 'arabic', 'it'].includes(school)) return { err: 'Unknown school.' };
  return { name, title: title || null, bio: bio || null, school, visible };
};
r.post('/site/team', wrap(async (req, res) => {
  const t = teamBody(req.body || {}); if (t.err) return bad(res, t.err);
  const n = (await q('SELECT coalesce(max(sort),0)+1 AS n FROM site_team')).rows[0].n;
  res.status(201).json({ member: (await q('INSERT INTO site_team (name,title,bio,school_id,visible,sort) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *', [t.name, t.title, t.bio, t.school, t.visible, n])).rows[0] });
}));
r.patch('/site/team/:id', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0), cur = (await q('SELECT * FROM site_team WHERE id=$1', [id])).rows[0]; if (!cur) return bad(res, 'Not found.', 404);
  const t = teamBody(req.body || {}, cur); if (t.err) return bad(res, t.err);
  let sort = cur.sort;
  if (req.body.move === 'up' || req.body.move === 'down') {
    const nb = (await q(req.body.move === 'up' ? 'SELECT * FROM site_team WHERE (sort,id) < ($1,$2) ORDER BY sort DESC, id DESC LIMIT 1' : 'SELECT * FROM site_team WHERE (sort,id) > ($1,$2) ORDER BY sort, id LIMIT 1', [cur.sort, cur.id])).rows[0];
    if (nb) { await q('UPDATE site_team SET sort=$1 WHERE id=$2', [cur.sort, nb.id]); sort = nb.sort; if (sort === cur.sort) { sort = cur.sort + (req.body.move === 'up' ? -1 : 1); await q('UPDATE site_team SET sort=$1 WHERE id=$2', [cur.sort, nb.id]); } }
  }
  res.json({ member: (await q('UPDATE site_team SET name=$1,title=$2,bio=$3,school_id=$4,visible=$5,sort=$6 WHERE id=$7 RETURNING *', [t.name, t.title, t.bio, t.school, t.visible, sort, id])).rows[0] });
}));
r.delete('/site/team/:id', wrap(async (req, res) => { await q('DELETE FROM site_team WHERE id=$1', [intOr(req.params.id, 0)]); res.json({ ok: true }); }));

// ---------- attention centre: what needs doing right now ----------
r.get('/attention', wrap(async (req, res) => {
  const lvl = req.user.admin_level || 'full';
  const can = (area) => perms.allows(lvl, area, false);
  const out = { level: lvl, counts: {}, items: {} };
  try { await require('../noshow').check(); } catch (e) { console.error('noshow check failed:', e.message); }
  const one = async (sql, p) => (await q(sql, p)).rows;
  if (can('support')) {
    out.items.registrations = await one("SELECT id,name,email,created_at FROM users WHERE status='pending' ORDER BY created_at LIMIT 5");
    out.counts.registrations = (await one("SELECT count(*)::int AS n FROM users WHERE status='pending'"))[0].n;
    out.items.contacts = await one("SELECT id,title,body,created_at FROM notifications WHERE user_id=$1 AND kind='contact' AND read_at IS NULL ORDER BY created_at DESC LIMIT 5", [req.user.id]);
    out.counts.contacts = (await one("SELECT count(*)::int AS n FROM notifications WHERE user_id=$1 AND kind='contact' AND read_at IS NULL", [req.user.id]))[0].n;
  }
  if (can('support')) {
    out.items.tasks = await one("SELECT t.id,t.title,t.due_at,a.name AS assignee FROM tasks t JOIN users a ON a.id=t.assignee_id WHERE t.status<>'done' AND t.due_at < now() ORDER BY t.due_at LIMIT 5");
    out.counts.tasksOverdue = (await one("SELECT count(*)::int AS n FROM tasks WHERE status<>'done' AND due_at < now()"))[0].n;
  }
  if (can('finance')) {
    out.items.unpaid = await one(`SELECT i.id, i.period, i.amount_cents, i.due_on, i.created_at, u.name AS student, u.phone, s.name AS school,
        (i.due_on IS NOT NULL AND i.due_on < current_date) AS overdue
        FROM invoices i JOIN users u ON u.id=i.user_id JOIN schools s ON s.id=i.school_id
        WHERE i.status='unpaid' ORDER BY i.created_at LIMIT 6`);
    const t = (await one("SELECT count(*)::int AS n, coalesce(sum(amount_cents),0)::int AS cents, count(*) FILTER (WHERE due_on < current_date)::int AS overdue FROM invoices WHERE status='unpaid'"))[0];
    out.counts.unpaid = t.n; out.counts.unpaidCents = t.cents; out.counts.overdue = t.overdue;
    out.items.hours = await one(`SELECT t.id, t.name, sum(cs.duration_min)::int AS minutes, count(*)::int AS sessions
        FROM class_sessions cs JOIN classes k ON k.id=cs.class_id JOIN users t ON t.id=k.teacher_id
        WHERE cs.status='completed' AND cs.confirmed_at IS NULL GROUP BY t.id ORDER BY minutes DESC LIMIT 6`);
    out.counts.timesheets = (await one("SELECT count(*)::int AS n FROM shifts WHERE clock_in IS NOT NULL AND clock_out IS NOT NULL AND approved_at IS NULL"))[0].n;
    out.counts.hoursToConfirm = (await one("SELECT count(*)::int AS n FROM class_sessions WHERE status='completed' AND confirmed_at IS NULL"))[0].n;
  }
  if (can('teaching')) {
    out.counts.noRecording = (await one("SELECT count(*)::int AS n FROM class_sessions cs WHERE cs.status<>'cancelled' AND cs.recording_url IS NULL AND cs.starts_at + (cs.duration_min || ' minutes')::interval < now() AND cs.starts_at > now() - interval '14 days' AND EXISTS (SELECT 1 FROM attendance a WHERE a.session_id=cs.id)"))[0].n;
    out.counts.unaudited = (await one("SELECT count(*)::int AS n FROM users u WHERE u.role='teacher' AND u.status='active' AND NOT EXISTS (SELECT 1 FROM quality_audits a WHERE a.teacher_id=u.id AND a.created_at > now() - interval '60 days')"))[0].n;
    out.items.noShows = await require('../noshow').current();
    out.counts.noShows = out.items.noShows.classes.length + out.items.noShows.shifts.length;
    out.items.unmarked = await one(`SELECT cs.id, cs.topic, cs.starts_at, k.title AS class_title, t.name AS teacher
        FROM class_sessions cs JOIN classes k ON k.id=cs.class_id LEFT JOIN users t ON t.id=k.teacher_id
        WHERE cs.status='scheduled' AND cs.starts_at + (cs.duration_min || ' minutes')::interval < now()
          AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.session_id=cs.id) ORDER BY cs.starts_at DESC LIMIT 6`);
    out.counts.unmarked = (await one(`SELECT count(*)::int AS n FROM class_sessions cs WHERE cs.status='scheduled'
        AND cs.starts_at + (cs.duration_min || ' minutes')::interval < now() AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.session_id=cs.id)`))[0].n;
    out.items.soon = await one(`SELECT cs.id, cs.topic, cs.starts_at, k.title AS class_title, t.name AS teacher, (cs.join_url IS NULL) AS no_link
        FROM class_sessions cs JOIN classes k ON k.id=cs.class_id LEFT JOIN users t ON t.id=k.teacher_id
        WHERE cs.status='scheduled' AND cs.starts_at BETWEEN now() AND now() + interval '24 hours' ORDER BY cs.starts_at LIMIT 6`);
    out.counts.soon = out.items.soon.length;
  }
  if (can('people')) {
    out.items.applications = await one("SELECT id,name,email,schools,created_at FROM teacher_applications WHERE status='new' ORDER BY created_at LIMIT 5");
    out.counts.applications = (await one("SELECT count(*)::int AS n FROM teacher_applications WHERE status='new'"))[0].n;
    out.items.atRisk = await one(`SELECT u.id, u.name, u.phone,
          (SELECT string_agg(DISTINCT e.school_id, ',') FROM enrollments e WHERE e.user_id=u.id AND e.status='active') AS schools,
          GREATEST((SELECT max(updated_at) FROM lesson_progress WHERE user_id=u.id), (SELECT max(marked_at) FROM attendance WHERE user_id=u.id)) AS last_activity
        FROM users u
        WHERE u.role='student' AND u.status='active'
          AND EXISTS (SELECT 1 FROM enrollments e WHERE e.user_id=u.id AND e.status='active' AND e.created_at < now() - interval '7 days')
          AND coalesce(GREATEST((SELECT max(updated_at) FROM lesson_progress WHERE user_id=u.id), (SELECT max(marked_at) FROM attendance WHERE user_id=u.id)), 'epoch') < now() - interval '14 days'
        ORDER BY last_activity NULLS FIRST LIMIT 6`);
    out.counts.atRisk = (await one(`SELECT count(*)::int AS n FROM users u WHERE u.role='student' AND u.status='active'
          AND EXISTS (SELECT 1 FROM enrollments e WHERE e.user_id=u.id AND e.status='active' AND e.created_at < now() - interval '7 days')
          AND coalesce(GREATEST((SELECT max(updated_at) FROM lesson_progress WHERE user_id=u.id), (SELECT max(marked_at) FROM attendance WHERE user_id=u.id)), 'epoch') < now() - interval '14 days'`))[0].n;
  }
  res.json(out);
}));

// ---------- waiting lists ----------
r.get('/classes/:id/waitlist', wrap(async (req, res) => res.json({ waitlist: (await q(
  `SELECT u.id, u.name, u.email, w.created_at FROM waitlist w JOIN users u ON u.id=w.user_id WHERE w.class_id=$1 ORDER BY w.created_at`, [intOr(req.params.id, 0)])).rows })));
r.post('/classes/:id/waitlist', wrap(async (req, res) => {
  const cid = intOr(req.params.id, 0), uid = intOr(req.body.user_id, 0);
  const u = (await q('SELECT role,status FROM users WHERE id=$1', [uid])).rows[0];
  if (!u || u.role !== 'student') return bad(res, 'Choose a student.');
  if (!(await q('SELECT 1 FROM classes WHERE id=$1', [cid])).rowCount) return bad(res, 'Class not found.', 404);
  await q('INSERT INTO waitlist (class_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [cid, uid]);
  res.status(201).json({ ok: true });
}));
r.delete('/classes/:id/waitlist/:uid', wrap(async (req, res) => {
  await q('DELETE FROM waitlist WHERE class_id=$1 AND user_id=$2', [intOr(req.params.id, 0), intOr(req.params.uid, 0)]); res.json({ ok: true });
}));
r.post('/classes/:id/waitlist/:uid/promote', wrap(async (req, res) => {
  const cid = intOr(req.params.id, 0), uid = intOr(req.params.uid, 0);
  try {
    await tx(async (c) => {
      const k = (await c.query(`SELECT k.capacity, k.status, co.school_id FROM classes k JOIN courses co ON co.id=k.course_id WHERE k.id=$1 FOR UPDATE OF k`, [cid])).rows[0];
      if (!k) throw new Error('Class not found.');
      if (!(await c.query('SELECT 1 FROM waitlist WHERE class_id=$1 AND user_id=$2', [cid, uid])).rowCount) throw new Error('This student is not on the waiting list.');
      const n = (await c.query('SELECT count(*)::int AS n FROM class_students WHERE class_id=$1', [cid])).rows[0].n;
      if (n >= k.capacity) throw new Error('The class is still full. Raise its capacity or remove a student first.');
      if (!(await c.query("SELECT 1 FROM enrollments WHERE user_id=$1 AND school_id=$2 AND status='active'", [uid, k.school_id])).rowCount) throw new Error('This student is not enrolled in the school of this course. Enrol them first.');
      await c.query('INSERT INTO class_students (class_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [cid, uid]);
      await c.query('DELETE FROM waitlist WHERE class_id=$1 AND user_id=$2', [cid, uid]);
    });
  } catch (e) { return bad(res, e.message); }
  await db.notify(await db.familyOf(uid), 'class', 'A place opened in the class', 'Your child has been moved from the waiting list into the class.', 'student.html');
  res.json({ ok: true });
}));

// ---------- meeting links on live classes ----------
r.put('/sessions/:id/link', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0), url = String(req.body.join_url || '').trim();
  if (url && !/^https:\/\/[^\s]{4,500}$/.test(url)) return bad(res, 'Paste a full meeting link that starts with https://');
  const s = (await q('UPDATE class_sessions SET join_url=$1, start_url=NULL, zoom_meeting_id=NULL WHERE id=$2 RETURNING id, class_id, topic', [url || null, id])).rows[0];
  if (!s) return bad(res, 'Session not found.', 404);
  res.json({ ok: true });
}));
r.post('/sessions/:id/zoom', wrap(async (req, res) => {
  const zoom = require('./zoom');
  const s = (await q(`SELECT cs.*, k.title AS class_title FROM class_sessions cs JOIN classes k ON k.id=cs.class_id WHERE cs.id=$1`, [intOr(req.params.id, 0)])).rows[0];
  if (!s) return bad(res, 'Session not found.', 404);
  try {
    const m = await zoom.createMeeting({ topic: `${s.class_title}: ${s.topic}`, startsAt: s.starts_at, durationMin: s.duration_min });
    await q('UPDATE class_sessions SET join_url=$1, start_url=$2, zoom_meeting_id=$3, zoom_passcode=$4 WHERE id=$5', [m.joinUrl, m.startUrl, m.id, m.passcode, s.id]);
    res.json({ ok: true, join_url: m.joinUrl });
  } catch (e) { return bad(res, e.message, e.code === 'NOT_CONFIGURED' ? 409 : 502); }
}));
r.get('/zoom-status', wrap(async (req, res) => res.json({ connected: require('./zoom').configured() })));

// ---------- certificates ----------
r.get('/certificates', wrap(async (req, res) => res.json({ certificates: (await q(
  `SELECT ce.code, ce.issued_at, u.name AS student, co.title AS course FROM certificates ce JOIN users u ON u.id=ce.user_id JOIN courses co ON co.id=ce.course_id ORDER BY ce.issued_at DESC LIMIT 200`)).rows })));
r.post('/certificates', wrap(async (req, res) => {
  const records = require('./records');
  const uid = intOr(req.body.user_id, 0), cid = intOr(req.body.course_id, 0);
  const u = (await q('SELECT role FROM users WHERE id=$1', [uid])).rows[0];
  if (!u || u.role !== 'student') return bad(res, 'Choose a student.');
  if (!(await q('SELECT 1 FROM courses WHERE id=$1', [cid])).rowCount) return bad(res, 'Choose a course.');
  const c = await records.issueCertificate(uid, cid, req.user.id);
  await db.notify(await db.familyOf(uid), 'certificate', 'Certificate issued', 'A certificate is ready to view and print.', 'student.html');
  await db.audit(req.user.id, 'certificate.issue', 'user', uid, { course_id: cid, code: c.code });
  res.status(201).json({ certificate: c });
}));

// ---------- fees and invoices ----------
const INVSQL = `SELECT i.*, u.name AS student, u.email, s.name AS school,
   (SELECT p.phone FROM parent_links pl JOIN users p ON p.id=pl.parent_id WHERE pl.student_id=i.user_id AND p.phone IS NOT NULL ORDER BY p.id LIMIT 1) AS parent_phone,
   (SELECT p.name FROM parent_links pl JOIN users p ON p.id=pl.parent_id WHERE pl.student_id=i.user_id ORDER BY p.id LIMIT 1) AS parent_name,
   u.phone AS student_phone, (i.status='unpaid' AND i.due_on < CURRENT_DATE) AS overdue
   FROM invoices i JOIN users u ON u.id=i.user_id JOIN schools s ON s.id=i.school_id`;
function invFilter(req) {
  const w = [], v = [];
  if (['unpaid', 'paid', 'void'].includes(req.query.status)) { v.push(req.query.status); w.push(`i.status=$${v.length}`); }
  if (req.query.overdue === '1') w.push("i.status='unpaid' AND i.due_on < CURRENT_DATE");
  if (/^\d{4}-\d{2}$/.test(req.query.period || '')) { v.push(req.query.period); w.push(`i.period=$${v.length}`); }
  if (req.query.school) { v.push(req.query.school); w.push(`i.school_id=$${v.length}`); }
  if (req.query.q) { v.push(like(req.query.q)); w.push(`(u.name ILIKE $${v.length} OR u.email ILIKE $${v.length})`); }
  return { where: w.length ? 'WHERE ' + w.join(' AND ') : '', v };
}
r.get('/invoices', wrap(async (req, res) => {
  const { limit, offset, page: p } = page(req); const f = invFilter(req);
  const total = (await q(`SELECT count(*)::int AS n FROM invoices i JOIN users u ON u.id=i.user_id ${f.where}`, f.v)).rows[0].n;
  const rows = (await q(`${INVSQL} ${f.where} ORDER BY i.period DESC, i.id DESC LIMIT ${limit} OFFSET ${offset}`, f.v)).rows;
  const sum = (await q(`SELECT coalesce(sum(i.amount_cents) FILTER (WHERE i.status='unpaid'),0)::int AS unpaid, coalesce(sum(i.amount_cents) FILTER (WHERE i.status='unpaid' AND i.due_on < CURRENT_DATE),0)::int AS overdue,
      coalesce(sum(i.amount_cents) FILTER (WHERE i.status='paid'),0)::int AS paid FROM invoices i JOIN users u ON u.id=i.user_id ${f.where}`, f.v)).rows[0];
  res.json({ invoices: rows, total, page: p, limit, sums: sum });
}));
r.get('/invoices.csv', wrap(async (req, res) => {
  const f = invFilter(req);
  const rows = (await q(`${INVSQL} ${f.where} ORDER BY i.period DESC, i.id DESC`, f.v)).rows.map(x => ({ ...x, amount: (x.amount_cents / 100).toFixed(2), due_on: x.due_on ? new Date(x.due_on).toISOString().slice(0, 10) : '' }));
  res.type('text/csv').attachment('invoices.csv').send(csv(rows, ['id', 'period', 'student', 'email', 'school', 'amount', 'discount_percent', 'status', 'due_on', 'paid_at']));
}));
r.post('/invoices/generate', wrap(async (req, res) => {
  const period = String(req.body.period || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) return bad(res, 'Choose a month like 2026-12.');
  const disc = Number(await db.setting('sibling_discount_percent', '0')) || 0, days = Number(await db.setting('invoice_due_days', '7')) || 0;
  const due = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
  const en = (await q(`SELECT e.user_id, e.school_id, s.monthly_price_cents,
      EXISTS (SELECT 1 FROM parent_links pl WHERE pl.student_id=e.user_id AND (SELECT count(DISTINCT pl2.student_id) FROM parent_links pl2 JOIN enrollments e2 ON e2.user_id=pl2.student_id AND e2.status='active' WHERE pl2.parent_id=pl.parent_id) >= 2) AS sibling
      FROM enrollments e JOIN users u ON u.id=e.user_id JOIN schools s ON s.id=e.school_id WHERE e.status='active' AND u.status='active' AND u.role='student'`)).rows;
  let made = 0;
  for (const e of en) {
    const d = e.sibling ? disc : 0, amt = Math.round(e.monthly_price_cents * (100 - d) / 100);
    const r1 = await q(`INSERT INTO invoices (user_id,school_id,period,amount_cents,discount_percent,due_on) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (user_id,school_id,period) DO NOTHING RETURNING id`, [e.user_id, e.school_id, period, amt, d, due]);
    if (r1.rowCount) { made++; await db.notify(await db.familyOf(e.user_id), 'invoice', `New invoice for ${period}`, `${(amt / 100).toFixed(2)} USD, due ${due}`, 'student.html'); }
  }
  await db.audit(req.user.id, 'invoice.generate', 'invoices', period, { made, considered: en.length });
  res.json({ made, skipped: en.length - made });
}));
r.post('/invoices/:id/pay', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0);
  const out = await db.settleInvoice(id, 'manual', null, String(req.body.note || '').slice(0, 200) || null);
  if (out.missing) return bad(res, 'Invoice not found.', 404);
  if (out.already) return bad(res, 'Only unpaid invoices can be marked paid.');
  const i = out.invoice;
  await db.notify(await db.familyOf(i.user_id), 'payment', out.activated ? 'Payment received. Your school is open!' : 'Payment received', out.activated ? 'Thank you. You can now use your school, classes and certificates.' : `Invoice ${i.period}: thank you.`, 'student.html');
  await db.audit(req.user.id, 'invoice.pay', 'invoice', id);
  res.json({ ok: true });
}));
r.post('/invoices/:id/void', wrap(async (req, res) => {
  const vi = (await q("UPDATE invoices SET status='void' WHERE id=$1 AND status='unpaid' RETURNING user_id, school_id", [intOr(req.params.id, 0)])).rows[0];
  if (!vi) return bad(res, 'Only unpaid invoices can be cancelled.');
  await q("UPDATE enrollments SET status='cancelled' WHERE user_id=$1 AND school_id=$2 AND status='pending'", [vi.user_id, vi.school_id]);
  await db.audit(req.user.id, 'invoice.void', 'invoice', req.params.id); res.json({ ok: true });
}));

// ---------- reports ----------
r.get('/reports', wrap(async (req, res) => {
  const [bySchool, revenue, outstanding, attendance, workload, activity, completion] = await Promise.all([
    q(`SELECT s.id, s.name, count(e.id) FILTER (WHERE e.status='active')::int AS students FROM schools s LEFT JOIN enrollments e ON e.school_id=s.id GROUP BY s.id ORDER BY s.id`),
    q(`SELECT to_char(date_trunc('month', created_at),'YYYY-MM') AS month, sum(amount_cents)::int AS cents FROM payments WHERE status='paid' AND created_at > now() - interval '12 months' GROUP BY 1 ORDER BY 1`),
    q(`SELECT coalesce(sum(amount_cents) FILTER (WHERE status='unpaid'),0)::int AS unpaid, coalesce(sum(amount_cents) FILTER (WHERE status='unpaid' AND due_on < CURRENT_DATE),0)::int AS overdue, count(*) FILTER (WHERE status='unpaid' AND due_on < CURRENT_DATE)::int AS overdue_count FROM invoices`),
    q(`SELECT k.id, k.title, t.name AS teacher, count(a.*)::int AS marks, count(a.*) FILTER (WHERE a.status IN ('present','late'))::int AS attended
       FROM classes k LEFT JOIN users t ON t.id=k.teacher_id LEFT JOIN class_sessions cs ON cs.class_id=k.id LEFT JOIN attendance a ON a.session_id=cs.id WHERE k.status<>'archived' GROUP BY k.id, t.name ORDER BY k.title`),
    q(`SELECT t.id, t.name, count(DISTINCT k.id)::int AS classes, count(DISTINCT st.user_id)::int AS students,
        count(DISTINCT cs.id) FILTER (WHERE cs.starts_at > now() - interval '30 days' AND cs.starts_at < now())::int AS sessions_30d
       FROM users t LEFT JOIN classes k ON k.teacher_id=t.id AND k.status<>'archived' LEFT JOIN class_students st ON st.class_id=k.id LEFT JOIN class_sessions cs ON cs.class_id=k.id
       WHERE t.role='teacher' AND t.status='active' GROUP BY t.id ORDER BY t.name`),
    q(`SELECT to_char(date_trunc('week', updated_at),'YYYY-MM-DD') AS week, count(*)::int AS lessons FROM lesson_progress WHERE completed AND updated_at > now() - interval '8 weeks' GROUP BY 1 ORDER BY 1`),
    q(`SELECT (SELECT count(*)::int FROM certificates) AS certificates, (SELECT count(*)::int FROM users WHERE role='student' AND status='active') AS students,
        (SELECT count(DISTINCT user_id)::int FROM lesson_progress WHERE updated_at > now() - interval '7 days') AS active_week`)]);
  res.json({ bySchool: bySchool.rows, revenue: revenue.rows, outstanding: outstanding.rows[0],
    attendance: attendance.rows.map(x => ({ ...x, rate: x.marks ? Math.round(100 * x.attended / x.marks) : null })), workload: workload.rows, activity: activity.rows, totals: completion.rows[0] });
}));
r.get('/reports/:name.csv', wrap(async (req, res) => {
  const n = req.params.name;
  if (n === 'students') {
    const rows = (await q(`SELECT u.name, u.email, u.created_at::date AS joined,
        coalesce((SELECT string_agg(e.school_id, ' ' ORDER BY e.school_id) FROM enrollments e WHERE e.user_id=u.id AND e.status='active'),'') AS schools,
        (SELECT count(*)::int FROM lesson_progress p WHERE p.user_id=u.id AND p.completed) AS lessons_completed,
        (SELECT round(100.0*count(*) FILTER (WHERE p.correct)/nullif(count(*),0)) FROM lesson_progress p WHERE p.user_id=u.id AND p.completed) AS quiz_accuracy_percent
        FROM users u WHERE u.role='student' ORDER BY u.name`)).rows;
    return res.type('text/csv').attachment('students-progress.csv').send(csv(rows, ['name', 'email', 'joined', 'schools', 'lessons_completed', 'quiz_accuracy_percent']));
  }
  if (n === 'revenue') {
    const rows = (await q(`SELECT p.created_at::date AS date, u.name AS student, p.school_id AS school, round(p.amount_cents/100.0,2) AS amount, p.provider, p.status FROM payments p JOIN users u ON u.id=p.user_id ORDER BY p.created_at DESC`)).rows;
    return res.type('text/csv').attachment('payments.csv').send(csv(rows, ['date', 'student', 'school', 'amount', 'provider', 'status']));
  }
  if (n === 'attendance') {
    const rows = (await q(`SELECT k.title AS class, cs.starts_at::date AS date, cs.topic, u.name AS student, a.status FROM attendance a JOIN class_sessions cs ON cs.id=a.session_id JOIN classes k ON k.id=cs.class_id JOIN users u ON u.id=a.user_id ORDER BY cs.starts_at DESC, u.name`)).rows;
    return res.type('text/csv').attachment('attendance.csv').send(csv(rows, ['class', 'date', 'topic', 'student', 'status']));
  }
  return bad(res, 'Unknown report.', 404);
}));

// ---------- audit log ----------
function auditFilter(req) {
  const w = [], v = [];
  if (req.query.action) { v.push(like(req.query.action)); w.push(`a.action ILIKE $${v.length}`); }
  if (req.query.actor) { v.push(like(req.query.actor)); w.push(`(u.name ILIKE $${v.length} OR u.email ILIKE $${v.length})`); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '')) { v.push(req.query.from); w.push(`a.created_at >= $${v.length}::date`); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '')) { v.push(req.query.to); w.push(`a.created_at < $${v.length}::date + 1`); }
  return { where: w.length ? 'WHERE ' + w.join(' AND ') : '', v };
}
r.get('/audit', wrap(async (req, res) => {
  const { limit, offset, page: p } = page(req); const f = auditFilter(req);
  const total = (await q(`SELECT count(*)::int AS n FROM audit_log a LEFT JOIN users u ON u.id=a.actor_id ${f.where}`, f.v)).rows[0].n;
  const rows = (await q(`SELECT a.*, u.name AS actor FROM audit_log a LEFT JOIN users u ON u.id=a.actor_id ${f.where} ORDER BY a.id DESC LIMIT ${limit} OFFSET ${offset}`, f.v)).rows;
  res.json({ entries: rows, total, page: p, limit });
}));
r.get('/audit.csv', wrap(async (req, res) => {
  const f = auditFilter(req);
  const rows = (await q(`SELECT a.created_at, coalesce(u.name,'System') AS actor, a.action, a.entity, a.entity_id, a.detail FROM audit_log a LEFT JOIN users u ON u.id=a.actor_id ${f.where} ORDER BY a.id DESC LIMIT 20000`, f.v)).rows
    .map(x => ({ ...x, detail: x.detail ? JSON.stringify(x.detail) : '' }));
  res.type('text/csv').attachment('audit-log.csv').send(csv(rows, ['created_at', 'actor', 'action', 'entity', 'entity_id', 'detail']));
}));

// ---------- classes that were held but never marked ----------
r.get('/unmarked-sessions', wrap(async (req, res) => res.json({ sessions: (await q(
  `SELECT cs.id, cs.topic, cs.starts_at, cs.duration_min, k.title AS class_title, t.name AS teacher
   FROM class_sessions cs JOIN classes k ON k.id=cs.class_id LEFT JOIN users t ON t.id=k.teacher_id
   WHERE cs.status='scheduled' AND cs.starts_at + (cs.duration_min || ' minutes')::interval < now()
     AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.session_id=cs.id) ORDER BY cs.starts_at DESC LIMIT 200`)).rows })));

// ---------- teacher pay ----------
const periodOk = (p) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(p || ''));
const PAYSQL = `SELECT t.id, t.name, t.email, t.hourly_rate_cents,
   coalesce(sum(cs.duration_min) FILTER (WHERE cs.status='completed' AND cs.confirmed_at IS NOT NULL),0)::int AS confirmed_min,
   coalesce(sum(cs.duration_min) FILTER (WHERE cs.status='completed' AND cs.confirmed_at IS NULL),0)::int AS waiting_min,
   count(*) FILTER (WHERE cs.status='scheduled' AND cs.starts_at + (cs.duration_min || ' minutes')::interval < now())::int AS unmarked,
   pp.id AS paid_id, pp.paid_at, pp.amount_cents AS paid_amount_cents, pp.minutes AS paid_min, pp.note AS paid_note
   FROM users t
   LEFT JOIN classes k ON k.teacher_id=t.id
   LEFT JOIN class_sessions cs ON cs.class_id=k.id AND to_char(cs.starts_at AT TIME ZONE 'UTC','YYYY-MM')=$1
   LEFT JOIN payroll_payments pp ON pp.teacher_id=t.id AND pp.period=$1
   WHERE t.role='teacher' AND t.status='active'
   GROUP BY t.id, pp.id ORDER BY t.name`;
const payRow = (x) => ({ ...x, amount_cents: x.hourly_rate_cents == null ? null : Math.round(x.confirmed_min * x.hourly_rate_cents / 60) });
r.get('/payroll', wrap(async (req, res) => {
  const period = periodOk(req.query.period) ? req.query.period : new Date().toISOString().slice(0, 7);
  const rows = (await q(PAYSQL, [period])).rows.map(payRow);
  res.json({ period, teachers: rows, total_cents: rows.reduce((s, x) => s + (x.paid_id ? x.paid_amount_cents : (x.amount_cents || 0)), 0) });
}));
r.get('/payroll.csv', wrap(async (req, res) => {
  const period = periodOk(req.query.period) ? req.query.period : new Date().toISOString().slice(0, 7);
  const rows = (await q(PAYSQL, [period])).rows.map(payRow).map(x => ({ period, teacher: x.name, email: x.email,
    hours_confirmed: (x.confirmed_min / 60).toFixed(2), hours_waiting_confirmation: (x.waiting_min / 60).toFixed(2),
    hourly_rate: x.hourly_rate_cents == null ? '' : (x.hourly_rate_cents / 100).toFixed(2),
    amount: x.paid_id ? (x.paid_amount_cents / 100).toFixed(2) : x.amount_cents == null ? '' : (x.amount_cents / 100).toFixed(2),
    status: x.paid_id ? 'paid' : 'unpaid', paid_on: x.paid_at ? new Date(x.paid_at).toISOString().slice(0, 10) : '' }));
  res.type('text/csv').attachment(`teacher-pay-${period}.csv`).send(csv(rows, ['period', 'teacher', 'email', 'hours_confirmed', 'hours_waiting_confirmation', 'hourly_rate', 'amount', 'status', 'paid_on']));
}));
r.get('/payroll/:teacherId/sessions', wrap(async (req, res) => {
  const period = periodOk(req.query.period) ? req.query.period : new Date().toISOString().slice(0, 7);
  const rows = (await q(`SELECT cs.id, cs.topic, cs.starts_at, cs.duration_min, cs.status, cs.confirmed_at, k.title AS class_title,
      (SELECT count(*)::int FROM attendance a WHERE a.session_id=cs.id) AS marked,
      (SELECT count(*)::int FROM attendance a WHERE a.session_id=cs.id AND a.status IN ('present','late')) AS attended
      FROM class_sessions cs JOIN classes k ON k.id=cs.class_id WHERE k.teacher_id=$1 AND to_char(cs.starts_at AT TIME ZONE 'UTC','YYYY-MM')=$2 AND cs.status<>'cancelled' ORDER BY cs.starts_at`,
    [intOr(req.params.teacherId, 0), period])).rows;
  res.json({ period, sessions: rows });
}));
r.put('/teachers/:id/rate', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0), rate = Number(req.body.hourly_rate);
  if (!Number.isFinite(rate) || rate < 0 || rate > 10000) return bad(res, 'Enter the hourly rate as a number, for example 8.50');
  const u = (await q("UPDATE users SET hourly_rate_cents=$1 WHERE id=$2 AND role='teacher' RETURNING id", [Math.round(rate * 100), id])).rows[0];
  if (!u) return bad(res, 'Teacher not found.', 404);
  await db.audit(req.user.id, 'teacher.rate', 'user', id, { hourly_rate: rate });
  res.json({ ok: true });
}));
r.post('/payroll/confirm', wrap(async (req, res) => {
  const { period, teacher_id } = req.body || {};
  if (!periodOk(period)) return bad(res, 'Choose a month.');
  if (teacher_id && (await q('SELECT 1 FROM payroll_payments WHERE teacher_id=$1 AND period=$2', [intOr(teacher_id, 0), period])).rowCount) return bad(res, 'This month is already paid for this teacher.');
  const ids = Array.isArray(req.body.session_ids) ? req.body.session_ids.map(x => intOr(x, 0)) : null;
  const n = (await q(`UPDATE class_sessions cs SET confirmed_at=now(), confirmed_by=$3 FROM classes k
      WHERE k.id=cs.class_id AND cs.status='completed' AND cs.confirmed_at IS NULL AND to_char(cs.starts_at AT TIME ZONE 'UTC','YYYY-MM')=$1
        AND ($2::int IS NULL OR k.teacher_id=$2) AND ($4::int[] IS NULL OR cs.id = ANY($4::int[]))
        AND NOT EXISTS (SELECT 1 FROM payroll_payments pp WHERE pp.teacher_id=k.teacher_id AND pp.period=$1)`,
    [period, teacher_id ? intOr(teacher_id, 0) : null, req.user.id, ids])).rowCount;
  await db.audit(req.user.id, 'payroll.confirm', 'payroll', period, { teacher_id: teacher_id || 'all', sessions: n });
  res.json({ confirmed: n });
}));
r.post('/payroll/pay', wrap(async (req, res) => {
  const { period, teacher_id, note } = req.body || {};
  if (!periodOk(period)) return bad(res, 'Choose a month.');
  const row = (await q(PAYSQL, [period])).rows.map(payRow).find(x => x.id === intOr(teacher_id, 0));
  if (!row) return bad(res, 'Teacher not found.', 404);
  if (row.paid_id) return bad(res, 'This month is already marked as paid for this teacher.');
  if (row.hourly_rate_cents == null) return bad(res, 'Set this teacher\u2019s hourly rate first.');
  if (row.confirmed_min <= 0) return bad(res, 'There are no confirmed hours to pay. Confirm the classes first.');
  try {
    await q('INSERT INTO payroll_payments (teacher_id,period,minutes,rate_cents,amount_cents,note,paid_by) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [row.id, period, row.confirmed_min, row.hourly_rate_cents, row.amount_cents, note ? String(note).slice(0, 200) : null, req.user.id]);
  } catch (e) { if (e.code === '23505') return bad(res, 'This month is already marked as paid for this teacher.'); throw e; }
  await db.audit(req.user.id, 'payroll.pay', 'user', row.id, { period, minutes: row.confirmed_min, amount_cents: row.amount_cents });
  await db.notify([row.id], 'payment', `Pay for ${period} recorded`, `${(row.confirmed_min / 60).toFixed(2)} hours, ${(row.amount_cents / 100).toFixed(2)} USD.`, 'teacher.html');
  res.json({ ok: true, amount_cents: row.amount_cents });
}));

module.exports = r;
