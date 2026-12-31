// Teacher endpoints: my classes, attendance, comments for parents, assignments and grading.
const express = require('express');
const db = require('../db');
const { wrap, requireRole } = require('../auth');
const me = require('./me');
const zoom = require('./zoom');
const { q } = db;
const r = express.Router();
r.use(requireRole('teacher'));
const bad = (res, m, c = 400) => res.status(c).json({ error: m });
const int = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : 0; };

async function myClass(req, res, id) {
  const k = (await q(`SELECT k.*, c.title AS course_title, c.school_id, c.track, c.slug FROM classes k JOIN courses c ON c.id=k.course_id
                      WHERE k.id=$1 AND k.teacher_id=$2`, [id, req.user.id])).rows[0];
  if (!k) { bad(res, 'Class not found.', 404); return null; }
  return k;
}
async function myStudent(req, res, uid) {
  const ok = await q(`SELECT 1 FROM class_students s JOIN classes k ON k.id=s.class_id WHERE s.user_id=$1 AND k.teacher_id=$2 LIMIT 1`, [uid, req.user.id]);
  if (!ok.rowCount) { bad(res, 'Student not found in your classes.', 404); return false; }
  return true;
}

r.get('/classes', wrap(async (req, res) => {
  const rows = (await q(`SELECT k.id, k.title, k.status, k.capacity, c.title AS course_title, c.school_id,
      (SELECT count(*)::int FROM class_students s WHERE s.class_id=k.id) AS students,
      (SELECT min(cs.starts_at) FROM class_sessions cs WHERE cs.class_id=k.id AND cs.starts_at > now() - interval '1 hour' AND cs.status IN ('scheduled','live')) AS next_session
      FROM classes k JOIN courses c ON c.id=k.course_id WHERE k.teacher_id=$1 AND k.status <> 'archived' ORDER BY k.created_at DESC`, [req.user.id])).rows;
  res.json({ classes: rows });
}));

r.get('/classes/:id', wrap(async (req, res) => {
  const id = int(req.params.id); const k = await myClass(req, res, id); if (!k) return;
  const students = (await q(`SELECT u.id, u.name, u.email,
      (SELECT count(*)::int FROM lesson_progress p WHERE p.user_id=u.id AND p.school_id=$2 AND p.completed) AS lessons_done,
      (SELECT count(*)::int FROM lesson_progress p WHERE p.user_id=u.id AND p.school_id=$2 AND p.completed AND p.correct) AS quizzes_right,
      (SELECT count(*)::int FROM attendance a JOIN class_sessions cs ON cs.id=a.session_id WHERE cs.class_id=$1 AND a.user_id=u.id AND a.status IN ('present','late')) AS attended,
      (SELECT count(*)::int FROM attendance a JOIN class_sessions cs ON cs.id=a.session_id WHERE cs.class_id=$1 AND a.user_id=u.id) AS marked,
      (SELECT string_agg(p.name || '|' || coalesce(p.phone,''), ';') FROM parent_links pl JOIN users p ON p.id=pl.parent_id WHERE pl.student_id=u.id) AS parents
      FROM class_students st JOIN users u ON u.id=st.user_id WHERE st.class_id=$1 ORDER BY u.name`, [id, k.school_id])).rows
    .map(s => ({ ...s, parents: (s.parents || '').split(';').filter(Boolean).map(x => { const [name, phone] = x.split('|'); return { name, phone }; }) }));
  const sessions = (await q(`SELECT cs.*, (SELECT count(*)::int FROM attendance a WHERE a.session_id=cs.id) AS marked
      FROM class_sessions cs WHERE cs.class_id=$1 ORDER BY cs.starts_at`, [id])).rows;
  const assignments = (await q(`SELECT a.*, (SELECT count(*)::int FROM submissions s WHERE s.assignment_id=a.id) AS submitted,
      (SELECT count(*)::int FROM submissions s WHERE s.assignment_id=a.id AND s.points IS NOT NULL) AS graded
      FROM assignments a WHERE a.class_id=$1 ORDER BY a.created_at DESC`, [id])).rows;
  const exams = (await q(`SELECT e.*, (SELECT count(*)::int FROM exam_results x WHERE x.exam_id=e.id) AS results FROM exams e WHERE e.class_id=$1 ORDER BY e.held_on DESC NULLS LAST, e.id DESC`, [id])).rows;
  res.json({ class: k, students, sessions, assignments, exams, zoomConnected: zoom.configured() });
}));

