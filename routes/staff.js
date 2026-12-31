// Staff self-service: my shifts, clock in and out (teachers and administrators).
const express = require('express');
const db = require('../db');
const { wrap, requireRole } = require('../auth');
const { q } = db;
const r = express.Router();
r.use(requireRole('teacher', 'admin'));
const bad = (res, m, c = 400) => res.status(c).json({ error: m });
const int = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : 0; };
const EARLY_MIN = 15; // may clock in this long before the shift starts

r.get('/shifts', wrap(async (req, res) => {
  const rows = (await q(`SELECT id,title,starts_at,ends_at,notes,status,clock_in,clock_out,approved_at,approved_minutes
      FROM shifts WHERE user_id=$1 AND status='scheduled' AND (ends_at > now() - interval '30 days') ORDER BY starts_at DESC LIMIT 60`, [req.user.id])).rows;
  const open = rows.find(x => x.clock_in && !x.clock_out) || null;
  res.json({ shifts: rows, open: open && open.id });
}));
r.post('/shifts/:id/clock-in', wrap(async (req, res) => {
  const id = int(req.params.id);
  const s = (await q("SELECT * FROM shifts WHERE id=$1 AND user_id=$2 AND status='scheduled'", [id, req.user.id])).rows[0];
  if (!s) return bad(res, 'Shift not found.', 404);
  if (s.clock_in) return bad(res, 'You already clocked in for this shift.');
  if (new Date(s.ends_at) <= new Date()) return bad(res, 'This shift is already over. Ask the academy to add the hours.');
  if (new Date(s.starts_at).getTime() - Date.now() > EARLY_MIN * 60000) return bad(res, `You can clock in ${EARLY_MIN} minutes before the shift starts.`);
  if ((await q('SELECT 1 FROM shifts WHERE user_id=$1 AND clock_in IS NOT NULL AND clock_out IS NULL', [req.user.id])).rowCount) return bad(res, 'Clock out of your other shift first.');
  const x = (await q('UPDATE shifts SET clock_in=now() WHERE id=$1 RETURNING *', [id])).rows[0];
  res.json({ shift: x });
}));
r.post('/shifts/:id/clock-out', wrap(async (req, res) => {
  const id = int(req.params.id);
  const s = (await q("SELECT * FROM shifts WHERE id=$1 AND user_id=$2 AND status='scheduled'", [id, req.user.id])).rows[0];
  if (!s) return bad(res, 'Shift not found.', 404);
  if (!s.clock_in) return bad(res, 'Clock in first.');
  if (s.clock_out) return bad(res, 'You already clocked out.');
  const x = (await q('UPDATE shifts SET clock_out=now() WHERE id=$1 RETURNING *', [id])).rows[0];
  res.json({ shift: x });
}));

// ---- my tasks ----
r.get('/tasks', wrap(async (req, res) => {
  const rows = (await q(`SELECT t.id,t.title,t.details,t.priority,t.status,t.due_at,t.done_at,t.done_note,t.created_at,c.name AS assigned_by
      FROM tasks t LEFT JOIN users c ON c.id=t.created_by WHERE t.assignee_id=$1 AND (t.status<>'done' OR t.done_at > now() - interval '14 days')
      ORDER BY (t.status='done'), (t.due_at IS NULL), t.due_at, t.id DESC LIMIT 100`, [req.user.id])).rows;
  res.json({ tasks: rows });
}));
r.patch('/tasks/:id', wrap(async (req, res) => {
  const id = int(req.params.id), b = req.body || {};
  const t = (await q('SELECT * FROM tasks WHERE id=$1 AND assignee_id=$2', [id, req.user.id])).rows[0];
  if (!t) return bad(res, 'Task not found.', 404);
  const status = b.status === undefined ? t.status : b.status;
  if (!['open', 'in_progress', 'done'].includes(status)) return bad(res, 'Invalid status.');
  const note = b.note === undefined ? t.done_note : String(b.note || '').trim().slice(0, 1000) || null;
  const x = (await q('UPDATE tasks SET status=$1, done_note=$2, done_at=CASE WHEN $1=\'done\' THEN coalesce(done_at, now()) ELSE NULL END WHERE id=$3 RETURNING *', [status, note, id])).rows[0];
  if (status === 'done' && t.status !== 'done' && t.created_by && t.created_by !== req.user.id)
    await db.notify([t.created_by], 'task', `Task done: ${t.title}`, `${req.user.name} finished "${t.title}".${note ? '\n\n' + note : ''}`, 'admin/index.html#tasks');
  res.json({ task: x });
}));
module.exports = r;
