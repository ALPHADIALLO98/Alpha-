const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { wrap, requireRole } = require('../auth');
const r = express.Router();
r.use(requireRole('admin'));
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
r.post('/users', wrap(async (req, res) => {
  const { name, email, role = 'student', phone } = req.body;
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
r.patch('/users/:id', wrap(async (req, res) => {
  const id = intOr(req.params.id, 0); const b = req.body; const sets = [], v = [];
  const cur = (await q('SELECT * FROM users WHERE id=$1', [id])).rows[0];
  if (!cur) return bad(res, 'User not found.', 404);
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
  if (b.role !== undefined) { v.push(b.role); sets.push(`role=$${v.length}`); }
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
  const made = [];
  for (let i = 0; i < weeks; i++) {
    const d = new Date(start.getTime() + i * 7 * 86400000);
    made.push((await q('INSERT INTO class_sessions (class_id,topic,starts_at,duration_min) VALUES ($1,$2,$3,$4) RETURNING *', [cid, String(topic).trim(), d.toISOString(), dur])).rows[0]);
  }
  await db.audit(req.user.id, 'session.create', 'class', cid, { count: made.length, first: made[0].starts_at });
  res.status(201).json({ sessions: made });
}));
r.patch('/sessions/:id', wrap(async (req, res) => {
  const b = req.body, sets = [], v = [];
  if (b.topic !== undefined) { v.push(String(b.topic).trim()); sets.push(`topic=$${v.length}`); }
  if (b.starts_at !== undefined) { const d = new Date(b.starts_at); if (isNaN(d)) return bad(res, 'Invalid date.'); v.push(d.toISOString()); sets.push(`starts_at=$${v.length}`); }
  if (b.duration_min !== undefined) { const n = intOr(b.duration_min, 0); if (n < 5 || n > 480) return bad(res, 'Duration must be between 5 and 480 minutes.'); v.push(n); sets.push(`duration_min=$${v.length}`); }
  if (b.status !== undefined) { if (!['scheduled', 'live', 'completed', 'cancelled'].includes(b.status)) return bad(res, 'Invalid status.'); v.push(b.status); sets.push(`status=$${v.length}`); }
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
  res.json({ settings: Object.fromEntries(rows.map(x => [x.key, x.value])) });
}));
r.put('/settings', wrap(async (req, res) => {
  const b = req.body || {};
  if (b.academy_whatsapp !== undefined) {
    const digits = String(b.academy_whatsapp).replace(/[\s()+-]/g, '');
    if (digits && !/^\d{8,15}$/.test(digits)) return bad(res, 'Enter the WhatsApp number with country code, digits only, for example 233241234567.');
    await q(`INSERT INTO settings (key,value) VALUES ('academy_whatsapp',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [digits]);
    await db.audit(req.user.id, 'settings.whatsapp', 'settings', 'academy_whatsapp', { set: !!digits });
  }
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
  await db.audit(req.user.id, 'note.create', 'user', req.params.id);
  res.status(201).json({ note: n });
}));

// ---------- audit log ----------
r.get('/audit', wrap(async (req, res) => {
  const { limit, offset, page: p } = page(req);
  const total = (await q('SELECT count(*)::int AS n FROM audit_log')).rows[0].n;
  const rows = (await q(`SELECT a.*, u.name AS actor FROM audit_log a LEFT JOIN users u ON u.id=a.actor_id ORDER BY a.id DESC LIMIT ${limit} OFFSET ${offset}`)).rows;
  res.json({ entries: rows, total, page: p, limit });
}));

module.exports = r;
