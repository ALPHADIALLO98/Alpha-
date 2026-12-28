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
module.exports = r;
