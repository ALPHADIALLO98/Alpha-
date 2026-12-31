// Alpha Learning Academy — Payments Backend
// Handles à la carte, per-school Stripe subscriptions.
//
// This is a real, runnable server — deploy it (Render, Railway, Fly.io, a VPS, etc.)
// and it will actually create Stripe Checkout sessions and confirm real payments.
// It CANNOT run inside the browser artifact — Stripe's secret key must never be
// client-side code, which is why this lives here as its own deployable service.

const express = require('express');
const Stripe = require('stripe');
require('dotenv').config();
const db = require('./db');

const stripe = process.env.STRIPE_SECRET_KEY ? Stripe(process.env.STRIPE_SECRET_KEY) : null;
const { wrap, requireAuth, limited, noteFail, clearFails } = require('./auth');
const app = express();

// ---- Your real school pricing lives here (Stripe Price IDs, not raw numbers) ----
// Create these in the Stripe Dashboard -> Product catalog -> Add a recurring
// monthly price for each school, then paste the price IDs below.
const SCHOOL_PRICES = {
  english: process.env.PRICE_ID_ENGLISH, // e.g. price_1Nabc...
  french:  process.env.PRICE_ID_FRENCH,
  arabic:  process.env.PRICE_ID_ARABIC,
  it:      process.env.PRICE_ID_IT,
};

const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3000';

// --- IMPORTANT: the webhook route needs the raw body, so it's registered
// BEFORE the json() body-parser, and only json() applies to everything else.
app.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const { email, school } = session.metadata || {};
    try {
      const u = await db.getUserByEmail(email);
      if (!u) throw new Error('No account for ' + email);
      await db.addEnrollment(u.id, school, 'stripe');
      await db.q(`INSERT INTO payments (user_id,school_id,amount_cents,currency,status,provider,provider_ref)
                  VALUES ($1,$2,$3,$4,'paid','stripe',$5)`,
        [u.id, school, session.amount_total || 0, session.currency || 'usd', session.id]);
      console.log(`Payment confirmed: granted "${school}" access to ${email}`);
    } catch (err) {
      console.error('Failed to grant enrollment:', err.message);
    }
  }

  if (event.type === 'customer.subscription.deleted') {
    const sub = event.data.object;
    console.log(`⚠️ Subscription cancelled: ${sub.id}`);
    // Note: to revoke the right school here, store the school + email as
    // subscription metadata at checkout time, then look it up and call
    // db.removeEnrollment(email, school) — left as a next step.
  }

  res.json({ received: true });
});

app.use(express.json());
app.use(require('cors')());

const emailOk = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(e || ''));

