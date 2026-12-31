// Student and parent endpoints (read your own data; record lesson progress).
const express = require('express');
const db = require('../db');
const { wrap, requireAuth } = require('../auth');
const { q } = db;
const r = express.Router();
r.use(requireAuth);

const SLUG = /^[a-z0-9][a-z0-9-]{0,60}$/;
const LESSON = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,120}\.html$/;
const bad = (res, m, c = 400) => res.status(c).json({ error: m });

async function settings() {
  const rows = (await q("SELECT key,value FROM settings WHERE key IN ('academy_whatsapp','academy_name')")).rows;
  const o = Object.fromEntries(rows.map(x => [x.key, x.value]));
  return { whatsapp: o.academy_whatsapp || '', academyName: o.academy_name || 'Alpha Learning Academy' };
}

// Everything the student (or a parent, about one child) needs to see.
async function studentSummary(uid) {
  const schools = (await q(`SELECT s.id, s.name FROM enrollments e JOIN schools s ON s.id=e.school_id
                            WHERE e.user_id=$1 AND e.status='active' ORDER BY s.id`, [uid])).rows;
  const courses = (await q(`SELECT c.id, c.school_id, c.track, c.slug, c.title, c.level, c.lessons, c.path,
        COALESCE(p.done,0)::int AS done, COALESCE(p.seen,0)::int AS seen, COALESCE(p.right,0)::int AS right
      FROM courses c
      LEFT JOIN (SELECT school_id, track, course, count(*) FILTER (WHERE completed) AS done, count(*) AS seen,
                        count(*) FILTER (WHERE correct) AS right
                 FROM lesson_progress WHERE user_id=$1 GROUP BY 1,2,3) p
             ON p.school_id=c.school_id AND p.track=c.track AND p.course=c.slug
      WHERE c.active AND c.school_id = ANY($2::text[])
      ORDER BY c.school_id, c.track, c.slug`, [uid, schools.map(s => s.id)])).rows;
  const out = schools.map(s => {
    const cs = courses.filter(c => c.school_id === s.id);
    const total = cs.reduce((a, c) => a + c.lessons, 0), done = cs.reduce((a, c) => a + c.done, 0);
    const started = cs.filter(c => c.seen > 0).map(c => ({ track: c.track, slug: c.slug, title: c.title, level: c.level,
      lessons: c.lessons, done: c.done, percent: c.lessons ? Math.round(100 * c.done / c.lessons) : 0, path: c.path }));
    return { id: s.id, name: s.name, lessonsTotal: total, lessonsDone: done, percent: total ? Math.round(100 * done / total) : 0, courses: started };
  });
  const recent = (await q(`SELECT school_id, track, course, lesson, completed, correct, updated_at FROM lesson_progress
                           WHERE user_id=$1 ORDER BY updated_at DESC LIMIT 8`, [uid])).rows
    .map(x => ({ school: x.school_id, track: x.track, course: x.course, lesson: x.lesson, completed: x.completed, correct: x.correct,
                 at: x.updated_at, url: `${x.school_id}/${x.track}/${x.course}/${x.lesson}` }));
  const quiz = (await q(`SELECT count(*) FILTER (WHERE completed)::int AS answered, count(*) FILTER (WHERE correct)::int AS right
                         FROM lesson_progress WHERE user_id=$1`, [uid])).rows[0];
  const week = (await q(`SELECT count(*)::int AS n FROM lesson_progress WHERE user_id=$1 AND completed AND updated_at > now() - interval '7 days'`, [uid])).rows[0].n;
  const att = (await q(`SELECT a.status, count(*)::int AS n FROM attendance a WHERE a.user_id=$1 GROUP BY a.status`, [uid])).rows;
  const attendance = { present: 0, late: 0, absent: 0, excused: 0 }; att.forEach(a => { attendance[a.status] = a.n; });
  const upcoming = (await q(`SELECT cs.id, cs.topic, cs.starts_at, cs.duration_min, cs.join_url, c.title AS class_title, co.title AS course_title
      FROM class_students st JOIN classes c ON c.id=st.class_id JOIN courses co ON co.id=c.course_id
      JOIN class_sessions cs ON cs.class_id=c.id
      WHERE st.user_id=$1 AND cs.status IN ('scheduled','live') AND cs.starts_at > now() - interval '1 hour'
      ORDER BY cs.starts_at LIMIT 6`, [uid])).rows;
  const notes = (await q(`SELECT n.id, n.body, n.created_at, u.name AS author FROM progress_notes n LEFT JOIN users u ON u.id=n.author_id
                          WHERE n.student_id=$1 ORDER BY n.created_at DESC LIMIT 5`, [uid])).rows;
  const grades = (await q(`SELECT a.title, s.points, a.max_points, s.feedback, s.graded_at, c.title AS class_title
      FROM submissions s JOIN assignments a ON a.id=s.assignment_id JOIN classes c ON c.id=a.class_id
      WHERE s.user_id=$1 AND s.points IS NOT NULL ORDER BY s.graded_at DESC LIMIT 6`, [uid])).rows;
  const pending = (await q(`SELECT count(*)::int AS n FROM assignments a JOIN class_students st ON st.class_id=a.class_id AND st.user_id=$1
      WHERE NOT EXISTS (SELECT 1 FROM submissions s WHERE s.assignment_id=a.id AND s.user_id=$1) AND (a.due_at IS NULL OR a.due_at > now())`, [uid])).rows[0].n;
  const certs = (await q(`SELECT ce.code, ce.issued_at, co.title AS course FROM certificates ce JOIN courses co ON co.id=ce.course_id WHERE ce.user_id=$1 ORDER BY ce.issued_at DESC LIMIT 10`, [uid])).rows;
  const unpaid = (await q(`SELECT count(*)::int AS n FROM invoices WHERE user_id=$1 AND status='unpaid'`, [uid])).rows[0].n;
  const pendingSchools = await db.pendingSchoolsOf(uid), payment = await db.paymentInfo();
  return { pendingSchools, payment, certificates: certs, unpaidInvoices: unpaid, schools: out, recent, quiz: { answered: quiz.answered, right: quiz.right, percentRight: quiz.answered ? Math.round(100 * quiz.right / quiz.answered) : null },
           lessonsThisWeek: week, attendance, upcoming, notes, grades, pendingAssignments: pending };
}
async function announcementsFor(audience, schoolIds) {
  return (await q(`SELECT a.id, a.title, a.body, a.pinned, a.created_at, a.school_id FROM announcements a
      WHERE a.audience IN ('all', $1) AND (a.school_id IS NULL OR a.school_id = ANY($2::text[]))
      ORDER BY a.pinned DESC, a.created_at DESC LIMIT 10`, [audience, schoolIds])).rows;
}

