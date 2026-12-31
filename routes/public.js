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
// everything the public pages need in one call (banner, prices, contact, team)
r.get('/site', wrap(async (req, res) => {
  const on = (await db.setting('site_banner_on', '0')) === '1', text = await db.setting('site_banner_text', ''), link = await db.setting('site_banner_link', '');
  const schools = (await db.q("SELECT id, name, monthly_price_cents AS price_cents, currency FROM schools WHERE active ORDER BY name")).rows;
  const team = (await db.q('SELECT id, name, title, bio, school_id FROM site_team WHERE visible ORDER BY sort, id')).rows;
  res.set('Cache-Control', 'public, max-age=60');
  res.json({ banner: { on: on && !!text, text, link }, schools, contact: { email: await db.setting('academy_email', ''), whatsapp: await db.setting('academy_whatsapp', '') }, team });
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

// ---- "Teach with us": public application form ----
const applyHits = new Map();
r.post('/teach-apply', wrap(async (req, res) => {
  const b = req.body || {};
  if (b.website) return res.json({ ok: true });
  const cut = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const name = cut(b.name, 100), email = cut(b.email, 150).toLowerCase(), phone = cut(b.phone, 40).replace(/[^\d+]/g, ''), country = cut(b.country, 60);
  const schools = [...new Set((Array.isArray(b.schools) ? b.schools : []).map(String))].filter(x => ['english', 'french', 'arabic', 'it'].includes(x));
  const languages = cut(b.languages, 300), experience = cut(b.experience, 2000), qualifications = cut(b.qualifications, 1500), availability = cut(b.availability, 500), intro = cut(b.intro, 2000), cv = cut(b.cv_link, 300);
  if (!name) return res.status(400).json({ error: 'Please enter your name.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (phone.replace(/\D/g, '').length < 8) return res.status(400).json({ error: 'Please enter your WhatsApp number with the country code, for example 233241234567.' });
  if (!schools.length) return res.status(400).json({ error: 'Choose at least one school you would like to teach in.' });
  if (experience.length < 20) return res.status(400).json({ error: 'Tell us a little about your teaching experience (at least a sentence or two).' });
  if (cv && !/^https?:\/\/[^\s]{4,280}$/.test(cv)) return res.status(400).json({ error: 'The CV link must start with https:// (or leave it empty).' });
  const now = Date.now(), list = (applyHits.get(req.ip) || []).filter(t => now - t < 3600000);
  if (list.length >= 3) return res.status(429).json({ error: 'You have sent several applications already. Please try again later.' });
  list.push(now); applyHits.set(req.ip, list);
  const dup = (await db.q("SELECT 1 FROM teacher_applications WHERE lower(email)=$1 AND status IN ('new','shortlisted','interview')", [email])).rowCount;
  if (!dup) {
    const a = (await db.q(`INSERT INTO teacher_applications (name,email,phone,country,schools,languages,experience,qualifications,availability,intro,cv_link)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`, [name, email, phone, country || null, schools, languages || null, experience, qualifications || null, availability || null, intro || null, cv || null])).rows[0];
    const admins = (await db.q("SELECT id FROM users WHERE role='admin' AND status='active'")).rows.map(x => x.id);
    await db.notify(admins, 'application', `New teacher application: ${name}`, `${name} (${email}) would like to teach: ${schools.join(', ')}.`, 'admin/index.html#applications');
  }
  res.json({ ok: true }); // same answer for a repeat, so the form cannot be used to probe for emails
}));
module.exports = r;