// ---- attendance ----
r.get('/sessions/:id/attendance', wrap(async (req, res) => {
  const s = (await q(`SELECT cs.*, k.teacher_id, k.title AS class_title FROM class_sessions cs JOIN classes k ON k.id=cs.class_id WHERE cs.id=$1`, [int(req.params.id)])).rows[0];
  if (!s || s.teacher_id !== req.user.id) return bad(res, 'Session not found.', 404);
  const rows = (await q(`SELECT u.id, u.name, a.status FROM class_students st JOIN users u ON u.id=st.user_id
      LEFT JOIN attendance a ON a.session_id=$1 AND a.user_id=u.id WHERE st.class_id=$2 ORDER BY u.name`, [s.id, s.class_id])).rows;
  res.json({ session: { id: s.id, topic: s.topic, starts_at: s.starts_at, class_title: s.class_title }, students: rows });
}));
r.put('/sessions/:id/attendance', wrap(async (req, res) => {
  const s = (await q(`SELECT cs.id, cs.class_id, k.teacher_id FROM class_sessions cs JOIN classes k ON k.id=cs.class_id WHERE cs.id=$1`, [int(req.params.id)])).rows[0];
  if (!s || s.teacher_id !== req.user.id) return bad(res, 'Session not found.', 404);
  const marks = Array.isArray(req.body.marks) ? req.body.marks : [];
  if (!marks.length || marks.length > 500) return bad(res, 'Send the attendance marks.');
  const ok = new Set((await q('SELECT user_id FROM class_students WHERE class_id=$1', [s.class_id])).rows.map(x => x.user_id));
  for (const m of marks) {
    if (!ok.has(int(m.user_id))) return bad(res, 'One of the students is not in this class.');
    if (!['present', 'absent', 'late', 'excused'].includes(m.status)) return bad(res, 'Invalid attendance status.');
  }
  for (const m of marks) await q(`INSERT INTO attendance (session_id,user_id,status) VALUES ($1,$2,$3)
      ON CONFLICT (session_id,user_id) DO UPDATE SET status=EXCLUDED.status, marked_at=now()`, [s.id, int(m.user_id), m.status]);
  for (const m of marks.filter(m => m.status === 'absent')) {
    const fam = await db.familyOf(int(m.user_id));
    await db.notify(fam, 'attendance', 'Marked absent', 'Absent from today\u2019s live class. Please contact the teacher if this is a mistake.', 'student.html');
  }
  await q("UPDATE class_sessions SET status='completed' WHERE id=$1 AND status IN ('scheduled','live')", [s.id]);
  await db.audit(req.user.id, 'attendance.mark', 'session', s.id, { count: marks.length });
  res.json({ ok: true });
}));

// ---- a student's full picture + comments for parents ----
r.get('/students/:id', wrap(async (req, res) => {
  const uid = int(req.params.id); if (!(await myStudent(req, res, uid))) return;
  const u = (await q('SELECT id,name,email FROM users WHERE id=$1', [uid])).rows[0];
  res.json({ student: u, ...(await me.studentSummary(uid)) });
}));
r.post('/students/:id/notes', wrap(async (req, res) => {
  const uid = int(req.params.id); if (!(await myStudent(req, res, uid))) return;
  const body = String(req.body.body || '').trim();
  if (!body) return bad(res, 'Write a comment first.');
  if (body.length > 1000) return bad(res, 'Keep the comment under 1000 characters.');
  const n = (await q('INSERT INTO progress_notes (student_id,author_id,body) VALUES ($1,$2,$3) RETURNING *', [uid, req.user.id, body])).rows[0];
  await db.notify(await db.familyOf(uid), 'comment', 'New comment from the teacher', body.slice(0, 120), 'student.html');
  await db.audit(req.user.id, 'note.create', 'user', uid);
  res.status(201).json({ note: n });
}));