// ---- student dashboard ----
r.get('/dashboard', wrap(async (req, res) => {
  if (req.user.role !== 'student') return bad(res, 'This page is for student accounts.', 403);
  const sum = await studentSummary(req.user.id);
  // learning streak: consecutive days (UTC) with any lesson activity, counting today or yesterday as the end
  const days = (await q(`SELECT to_char(d,'YYYY-MM-DD') AS day, count(*)::int AS n FROM (SELECT (updated_at AT TIME ZONE 'UTC')::date AS d FROM lesson_progress WHERE user_id=$1 AND updated_at > now() - interval '120 days') x GROUP BY d`, [req.user.id])).rows;
  const byDay = Object.fromEntries(days.map(x => [x.day, x.n])), key = (o) => new Date(Date.now() - o * 86400000).toISOString().slice(0, 10);
  let streak = 0, o = byDay[key(0)] ? 0 : 1; while (byDay[key(o)] && o < 120) { streak++; o++; }
  const activity = [6, 5, 4, 3, 2, 1, 0].map(i => ({ day: key(i), n: byDay[key(i)] || 0 }));
  res.json({ user: { id: req.user.id, name: req.user.name, email: req.user.email },
             streak, activity, ...sum, announcements: await announcementsFor('students', sum.schools.map(s => s.id)), config: await settings() });
}));

// ---- class recordings for my classes ----
r.get('/recordings', wrap(async (req, res) => {
  if (req.user.role !== 'student') return bad(res, 'This page is for student accounts.', 403);
  res.json({ recordings: (await q(`SELECT cs.id, cs.topic, cs.starts_at, cs.recording_url, k.title AS class_title
      FROM class_sessions cs JOIN classes k ON k.id=cs.class_id JOIN class_students st ON st.class_id=k.id AND st.user_id=$1
      WHERE cs.recording_url IS NOT NULL ORDER BY cs.starts_at DESC LIMIT 30`, [req.user.id])).rows });
}));

// ---- the lesson pages report here (silently ignored for non-students / not enrolled) ----
r.post('/progress', wrap(async (req, res) => {
  const { school, track, course, lesson, event, correct } = req.body || {};
  if (![school, track, course].every(x => SLUG.test(String(x || ''))) || !LESSON.test(String(lesson || ''))) return bad(res, 'Invalid lesson.');
  if (event !== 'view' && event !== 'quiz') return bad(res, 'Invalid event.');
  if (req.user.role !== 'student') return res.json({ ok: true, recorded: false });
  const en = await q("SELECT 1 FROM enrollments WHERE user_id=$1 AND school_id=$2 AND status='active'", [req.user.id, school]);
  if (!en.rowCount) return res.json({ ok: true, recorded: false });
  const known = await q('SELECT 1 FROM courses WHERE school_id=$1 AND track=$2 AND slug=$3', [school, track, course]);
  if (!known.rowCount) return res.json({ ok: true, recorded: false });
  if (event === 'view') {
    await q(`INSERT INTO lesson_progress (user_id,school_id,track,course,lesson) VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (user_id,school_id,track,course,lesson) DO UPDATE SET updated_at=now()`, [req.user.id, school, track, course, lesson]);
  } else {
    await q(`INSERT INTO lesson_progress (user_id,school_id,track,course,lesson,completed,correct,attempts) VALUES ($1,$2,$3,$4,$5,TRUE,$6,1)
             ON CONFLICT (user_id,school_id,track,course,lesson) DO UPDATE
             SET completed=TRUE, attempts=lesson_progress.attempts+1, updated_at=now(),
                 correct = COALESCE(lesson_progress.correct,FALSE) OR EXCLUDED.correct`, [req.user.id, school, track, course, lesson, !!correct]);
  }
  res.json({ ok: true, recorded: true });
}));

