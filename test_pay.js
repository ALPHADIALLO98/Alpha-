// Tests online payment against a FAKE Flutterwave server (no real money, no real keys).
const http = require('http');
const BASE = 'http://localhost:4343';
let fails = 0; const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails++; };
const call = async (m, p, b, t, h = {}) => { const r = await fetch(BASE + p, { method: m, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}), ...h }, body: b ? JSON.stringify(b) : undefined }); let d = {}; try { d = await r.json(); } catch (e) {} return { s: r.status, d }; };

// fake Flutterwave
const txs = {}; let nextId = 1000;
const fake = http.createServer((req, res) => {
  let body = ''; req.on('data', c => body += c); req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.headers.authorization !== 'Bearer test_key') { res.statusCode = 401; return res.end('{"message":"bad key"}'); }
    if (req.method === 'POST' && req.url === '/v3/payments') { const b = JSON.parse(body); txs[b.tx_ref] = b; return res.end(JSON.stringify({ status: 'success', data: { link: 'https://fake.flutterwave/pay/' + b.tx_ref } })); }
    const m = req.url.match(/^\/v3\/transactions\/(\d+)\/verify/);
    if (m) { const t = Object.values(txs).find(x => x.__id == m[1]); if (!t) { res.statusCode = 404; return res.end('{"message":"no"}'); } return res.end(JSON.stringify({ status: 'success', data: { id: t.__id, status: t.__status || 'successful', tx_ref: t.tx_ref, amount: t.__paid != null ? t.__paid : t.amount, currency: t.currency } })); }
    res.statusCode = 404; res.end('{}');
  });
}).listen(4950, async () => {
  try { await run(); } catch (e) { console.log('ERROR', e); fails++; }
  console.log(fails ? fails + ' FAILED' : 'ALL PAY TESTS PASSED'); fake.close(); process.exit(fails ? 1 : 0);
});
const pay = (tx_ref, status = 'successful', paid) => { const t = txs[tx_ref]; t.__id = t.__id || nextId++; t.__status = status; if (paid != null) t.__paid = paid; return t.__id; };

async function run() {
  const adm = (await call('POST', '/login', { email: 'admin@test.com', password: 'AdminPass123!' })).d.user.sessionToken;
  const mail = 'payer' + Date.now() + '@test.com';
  const su = await call('POST', '/signup', { name: 'Payer One', email: mail, phone: '233241234567', password: 'Passw0rd!!', enrollments: ['english'] });
  const tok = (su.d.user || {}).sessionToken || (await call('POST', '/login', { email: mail, password: 'Passw0rd!!' })).d.user.sessionToken;
  const me = (await call('POST', '/me', {}, tok)).d.user;
  const pend = me.pendingSchools[0];
  ok(pend && pend.invoice_id, 'new student has a pending invoice');
  const inv = pend.invoice_id;

  ok((await call('POST', '/api/pay/webhook', {}, null, { 'verif-hash': 'wrong' })).s === 401, 'webhook refused with wrong secret');
  ok((await call('PUT', '/api/admin/settings', { pay_rates: 'GHS=15.5, XOF=600' }, adm)).s === 200, 'admin saves local rates');
  ok((await call('PUT', '/api/admin/settings', { pay_rates: 'nonsense' }, adm)).s === 400, 'bad rates rejected');
  const opt = (await call('GET', '/api/pay/options')).d;
  ok(opt.online && opt.currencies.map(c => c.code).join() === 'USD,GHS,XOF', 'options: online, USD + GHS + XOF');
  ok((await call('GET', '/api/admin/settings', null, adm)).d.payOnline === true, 'admin sees online payment connected');
  ok((await call('POST', '/me', {}, tok)).d.user.payment.online === true, 'student payment info says online');

  // someone else cannot pay my invoice
  const other = (await call('POST', '/signup', { name: 'Other', phone: '233241234568', email: 'o' + Date.now() + '@test.com', password: 'Passw0rd!!', enrollments: ['french'] })).d.user.sessionToken;
  ok((await call('POST', '/api/pay/checkout', { invoice_id: inv, currency: 'USD' }, other)).s === 403, 'another student cannot pay my invoice');
  ok((await call('POST', '/api/pay/checkout', { invoice_id: inv, currency: 'EUR' }, tok)).s === 400, 'unknown currency refused');

  // checkout in Ghana cedis
  const co = await call('POST', '/api/pay/checkout', { invoice_id: inv, currency: 'GHS' }, tok);
  ok(co.s === 200 && co.d.link.startsWith('https://fake.flutterwave/pay/ALA-'), 'checkout returns a payment link');
  const ref = co.d.link.split('/').pop();
  const sent = txs[ref];
  ok(sent.currency === 'GHS' && sent.amount === Math.ceil(pend.amount_cents / 100 * 15.5), 'amount converted to cedis: ' + sent.amount);
  ok(sent.redirect_url === 'https://site.test/invoice.html?id=' + inv && sent.customer.email === mail, 'redirect url and customer set');

  // not paid yet
  let id = pay(ref, 'pending');
  ok((await call('POST', '/api/pay/confirm', { tx_ref: ref, transaction_id: id })).d.status === 'pending', 'unpaid payment stays pending');
  ok((await call('POST', '/api/pay/confirm', { tx_ref: 'ALA-0-nope', transaction_id: 1 })).d.status === 'unknown', 'unknown reference ignored');
  // underpaid
  id = pay(ref, 'successful', sent.amount - 20);
  ok((await call('POST', '/api/pay/confirm', { tx_ref: ref, transaction_id: id })).d.status === 'mismatch', 'underpayment is NOT accepted');
  ok((await call('POST', '/me', {}, tok)).d.user.pendingSchools.length === 1, 'school still pending after underpayment');
  const countFlw = async () => JSON.stringify((await call('GET', '/api/admin/payments', null, adm)).d).split('flutterwave').length - 1;
  const before = await countFlw();
  // real success through the webhook
  id = pay(ref, 'successful', sent.amount);
  const wh = await call('POST', '/api/pay/webhook', { event: 'charge.completed', data: { id, tx_ref: ref, status: 'successful' } }, null, { 'verif-hash': 'hash123' });
  ok(wh.s === 200, 'webhook accepted');
  const me2 = (await call('POST', '/me', {}, tok)).d.user;
  ok(me2.pendingSchools.length === 0 && JSON.stringify(me2.enrollments).includes('english'), 'school is now open after online payment');
  const invs = (await call('GET', '/api/admin/invoices?status=paid', null, adm)).d;
  ok(JSON.stringify(invs).includes('"id":' + inv), 'invoice marked paid');
  const pays = await call('GET', '/api/admin/payments', null, adm);
  ok(JSON.stringify(pays.d).includes('flutterwave'), 'payment recorded with provider flutterwave');
  // second time (browser confirm after webhook) is harmless
  const again = await call('POST', '/api/pay/confirm', { tx_ref: ref, transaction_id: id });
  ok(again.d.status === 'paid', 'confirm after webhook says paid, no duplicate');
  ok((await countFlw()) === before + 1, 'exactly one new payment row');
  ok((await call('POST', '/api/pay/checkout', { invoice_id: inv, currency: 'USD' }, tok)).s === 400, 'paid invoice cannot be paid again');
  const nt = (await call('GET', '/api/messages/notifications', null, tok)).d;
  ok(JSON.stringify(nt).includes('Payment received'), 'student got a payment notification');

}
