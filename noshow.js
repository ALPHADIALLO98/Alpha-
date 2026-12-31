// No-show alerts: a class or staff shift that should have started but nobody has started or clocked in.
const db = require('./db');
const { q } = db;
const GRACE_CLASS_MIN = 10, GRACE_SHIFT_MIN = 15;
// Finds new no-shows, tells the administrators (and the person) once, and remembers that it did.
async function check() {
  const admins = (await q("SELECT id FROM users WHERE role='admin' AND status='active'")).rows.map(x => x.id);
  const classes = (await q(`UPDATE class_sessions cs SET noshow_alerted_at=now()
      FROM classes k LEFT JOIN users t ON t.id=k.teacher_id
      WHERE k.id=cs.class_id AND cs.status='scheduled' AND cs.started_at IS NULL AND cs.noshow_alerted_at IS NULL AND k.teacher_id IS NOT NULL
        AND cs.starts_at < now() - ($1 || ' minutes')::interval AND cs.starts_at > now() - interval '3 hours'
        AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.session_id=cs.id)
      RETURNING cs.id, cs.topic, cs.starts_at, k.title AS class_title, k.teacher_id, t.name AS teacher`, [GRACE_CLASS_MIN])).rows;
  for (const c of classes) {
    await db.notify(admins, 'noshow', `Class not started: ${c.class_title}`, `${c.teacher || 'The teacher'} has not started "${c.topic}" which was due at ${new Date(c.starts_at).toISOString().slice(11, 16)} UTC.`, 'admin/index.html#timesheets');
    await db.notify([c.teacher_id], 'noshow', 'Your class should have started', `"${c.topic}" (${c.class_title}) was due ${GRACE_CLASS_MIN} minutes ago. Open your dashboard and press Start class.`, 'teacher.html');
  }
  const shifts = (await q(`UPDATE shifts sh SET noshow_alerted_at=now() FROM users u
      WHERE u.id=sh.user_id AND sh.status='scheduled' AND sh.clock_in IS NULL AND sh.noshow_alerted_at IS NULL
        AND sh.starts_at < now() - ($1 || ' minutes')::interval AND sh.ends_at > now()
      RETURNING sh.id, sh.title, sh.starts_at, sh.user_id, u.name`, [GRACE_SHIFT_MIN])).rows;
  for (const s of shifts) {
    await db.notify(admins, 'noshow', `Shift not started: ${s.name}`, `${s.name} has not clocked in for "${s.title}" (due ${new Date(s.starts_at).toISOString().slice(11, 16)} UTC).`, 'admin/index.html#timesheets');
    await db.notify([s.user_id], 'noshow', 'Please clock in', `Your shift "${s.title}" has started. Clock in from your dashboard.`, 'teacher.html');
  }
  return { classes: classes.length, shifts: shifts.length };
}
// Live list for the dashboard (not only the ones already announced)
async function current() {
  const classes = (await q(`SELECT cs.id, cs.topic, cs.starts_at, k.title AS class_title, t.name AS teacher, t.phone
      FROM class_sessions cs JOIN classes k ON k.id=cs.class_id JOIN users t ON t.id=k.teacher_id
      WHERE cs.status='scheduled' AND cs.started_at IS NULL AND cs.starts_at < now() - ($1 || ' minutes')::interval AND cs.starts_at > now() - interval '3 hours'
        AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.session_id=cs.id) ORDER BY cs.starts_at`, [GRACE_CLASS_MIN])).rows;
  const shifts = (await q(`SELECT sh.id, sh.title, sh.starts_at, u.name, u.phone FROM shifts sh JOIN users u ON u.id=sh.user_id
      WHERE sh.status='scheduled' AND sh.clock_in IS NULL AND sh.starts_at < now() - ($1 || ' minutes')::interval AND sh.ends_at > now() ORDER BY sh.starts_at`, [GRACE_SHIFT_MIN])).rows;
  return { classes, shifts };
}
let timer = null;
function start() { if (timer) return; timer = setInterval(() => check().catch(e => console.error('noshow check failed:', e.message)), 120000); timer.unref(); }
module.exports = { check, current, start };