// ---- parent portal (read-only; only the children linked to this parent) ----
r.get('/parent', wrap(async (req, res) => {
  if (req.user.role !== 'parent') return bad(res, 'This page is for parent accounts.', 403);
  const kids = (await q(`SELECT u.id, u.name, pl.relation FROM parent_links pl JOIN users u ON u.id=pl.student_id
                         WHERE pl.parent_id=$1 AND u.status='active' ORDER BY u.name`, [req.user.id])).rows;
  const children = [];
  for (const k of kids) children.push({ id: k.id, name: k.name, relation: k.relation, ...(await studentSummary(k.id)) });
  const ids = [...new Set(children.flatMap(c => c.schools.map(s => s.id)))];
  const paid = (await q(`SELECT p.id, p.amount_cents, p.currency, p.status, p.school_id, p.created_at, u.name AS child
      FROM payments p JOIN users u ON u.id=p.user_id
      WHERE p.user_id = ANY($1::int[]) ORDER BY p.created_at DESC LIMIT 12`, [kids.map(k => k.id)])).rows;
  res.json({ user: { id: req.user.id, name: req.user.name, email: req.user.email }, children, payments: paid,
             announcements: await announcementsFor('parents', ids), config: await settings() });
}));

// ---- student assignments ----
r.get('/assignments', wrap(async (req, res) => {
  if (req.user.role !== 'student') return bad(res, 'This page is for student accounts.', 403);
  const rows = (await q(`SELECT a.id, a.title, a.instructions, a.due_at, a.max_points, c.title AS class_title,
      s.body AS my_answer, s.submitted_at, s.points, s.feedback, s.graded_at
      FROM assignments a JOIN class_students st ON st.class_id=a.class_id AND st.user_id=$1 JOIN classes c ON c.id=a.class_id
      LEFT JOIN submissions s ON s.assignment_id=a.id AND s.user_id=$1
      ORDER BY (s.submitted_at IS NULL) DESC, a.due_at NULLS LAST, a.created_at DESC LIMIT 100`, [req.user.id])).rows;
  res.json({ assignments: rows });
}));
r.post('/assignments/:id/submit', wrap(async (req, res) => {
  if (req.user.role !== 'student') return bad(res, 'Only students can submit work.', 403);
  const id = parseInt(req.params.id, 10) || 0, body = String((req.body || {}).body || '').trim();
  if (!body) return bad(res, 'Write your answer first.');
  if (body.length > 10000) return bad(res, 'Your answer is too long (10,000 characters maximum).');
  const a = (await q(`SELECT a.id, a.due_at FROM assignments a JOIN class_students st ON st.class_id=a.class_id AND st.user_id=$2 WHERE a.id=$1`, [id, req.user.id])).rows[0];
  if (!a) return bad(res, 'Assignment not found.', 404);
  const graded = (await q('SELECT points FROM submissions WHERE assignment_id=$1 AND user_id=$2', [id, req.user.id])).rows[0];
  if (graded && graded.points != null) return bad(res, 'This work has already been graded and can no longer be changed.');
  await q(`INSERT INTO submissions (assignment_id,user_id,body) VALUES ($1,$2,$3)
           ON CONFLICT (assignment_id,user_id) DO UPDATE SET body=EXCLUDED.body, submitted_at=now()`, [id, req.user.id, body]);
  res.json({ ok: true, late: !!(a.due_at && new Date(a.due_at) < new Date()) });
}));

r.get('/config', wrap(async (req, res) => res.json({ ...(await settings()), payment: await db.paymentInfo() })));
r.post('/request-school', wrap(async (req, res) => {
  if (req.user.role !== 'student') return res.status(403).json({ error: 'Only students can add a school.' });
  let out;
  try { out = await db.requestSchool(req.user.id, String(req.body.school_id || '')); } catch (e) { return res.status(400).json({ error: e.message }); }
  const admins = (await q("SELECT id FROM users WHERE role='admin' AND status='active'")).rows.map(r => r.id);
  await db.notify(admins, 'registration', 'Student waiting to pay', `${req.user.name} asked for ${out.school}.`, 'admin/index.html#invoices');
  res.status(201).json({ request: out, payment: await db.paymentInfo() });
}));

r.studentSummary = studentSummary;
module.exports = r;