// ---- Accounts: signup (public signups are always students) ----
app.post('/signup', wrap(async (req, res) => {
  const { name, email, password, enrollments } = req.body;
  const phone = String(req.body.phone || '').replace(/[\s()+-]/g, '');
  if (!name || !email || !password) return res.status(400).json({ error: 'Name, email, and password are required.' });
  if (!emailOk(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (String(password).length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  if (!/^\d{8,15}$/.test(phone)) return res.status(400).json({ error: 'Enter your WhatsApp number with the country code, digits only. Example: 233241234567' });
  try {
    const needApproval = (await db.setting('require_approval', 'false')) === 'true';
    const user = await db.createUser({ name, email, password, phone, role: 'student', status: needApproval ? 'pending' : 'active' });
    const wanted = [...new Set(Array.isArray(enrollments) ? enrollments.map(String) : [])].slice(0, 6);
    const requested = [];
    for (const sid of wanted) { try { requested.push(await db.requestSchool(user.id, sid)); } catch (e) { /* ignore unknown school ids */ } }
    if (requested.length) {
      const admins = (await db.q("SELECT id FROM users WHERE role='admin' AND status='active'")).rows.map(r => r.id);
      await db.notify(admins, 'registration', 'New student waiting to pay', `${user.name} (${user.email}) asked for: ${requested.map(x => x.school).join(', ')}.`, 'admin/index.html#invoices');
    }
    if (needApproval) {
      const admins = (await db.q("SELECT id FROM users WHERE role='admin' AND status='active'")).rows.map(r => r.id);
      await db.notify(admins, 'registration', 'New registration waiting', `${user.name} (${user.email}) is waiting for approval.`, 'admin/index.html#approvals');
      return res.json({ pending: true, message: 'Thank you! Your registration is waiting for approval by the academy. We will contact you soon.' });
    }
    const token = await db.createSession(user.id);
    res.json({ user: await db.toPublicUser(user, token) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}));

// ---- Accounts: login ----
app.post('/login', wrap(async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email and password are required.' });
  const key = db.norm(email) + '|' + req.ip;
  if (limited(key)) return res.status(429).json({ error: 'Too many attempts. Please wait 15 minutes and try again.' });
  const u0 = await db.getUserByEmail(email);
  if (u0 && u0.status === 'pending' && db.checkPassword(String(password), u0.password_hash))
    return res.status(403).json({ error: 'Your registration is waiting for approval by the academy. We will contact you soon.' });
  const user = await db.verifyLogin(email, password);
  if (!user) { noteFail(key); return res.status(401).json({ error: 'Incorrect email or password.' }); }
  clearFails(key);
  const token = await db.createSession(user.id);
  res.json({ user: await db.toPublicUser(user, token) });
}));

// ---- Accounts: restore session from a stored token ----
app.post('/me', requireAuth, wrap(async (req, res) => {
  res.json({ user: await db.toPublicUser(req.user, req.token) });
}));
app.post('/logout', requireAuth, wrap(async (req, res) => { await db.destroySession(req.token); res.json({ ok: true }); }));
app.post('/change-password', requireAuth, wrap(async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!db.checkPassword(String(currentPassword || ''), req.user.password_hash)) return res.status(400).json({ error: 'Your current password is not correct.' });
  if (String(newPassword || '').length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  await db.q('UPDATE users SET password_hash=$1, must_change_password=FALSE WHERE id=$2', [db.hashPassword(newPassword), req.user.id]);
  await db.destroyUserSessions(req.user.id);
  const token = await db.createSession(req.user.id);
  res.json({ ok: true, sessionToken: token });
}));

// ---- Demo-only: grant a school without a real Stripe charge ----
// Disabled unless ALLOW_DEMO_ENROLL=true, and only for the signed-in user's own account.
app.post('/demo-enroll', requireAuth, wrap(async (req, res) => {
  if (process.env.ALLOW_DEMO_ENROLL !== 'true') return res.status(403).json({ error: 'Demo enrolment is turned off.' });
  const { school } = req.body;
  if (!(await db.q('SELECT 1 FROM schools WHERE id=$1 AND active', [school])).rowCount) return res.status(400).json({ error: 'Unknown school.' });
  await db.addEnrollment(req.user.id, school, 'demo');
  res.json({ user: await db.toPublicUser(req.user, req.token) });
}));

// ---- Platform API ----
app.use('/api/admin', require('./routes/admin'));
app.use('/api/me', require('./routes/me'));
app.use('/api/teacher', require('./routes/teacher'));
app.use('/api/staff', require('./routes/staff'));
app.use('/api/messages', require('./routes/messages'));
app.use('/api', require('./routes/public'));
app.use('/api/records', require('./routes/records'));
app.use('/api/pay', require('./routes/pay'));
app.get('/health', (req, res) => res.json({ ok: true }));

// ---- Create a Checkout Session for one school ----
app.post('/create-checkout-session', requireAuth, async (req, res) => {
  const { school } = req.body;
  const email = req.user.email;
  if (!stripe) return res.status(503).json({ error: 'Payments are not configured yet.' });

  const priceId = SCHOOL_PRICES[school];
  if (!priceId) {
    return res.status(400).json({ error: 'Unknown school: ' + school });
  }

  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      payment_method_types: ['card'],
      customer_email: email,
      line_items: [{ price: priceId, quantity: 1 }],
      metadata: { email, school },
      success_url: `${FRONTEND_URL}/auth.html?checkout=success&school=${school}`,
      cancel_url: `${FRONTEND_URL}/auth.html?checkout=cancelled`,
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ---- AI Tutor: proxy chat requests to Claude, keeping the API key server-side ----
// This is the ONLY safe way to call Anthropic's API from a browser-based tutor —
// the API key must never be embedded in client-side code.
app.post('/chat', async (req, res) => {
  const { system, messages } = req.body;

  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(500).json({ error: 'AI Tutor is not configured yet — ANTHROPIC_API_KEY is missing on the server.' });
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages array is required.' });
  }

  try {
    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 1000,
        system: system || undefined,
        messages,
      }),
    });

    const data = await anthropicRes.json();
    if (!anthropicRes.ok) {
      console.error('Anthropic API error:', data);
      return res.status(anthropicRes.status).json({ error: data.error?.message || 'AI Tutor request failed.' });
    }

    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not reach the AI Tutor service.' });
  }
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

const PORT = process.env.PORT || 4242;
db.migrate()
  .then(() => db.ensureAdmin())
  .then((r) => {
    if (r === 'no-admin-configured') console.warn('No administrator exists. Set ADMIN_EMAIL and ADMIN_PASSWORD (10+ characters) and restart.');
    require('./noshow').start();
    app.listen(PORT, () => console.log(`Alpha Academy backend running on port ${PORT}`));
  })
  .catch((e) => { console.error('Startup failed:', e.message); process.exit(1); });

module.exports = app;
