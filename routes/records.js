// Records visible to the student, their parents, their teachers and admins:
// report cards, invoices/receipts, certificates.
const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { wrap, requireAuth } = require('../auth');
const { q } = db;
const r = express.Router();
r.use(requireAuth);
const bad = (res, m, c = 400) => res.status(c).json({ error: m });
const int = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : 0; };

async function mayView(u, studentId) {
  if (u.role === 'admin' || u.id === studentId) return true;
  if (u.role === 'parent') return (await q('SELECT 1 FROM parent_links WHERE parent_id=$1 AND student_id=$2', [u.id, studentId])).rowCount > 0;
  if (u.role === 'teacher') return (await q(`SELECT 1 FROM class_students st JOIN classes k ON k.id=st.class_id WHERE st.user_id=$1 AND k.teacher_id=$2`, [studentId, u.id])).rowCount > 0;
  return false;
}
const pct = (a, b) => (b ? Math.round(1000 * a / b) / 10 : null);
function grade(p) { if (p == null) return '—'; return p >= 90 ? 'A' : p >= 80 ? 'B' : p >= 70 ? 'C' : p >= 60 ? 'D' : p >= 50 ? 'E' : 'F'; }

r.get('/report/:id', wrap(async (req, res) => {
  const sid = int(req.params.id);
  if (!(await mayView(req.user, sid))) return bad(res, 'You cannot view this report.', 403);
  const stu = (await q("SELECT id,name,email FROM users WHERE id=$1 AND role='student'", [sid])).rows[0];
  if (!stu) return bad(res, 'Student not found.', 404);
  const classes = (await q(`SELECT k.id, k.title, c.title AS course_title, c.school_id, c.track, c.slug, c.lessons, t.name AS teacher
      FROM class_students st JOIN classes k ON k.id=st.class_id JOIN courses c ON c.id=k.course_id LEFT JOIN users t ON t.id=k.teacher_id
      WHERE st.user_id=$1 ORDER BY k.title`, [sid])).rows;
  const out = [];
  for (const k of classes) {
    const exams = (await q(`SELECT e.title, e.kind, e.held_on, e.max_points, x.points, x.remarks FROM exams e
        JOIN exam_results x ON x.exam_id=e.id AND x.user_id=$1 WHERE e.class_id=$2 ORDER BY e.held_on NULLS LAST, e.id`, [sid, k.id])).rows;
    const work = (await q(`SELECT a.title, a.max_points, s.points, s.feedback FROM assignments a JOIN submissions s ON s.assignment_id=a.id AND s.user_id=$1
        WHERE a.class_id=$2 AND s.points IS NOT NULL ORDER BY a.created_at`, [sid, k.id])).rows;
    const att = (await q(`SELECT a.status, count(*)::int AS n FROM attendance a JOIN class_sessions cs ON cs.id=a.session_id WHERE cs.class_id=$1 AND a.user_id=$2 GROUP BY a.status`, [k.id, sid])).rows;
    const attendance = { present: 0, late: 0, absent: 0, excused: 0 }; att.forEach(a => { attendance[a.status] = a.n; });
    const marked = attendance.present + attendance.late + attendance.absent + attendance.excused;
    const items = [...exams.map(e => [e.points, e.max_points]), ...work.map(w => [w.points, w.max_points])];
    const avg = items.length ? Math.round(10 * items.reduce((s, [p, m]) => s + 100 * p / m, 0) / items.length) / 10 : null;
    const lp = (await q(`SELECT count(*) FILTER (WHERE completed)::int AS done FROM lesson_progress WHERE user_id=$1 AND school_id=$2 AND track=$3 AND course=$4`, [sid, k.school_id, k.track, k.slug])).rows[0];
    out.push({ class: k.title, course: k.course_title, teacher: k.teacher, school: k.school_id, exams, assignments: work, attendance,
      attendanceRate: pct(attendance.present + attendance.late, marked), lessonsDone: lp.done, lessonsTotal: k.lessons, average: avg, grade: grade(avg) });
  }
  const notes = (await q(`SELECT n.body, n.created_at, u.name AS author FROM progress_notes n LEFT JOIN users u ON u.id=n.author_id WHERE n.student_id=$1 ORDER BY n.created_at DESC LIMIT 5`, [sid])).rows;
  res.json({ student: stu, generatedAt: new Date().toISOString(), classes: out, notes,
    method: 'Average = mean of the percentage scores of all graded tests, exams and assignments. Grade: A 90+, B 80+, C 70+, D 60+, E 50+, F below 50.' });
}));

