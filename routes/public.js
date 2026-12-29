// Public (no sign-in) endpoints: certificate verification.
const express = require('express');
const db = require('../db');
const { wrap } = require('../auth');
const r = express.Router();
r.get('/verify/:code', wrap(async (req, res) => {
  const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 20);
  const c = (await db.q(`SELECT ce.code, ce.issued_at, u.name, co.title AS course, s.name AS school
      FROM certificates ce JOIN users u ON u.id=ce.user_id JOIN courses co ON co.id=ce.course_id JOIN schools s ON s.id=co.school_id WHERE ce.code=$1`, [code])).rows[0];
  if (!c) return res.json({ valid: false });
  res.json({ valid: true, certificate: c });
}));
r.get('/contact-info', wrap(async (req, res) => res.json({ email: await db.setting('academy_email', ''), whatsapp: await db.setting('academy_whatsapp', '') })));
const hits = new Map();
r.post('/contact', wrap(async (req, res) => {
  const b = req.body || {};
  if (b.website) return res.json({ ok: true }); // hidden field: only bots fill it
  const name = String(b.name || '').trim().slice(0, 100), email = String(b.email || '').trim().slice(0, 150), phone = String(b.phone || '').trim().slice(0, 40), msg = String(b.message || '').trim();
  if (!name) return res.status(400).json({ error: 'Please enter your name.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && !phone) return res.status(400).json({ error: 'Give an email address or a phone number so we can answer you.' });
  if (msg.length < 5) return res.status(400).json({ error: 'Please write your message.' });
  if (msg.length > 2000) return res.status(400).json({ error: 'Your message is too long (2000 characters at most).' });
  const now = Date.now(), key = req.ip, list = (hits.get(key) || []).filter(t => now - t < 3600000);
  if (list.length >= 5) return res.status(429).json({ error: 'You have sent several messages already. Please try again in an hour, or write to us on WhatsApp.' });
  list.push(now); hits.set(key, list);
  const admins = (await db.q("SELECT id FROM users WHERE role='admin' AND status='active'")).rows.map(x => x.id);
  await db.notify(admins, 'contact', `Website message from ${name}`, `${msg}\n\nReply to: ${email || '-'}  Phone: ${phone || '-'}`, 'messages.html');
  res.json({ ok: true });
}));
module.exports = r;
