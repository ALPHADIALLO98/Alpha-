// Online payments through Flutterwave (cards worldwide, bank transfer, mobile money).
// Secrets stay on the server: FLW_SECRET_KEY and FLW_SECRET_HASH come from environment variables.
// Flow: /checkout creates a hosted payment page -> student pays there -> Flutterwave calls
// /webhook (and the student's browser calls /confirm) -> we verify with Flutterwave -> invoice paid.
const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { wrap, requireAuth } = require('../auth');
const { q } = db;
const r = express.Router();
const bad = (res, m, c = 400) => res.status(c).json({ error: m });
const BASE = () => (process.env.FLW_BASE_URL || 'https://api.flutterwave.com').replace(/\/$/, '');
const FRONT = () => (process.env.FRONTEND_URL || '').replace(/\/$/, '');
const online = () => !!process.env.FLW_SECRET_KEY;

async function flw(method, path, body) {
  const res = await fetch(BASE() + path, {
    method, headers: { Authorization: 'Bearer ' + process.env.FLW_SECRET_KEY, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data && data.message) || ('Payment service error ' + res.status));
  return data;
}

// What can the student pay with?
r.get('/options', wrap(async (req, res) => {
  const rates = db.parseRates(await db.setting('pay_rates', ''));
  res.json({ online: online(), currencies: [{ code: 'USD', rate: 1 }, ...Object.entries(rates).map(([code, rate]) => ({ code, rate }))] });
}));

// Student (or their parent) starts paying an invoice.
r.post('/checkout', requireAuth, wrap(async (req, res) => {
  if (!online()) return bad(res, 'Online payment is not switched on yet. Please use the payment instructions, or contact the academy.', 503);
  const inv = (await q('SELECT i.*, u.name, u.email FROM invoices i JOIN users u ON u.id=i.user_id WHERE i.id=$1', [parseInt(req.body.invoice_id, 10) || 0])).rows[0];
  if (!inv) return bad(res, 'Invoice not found.', 404);
  const me = req.user;
  const allowed = me.id === inv.user_id || me.role === 'admin' ||
    (me.role === 'parent' && (await q('SELECT 1 FROM parent_links WHERE parent_id=$1 AND student_id=$2', [me.id, inv.user_id])).rowCount > 0);
  if (!allowed) return bad(res, 'This is not your invoice.', 403);
  if (inv.status !== 'unpaid') return bad(res, 'This invoice is already ' + inv.status + '.');
  const rates = db.parseRates(await db.setting('pay_rates', ''));
  const cur = String(req.body.currency || 'USD').toUpperCase();
  const rate = cur === 'USD' ? 1 : rates[cur];
  if (!rate) return bad(res, 'That currency is not available.');
  const usd = inv.amount_cents / 100;
  const amount = cur === 'USD' ? Math.round(usd * 100) / 100 : Math.ceil(usd * rate); // whole units for local currency
  const txRef = 'ALA-' + inv.id + '-' + crypto.randomBytes(5).toString('hex');
  await q('INSERT INTO pay_attempts (tx_ref, invoice_id, user_id, currency, amount) VALUES ($1,$2,$3,$4,$5)', [txRef, inv.id, inv.user_id, cur, amount]);
  let link;
  try {
    const out = await flw('POST', '/v3/payments', {
      tx_ref: txRef, amount, currency: cur,
      redirect_url: FRONT() + '/invoice.html?id=' + inv.id,
      customer: { email: inv.email, name: inv.name },
      customizations: { title: 'Alpha Learning Academy', description: 'School fee ' + inv.period },
      meta: { invoice_id: inv.id },
    });
    link = out && out.data && out.data.link;
  } catch (e) { await q("UPDATE pay_attempts SET status='failed' WHERE tx_ref=$1", [txRef]); return bad(res, 'Could not open the payment page: ' + e.message, 502); }
  if (!link) { await q("UPDATE pay_attempts SET status='failed' WHERE tx_ref=$1", [txRef]); return bad(res, 'The payment service did not give a payment page. Try again.', 502); }
  res.json({ link, amount, currency: cur });
}));

// Ask Flutterwave directly if the payment really happened, then settle the invoice.
async function settle(txRef, transactionId) {
  const at = (await q('SELECT * FROM pay_attempts WHERE tx_ref=$1', [String(txRef || '')])).rows[0];
  if (!at) return { status: 'unknown' };
  if (at.status === 'paid') return { status: 'paid', invoice_id: at.invoice_id };
  const id = String(transactionId || '').replace(/[^0-9]/g, '');
  if (!id) return { status: 'pending', invoice_id: at.invoice_id };
  const v = await flw('GET', '/v3/transactions/' + id + '/verify');
  const d = v && v.data;
  if (!d || d.status !== 'successful') return { status: d && d.status === 'failed' ? 'failed' : 'pending', invoice_id: at.invoice_id };
  if (d.tx_ref !== at.tx_ref || String(d.currency).toUpperCase() !== at.currency || Number(d.amount) + 0.01 < Number(at.amount)) {
    await db.audit(null, 'pay.mismatch', 'invoice', at.invoice_id);
    return { status: 'mismatch', invoice_id: at.invoice_id };
  }
  await q("UPDATE pay_attempts SET status='paid', provider_id=$2 WHERE tx_ref=$1", [at.tx_ref, id]);
  const out = await db.settleInvoice(at.invoice_id, 'flutterwave', id, 'Online payment ' + at.currency + ' ' + at.amount, at.currency.toLowerCase());
  if (out.ok) {
    const i = out.invoice;
    await db.notify(await db.familyOf(i.user_id), 'payment', out.activated ? 'Payment received. Your school is open!' : 'Payment received', out.activated ? 'Thank you. You can now use your school, classes and certificates.' : `Invoice ${i.period}: thank you.`, 'student.html');
    await db.audit(null, 'invoice.pay.online', 'invoice', at.invoice_id);
  } else if (out.already && out.status !== 'paid') {
    // paid online but the invoice was cancelled meanwhile: flag it so the admin can refund
    await db.audit(null, 'pay.needs_refund', 'invoice', at.invoice_id);
  }
  return { status: 'paid', invoice_id: at.invoice_id };
}

// The student's browser comes back from the payment page and asks us to check.
r.post('/confirm', wrap(async (req, res) => {
  if (!online()) return bad(res, 'Online payment is not switched on.', 503);
  try { res.json(await settle(req.body.tx_ref, req.body.transaction_id)); }
  catch (e) { bad(res, 'Could not check the payment right now: ' + e.message, 502); }
}));

// Flutterwave tells us directly (so it works even if the student closes the page).
r.post('/webhook', wrap(async (req, res) => {
  const secret = process.env.FLW_SECRET_HASH;
  const sent = String(req.get('verif-hash') || '');
  const ok = secret && sent.length === secret.length && crypto.timingSafeEqual(Buffer.from(sent), Buffer.from(secret));
  if (!ok) return res.status(401).end();
  const d = req.body && req.body.data;
  if (req.body && req.body.event === 'charge.completed' && d && d.tx_ref) {
    try { await settle(d.tx_ref, d.id); } catch (e) { return res.status(500).end(); } // 500 makes Flutterwave retry
  }
  res.status(200).end();
}));

module.exports = r;