// ---- assignments ----
r.post('/classes/:id/assignments', wrap(async (req, res) => {
  const id = int(req.params.id); const k = await myClass(req, res, id); if (!k) return;
  const { title, instructions, due_at, max_points } = req.body;
  if (!title || !String(title).trim()) return bad(res, 'Give the assignment a title.');
  const mp = max_points === undefined || max_points === '' ? 100 : int(max_points);
  if (mp < 1 || mp > 1000) return bad(res, 'Points must be between 1 and 1000.');
  let due = null; if (due_at) { due = new Date(due_at); if (isNaN(due)) return bad(res, 'Invalid due date.'); }
  const a = (await q(`INSERT INTO assignments (class_id,title,instructions,due_at,max_points,created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [id, String(title).trim(), instructions ? String(instructions).trim() : null, due, mp, req.user.id])).rows[0];
  const stu = (await q('SELECT user_id FROM class_students WHERE class_id=$1', [id])).rows.map(x => x.user_id);
  for (const sid of stu) await db.notify(await db.familyOf(sid), 'assignment', 'New assignment: ' + a.title, due ? 'Due ' + due.toISOString().slice(0, 10) : null, 'student.html');
  await db.audit(req.user.id, 'assignment.create', 'assignment', a.id, { title });
  res.status(201).json({ assignment: a });
}));
r.get('/assignments/:id', wrap(async (req, res) => {
  const a = (await q(`SELECT a.*, k.teacher_id, k.title AS class_title FROM assignments a JOIN classes k ON k.id=a.class_id WHERE a.id=$1`, [int(req.params.id)])).rows[0];
  if (!a || a.teacher_id !== req.user.id) return bad(res, 'Assignment not found.', 404);
  const rows = (await q(`SELECT u.id AS user_id, u.name, s.body, s.submitted_at, s.points, s.feedback, s.graded_at
      FROM class_students st JOIN users u ON u.id=st.user_id LEFT JOIN submissions s ON s.assignment_id=$1 AND s.user_id=u.id
      WHERE st.class_id=$2 ORDER BY u.name`, [a.id, a.class_id])).rows;
  const { teacher_id, ...pub } = a;
  res.json({ assignment: pub, submissions: rows });
}));
r.put('/assignments/:id/grade/:uid', wrap(async (req, res) => {
  const a = (await q(`SELECT a.id, a.max_points, k.teacher_id FROM assignments a JOIN classes k ON k.id=a.class_id WHERE a.id=$1`, [int(req.params.id)])).rows[0];
  if (!a || a.teacher_id !== req.user.id) return bad(res, 'Assignment not found.', 404);
  const pts = req.body.points === '' || req.body.points == null ? NaN : Number(req.body.points);
  if (!Number.isInteger(pts) || pts < 0 || pts > a.max_points) return bad(res, `Points must be a whole number from 0 to ${a.max_points}.`);
  const fb = req.body.feedback ? String(req.body.feedback).trim().slice(0, 1000) : null;
  const n = (await q(`UPDATE submissions SET points=$3, feedback=$4, graded_at=now(), graded_by=$5 WHERE assignment_id=$1 AND user_id=$2`,
    [a.id, int(req.params.uid), pts, fb, req.user.id])).rowCount;
  if (!n) return bad(res, 'This student has not submitted work yet.', 404);
  await db.notify(await db.familyOf(int(req.params.uid)), 'grade', 'Work graded', `${pts} / ${a.max_points}${fb ? ' \u2013 ' + fb.slice(0, 80) : ''}`, 'student.html');
  await db.audit(req.user.id, 'assignment.grade', 'assignment', a.id, { user_id: int(req.params.uid), points: pts });
  res.json({ ok: true });
}));
r.delete('/assignments/:id', wrap(async (req, res) => {
  const a = (await q(`SELECT a.id, k.teacher_id FROM assignments a JOIN classes k ON k.id=a.class_id WHERE a.id=$1`, [int(req.params.id)])).rows[0];
  if (!a || a.teacher_id !== req.user.id) return bad(res, 'Assignment not found.', 404);
  await q('DELETE FROM assignments WHERE id=$1', [a.id]);
  res.json({ ok: true });
}));

// ---- tests and exams ----
r.post('/classes/:id/exams', wrap(async (req, res) => {
  const id = int(req.params.id); const k = await myClass(req, res, id); if (!k) return;
  const { title, kind = 'test', held_on, max_points } = req.body;
  if (!title || !String(title).trim()) return bad(res, 'Give the test a title.');
  if (!['test', 'exam'].includes(kind)) return bad(res, 'Choose test or exam.');
  const mp = max_points === undefined || max_points === '' ? 100 : int(max_points);
  if (mp < 1 || mp > 1000) return bad(res, 'Points must be between 1 and 1000.');
  let day = null; if (held_on) { const d = new Date(held_on); if (isNaN(d)) return bad(res, 'Invalid date.'); day = d.toISOString().slice(0, 10); }
  const e = (await q('INSERT INTO exams (class_id,title,kind,held_on,max_points,created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *', [id, String(title).trim(), kind, day, mp, req.user.id])).rows[0];
  await db.audit(req.user.id, 'exam.create', 'exam', e.id, { title });
  res.status(201).json({ exam: e });
}));
async function myExam(req, res, id) {
  const e = (await q('SELECT e.*, k.teacher_id FROM exams e JOIN classes k ON k.id=e.class_id WHERE e.id=$1', [id])).rows[0];
  if (!e || e.teacher_id !== req.user.id) { bad(res, 'Test not found.', 404); return null; }
  return e;
}
r.get('/exams/:id', wrap(async (req, res) => {
  const e = await myExam(req, res, int(req.params.id)); if (!e) return;
  const rows = (await q(`SELECT u.id AS user_id, u.name, x.points, x.remarks FROM class_students st JOIN users u ON u.id=st.user_id
      LEFT JOIN exam_results x ON x.exam_id=$1 AND x.user_id=u.id WHERE st.class_id=$2 ORDER BY u.name`, [e.id, e.class_id])).rows;
  const { teacher_id, ...pub } = e; res.json({ exam: pub, results: rows });
}));
r.put('/exams/:id/results', wrap(async (req, res) => {
  const e = await myExam(req, res, int(req.params.id)); if (!e) return;
  const list = Array.isArray(req.body.results) ? req.body.results : [];
  const ok = new Set((await q('SELECT user_id FROM class_students WHERE class_id=$1', [e.class_id])).rows.map(x => x.user_id));
  const todo = list.filter(x => x.points !== '' && x.points != null);
  for (const x of todo) {
    const p = Number(x.points);
    if (!ok.has(int(x.user_id))) return bad(res, 'One of the students is not in this class.');
    if (!Number.isInteger(p) || p < 0 || p > e.max_points) return bad(res, `Scores must be whole numbers from 0 to ${e.max_points}.`);
  }
  for (const x of todo) {
    const prev = (await q('SELECT points FROM exam_results WHERE exam_id=$1 AND user_id=$2', [e.id, int(x.user_id)])).rows[0];
    await q(`INSERT INTO exam_results (exam_id,user_id,points,remarks) VALUES ($1,$2,$3,$4)
             ON CONFLICT (exam_id,user_id) DO UPDATE SET points=EXCLUDED.points, remarks=EXCLUDED.remarks`, [e.id, int(x.user_id), Number(x.points), x.remarks ? String(x.remarks).slice(0, 300) : null]);
    if (!prev) await db.notify(await db.familyOf(int(x.user_id)), 'exam', `Result: ${e.title}`, `${Number(x.points)} / ${e.max_points}`, 'student.html');
  }
  await db.audit(req.user.id, 'exam.results', 'exam', e.id, { count: todo.length });
  res.json({ ok: true, saved: todo.length });
}));
r.delete('/exams/:id', wrap(async (req, res) => {
  const e = await myExam(req, res, int(req.params.id)); if (!e) return;
  await q('DELETE FROM exams WHERE id=$1', [e.id]); res.json({ ok: true });
}));

// ---- live class link (paste one, or create a Zoom meeting) ----
async function mySession(req, res, id) {
  const s = (await q(`SELECT cs.*, k.teacher_id, k.title AS class_title FROM class_sessions cs JOIN classes k ON k.id=cs.class_id WHERE cs.id=$1`, [id])).rows[0];
  if (!s || s.teacher_id !== req.user.id) { bad(res, 'Session not found.', 404); return null; }
  return s;
}
async function tellClass(s, what) {
  const stu = (await q('SELECT user_id FROM class_students WHERE class_id=$1', [s.class_id])).rows.map(x => x.user_id);
  for (const sid of stu) await db.notify(await db.familyOf(sid), 'class', what, `${s.class_title}: ${s.topic}`, 'student.html');
}
r.post('/sessions/:id/start', wrap(async (req, res) => {
  const s = await mySession(req, res, int(req.params.id)); if (!s) return;
  await q('UPDATE class_sessions SET started_at=coalesce(started_at, now()) WHERE id=$1', [s.id]);
  res.json({ ok: true });
}));
r.put('/sessions/:id/recording', wrap(async (req, res) => {
  const s = await mySession(req, res, int(req.params.id)); if (!s) return;
  const url = String(req.body.recording_url || '').trim();
  if (url && !/^https:\/\/[^\s]{4,500}$/.test(url)) return bad(res, 'Paste a full link that starts with https://');
  const had = (await q('SELECT recording_url FROM class_sessions WHERE id=$1', [s.id])).rows[0].recording_url;
  await q('UPDATE class_sessions SET recording_url=$1, recording_added_at=CASE WHEN $1::text IS NULL THEN NULL ELSE now() END WHERE id=$2', [url || null, s.id]);
  if (url && !had) await tellClass(s, 'Class recording available');
  res.json({ ok: true });
}));
r.put('/sessions/:id/link', wrap(async (req, res) => {
  const s = await mySession(req, res, int(req.params.id)); if (!s) return;
  const url = String(req.body.join_url || '').trim();
  if (url && !/^https:\/\/[^\s]{4,500}$/.test(url)) return bad(res, 'Paste a full meeting link that starts with https://');
  await q('UPDATE class_sessions SET join_url=$1, start_url=NULL, zoom_meeting_id=NULL WHERE id=$2', [url || null, s.id]);
  if (url) await tellClass(s, 'Class link added');
  res.json({ ok: true });
}));
r.post('/sessions/:id/zoom', wrap(async (req, res) => {
  const s = await mySession(req, res, int(req.params.id)); if (!s) return;
  try {
    const m = await zoom.createMeeting({ topic: `${s.class_title}: ${s.topic}`, startsAt: s.starts_at, durationMin: s.duration_min });
    await q('UPDATE class_sessions SET join_url=$1, start_url=$2, zoom_meeting_id=$3, zoom_passcode=$4 WHERE id=$5', [m.joinUrl, m.startUrl, m.id, m.passcode, s.id]);
    await tellClass(s, 'Zoom class ready');
    res.json({ ok: true, join_url: m.joinUrl, start_url: m.startUrl });
  } catch (e) { return bad(res, e.message, e.code === 'NOT_CONFIGURED' ? 409 : 502); }
}));

// ---- today / needs attention / my hours ----
r.get('/today', wrap(async (req, res) => {
  const base = `SELECT cs.id, cs.class_id, cs.topic, cs.starts_at, cs.duration_min, cs.join_url, cs.start_url, k.title AS class_title FROM class_sessions cs JOIN classes k ON k.id=cs.class_id WHERE k.teacher_id=$1`;
  const soon = (await q(`${base} AND cs.status IN ('scheduled','live') AND cs.starts_at < now() + interval '24 hours' AND cs.starts_at + (cs.duration_min || ' minutes')::interval > now() ORDER BY cs.starts_at`, [req.user.id])).rows;
  const unmarked = (await q(`${base} AND cs.status='scheduled' AND cs.starts_at + (cs.duration_min || ' minutes')::interval < now() AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.session_id=cs.id) ORDER BY cs.starts_at DESC LIMIT 50`, [req.user.id])).rows;
  res.json({ soon, unmarked });
}));
r.get('/hours', wrap(async (req, res) => {
  const period = /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.period || '') ? req.query.period : new Date().toISOString().slice(0, 7);
  const x = (await q(`SELECT coalesce(sum(cs.duration_min) FILTER (WHERE cs.status='completed' AND cs.confirmed_at IS NOT NULL),0)::int AS confirmed_min,
      coalesce(sum(cs.duration_min) FILTER (WHERE cs.status='completed' AND cs.confirmed_at IS NULL),0)::int AS waiting_min
      FROM class_sessions cs JOIN classes k ON k.id=cs.class_id WHERE k.teacher_id=$1 AND to_char(cs.starts_at AT TIME ZONE 'UTC','YYYY-MM')=$2`, [req.user.id, period])).rows[0];
  const rate = (await q('SELECT hourly_rate_cents FROM users WHERE id=$1', [req.user.id])).rows[0].hourly_rate_cents;
  const paid = (await q('SELECT amount_cents, paid_at FROM payroll_payments WHERE teacher_id=$1 AND period=$2', [req.user.id, period])).rows[0] || null;
  res.json({ period, ...x, hourly_rate_cents: rate, amount_cents: rate == null ? null : Math.round(x.confirmed_min * rate / 60), paid });
}));

// ---- home screen in one call: today, week, things to do, quiet students, pay ----
r.get('/overview', wrap(async (req, res) => {
  const tid = req.user.id, one = async (sql, p) => (await q(sql, p || [tid])).rows;
  const base = `SELECT cs.id, cs.class_id, cs.topic, cs.starts_at, cs.duration_min, cs.status, cs.started_at, cs.join_url, cs.start_url, k.title AS class_title, c.school_id,
      (SELECT count(*)::int FROM class_students s WHERE s.class_id=k.id) AS students
      FROM class_sessions cs JOIN classes k ON k.id=cs.class_id JOIN courses c ON c.id=k.course_id WHERE k.teacher_id=$1`;
  const week = await one(`${base} AND cs.status IN ('scheduled','live') AND cs.starts_at + (cs.duration_min || ' minutes')::interval > now() AND cs.starts_at < now() + interval '7 days' ORDER BY cs.starts_at LIMIT 40`);
  const unmarked = await one(`${base} AND cs.status='scheduled' AND cs.starts_at + (cs.duration_min || ' minutes')::interval < now() AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.session_id=cs.id) ORDER BY cs.starts_at DESC LIMIT 20`);
  const toGrade = await one(`SELECT a.id AS assignment_id, a.class_id, a.title, k.title AS class_title, count(*)::int AS waiting, min(sb.submitted_at) AS oldest
      FROM submissions sb JOIN assignments a ON a.id=sb.assignment_id JOIN classes k ON k.id=a.class_id
      WHERE k.teacher_id=$1 AND sb.graded_at IS NULL GROUP BY a.id, k.title ORDER BY oldest LIMIT 8`);
  const quiet = await one(`SELECT u.id, u.name, u.phone, min(k.title) AS class_title,
        GREATEST((SELECT max(updated_at) FROM lesson_progress WHERE user_id=u.id), (SELECT max(marked_at) FROM attendance WHERE user_id=u.id)) AS last_activity
      FROM users u JOIN class_students s ON s.user_id=u.id JOIN classes k ON k.id=s.class_id
      WHERE k.teacher_id=$1 AND u.status='active' AND s.joined_at < now() - interval '7 days'
        AND coalesce(GREATEST((SELECT max(updated_at) FROM lesson_progress WHERE user_id=u.id), (SELECT max(marked_at) FROM attendance WHERE user_id=u.id)), 'epoch') < now() - interval '14 days'
      GROUP BY u.id ORDER BY last_activity NULLS FIRST LIMIT 8`);
  const stats = (await one(`SELECT (SELECT count(DISTINCT s.user_id)::int FROM class_students s JOIN classes k ON k.id=s.class_id WHERE k.teacher_id=$1 AND k.status<>'archived') AS students,
      (SELECT count(*)::int FROM classes WHERE teacher_id=$1 AND status<>'archived') AS classes`))[0];
  const m = async (period) => (await one(`SELECT coalesce(sum(cs.duration_min) FILTER (WHERE cs.status='completed' AND cs.confirmed_at IS NOT NULL),0)::int AS confirmed_min,
      coalesce(sum(cs.duration_min) FILTER (WHERE cs.status='completed' AND cs.confirmed_at IS NULL),0)::int AS waiting_min
      FROM class_sessions cs JOIN classes k ON k.id=cs.class_id WHERE k.teacher_id=$1 AND to_char(cs.starts_at AT TIME ZONE 'UTC','YYYY-MM')=$2`, [tid, period]))[0];
  const now = new Date(), cur = now.toISOString().slice(0, 7);
  const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const rate = (await one('SELECT hourly_rate_cents FROM users WHERE id=$1'))[0].hourly_rate_cents;
  const hours = { period: cur, ...(await m(cur)), prev: { period: prev, ...(await m(prev)) }, hourly_rate_cents: rate };
  hours.amount_cents = rate == null ? null : Math.round(hours.confirmed_min * rate / 60);
  hours.pending_cents = rate == null ? null : Math.round(hours.waiting_min * rate / 60);
  const tasks = await one("SELECT id,title,priority,status,due_at FROM tasks WHERE assignee_id=$1 AND status<>'done' ORDER BY (due_at IS NULL), due_at, id LIMIT 6");
  res.json({ week, unmarked, toGrade, quiet, stats, hours, tasks });
}));

// my quality reviews (teachers see their own results, openly)
r.get('/quality', wrap(async (req, res) => {
  const rows = (await q(`SELECT a.id, a.score_pct, a.scores, a.comments, a.created_at, b.name AS reviewer, cs.topic, k.title AS class_title
      FROM quality_audits a LEFT JOIN users b ON b.id=a.audited_by LEFT JOIN class_sessions cs ON cs.id=a.session_id LEFT JOIN classes k ON k.id=cs.class_id
      WHERE a.teacher_id=$1 ORDER BY a.created_at DESC LIMIT 20`, [req.user.id])).rows;
  res.json({ audits: rows, average: rows.length ? Math.round(rows.reduce((a, x) => a + x.score_pct, 0) / rows.length) : null });
}));
module.exports = r;