// ---- invoices ----
const INV = `SELECT i.id, i.user_id, i.school_id, i.period, i.amount_cents, i.discount_percent, i.status, i.due_on, i.paid_at, i.created_at, s.name AS school, u.name AS student
  FROM invoices i JOIN schools s ON s.id=i.school_id JOIN users u ON u.id=i.user_id`;
r.get('/invoices', wrap(async (req, res) => {
  let ids;
  if (req.user.role === 'student') ids = [req.user.id];
  else if (req.user.role === 'parent') ids = (await q('SELECT student_id FROM parent_links WHERE parent_id=$1', [req.user.id])).rows.map(x => x.student_id);
  else return bad(res, 'This is for students and parents.', 403);
  res.json({ invoices: ids.length ? (await q(`${INV} WHERE i.user_id = ANY($1::int[]) AND i.status<>'void' ORDER BY i.period DESC, i.id DESC LIMIT 60`, [ids])).rows : [] });
}));
r.get('/invoices/:id', wrap(async (req, res) => {
  const i = (await q(`${INV} WHERE i.id=$1`, [int(req.params.id)])).rows[0];
  if (!i || !(await mayView(req.user, i.user_id)) || req.user.role === 'teacher') return bad(res, 'Invoice not found.', 404);
  res.json({ invoice: i, academy: { name: 'Alpha Learning Academy', whatsapp: await db.setting('academy_whatsapp', ''), email: await db.setting('academy_email', ''), instructions: await db.setting('payment_instructions', '') } });
}));

// ---- certificates ----
const code = () => { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; const b = crypto.randomBytes(8); let s = ''; for (const x of b) s += A[x % A.length]; return 'ALA-' + s.slice(0, 4) + '-' + s.slice(4); };
async function issueCertificate(userId, courseId, by) {
  for (let i = 0; i < 5; i++) {
    try { return (await q('INSERT INTO certificates (code,user_id,course_id,issued_by) VALUES ($1,$2,$3,$4) RETURNING *', [code(), userId, courseId, by || null])).rows[0]; }
    catch (e) { if (e.code === '23505' && /user_id/.test(e.detail || '')) return (await q('SELECT * FROM certificates WHERE user_id=$1 AND course_id=$2', [userId, courseId])).rows[0]; if (e.code !== '23505') throw e; }
  }
  throw new Error('Could not create a certificate code. Try again.');
}
r.get('/certificates', wrap(async (req, res) => {
  if (req.user.role !== 'student') return bad(res, 'This is for students.', 403);
  res.json(await certificateStatus(req.user.id));
}));
async function certificateStatus(uid) {
  const mine = (await q(`SELECT ce.code, ce.issued_at, co.title AS course, co.id AS course_id, s.name AS school FROM certificates ce JOIN courses co ON co.id=ce.course_id JOIN schools s ON s.id=co.school_id WHERE ce.user_id=$1 ORDER BY ce.issued_at DESC`, [uid])).rows;
  const eligible = (await q(`SELECT co.id AS course_id, co.title AS course, s.name AS school FROM courses co JOIN schools s ON s.id=co.school_id
      JOIN (SELECT school_id, track, course, count(*) AS done FROM lesson_progress WHERE user_id=$1 AND completed GROUP BY 1,2,3) p
        ON p.school_id=co.school_id AND p.track=co.track AND p.course=co.slug
      WHERE co.lessons > 0 AND p.done >= co.lessons AND EXISTS (SELECT 1 FROM enrollments en WHERE en.user_id=$1 AND en.school_id=co.school_id AND en.status='active') AND NOT EXISTS (SELECT 1 FROM certificates ce WHERE ce.user_id=$1 AND ce.course_id=co.id)`, [uid])).rows;
  return { certificates: mine, eligible };
}
r.post('/certificates/claim', wrap(async (req, res) => {
  if (req.user.role !== 'student') return bad(res, 'Only students can claim a certificate.', 403);
  const cid = int(req.body.course_id);
  const ok = (await certificateStatus(req.user.id)).eligible.some(e => e.course_id === cid);
  if (!ok) return bad(res, 'Finish every lesson quiz of this course first, then claim your certificate.');
  const c = await issueCertificate(req.user.id, cid, null);
  await db.audit(req.user.id, 'certificate.claim', 'course', cid, { code: c.code });
  res.status(201).json({ certificate: c });
}));

r.certificateStatus = certificateStatus; r.issueCertificate = issueCertificate; r.mayView = mayView;
module.exports = r;
