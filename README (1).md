# Alpha Academy platform backend

Node + Express + PostgreSQL. Provides accounts and roles (student, teacher, admin), the admin API, Stripe payments and the AI tutor proxy.

## Set up on Render
1. **Create the database:** Render dashboard -> New -> PostgreSQL. Copy the *Internal Database URL*.
2. **Web service environment variables** (Environment tab), see `.env.example`:
   `DATABASE_URL`, `ADMIN_EMAIL`, `ADMIN_PASSWORD` (10+ characters), `FRONTEND_URL`, `ANTHROPIC_API_KEY`, and the Stripe keys when you are ready.
3. **Deploy.** On start the server creates the tables and, if no administrator exists, creates one from `ADMIN_EMAIL` / `ADMIN_PASSWORD`.
4. **Load the 61 real courses** once (Render -> Shell, or locally with `DATABASE_URL` set): `npm run seed` (the `alpha-academy` site folder must sit next to this one), or add courses in the admin dashboard.
5. Open `https://<your-site>/admin/index.html` and sign in with the admin email and password.

Render's free PostgreSQL database is for testing (it expires after 30 days on the free plan). Use a paid database before real students depend on it.

## Security notes
- Passwords are hashed with scrypt. Sessions are random tokens stored hashed in the database and expire after 30 days.
- Login is rate-limited (8 failed attempts per email and IP in 15 minutes).
- Suspending a user or changing their role signs them out everywhere.
- `/demo-enroll` is switched off unless `ALLOW_DEMO_ENROLL=true`. Checkout now uses the signed-in user's own email.
- Every admin action is written to the audit log.
- Still to do before real use: restrict CORS to your own site, add rate limiting to `/chat`, email verification and password-reset by email.

## Tests
`DATABASE_URL=... node server.js` on port 4343 with `ADMIN_EMAIL=admin@test.com ADMIN_PASSWORD='AdminPass123!'`, then `node test_api.js` (28 checks).

## Roadmap
All stages are built: admin dashboard, teacher dashboard (attendance, assignments, tests and exams, meeting links), student dashboard, parent portal, messages and notifications, report cards, certificates with a public verification page, monthly invoices with sibling discount and receipts, reports with CSV export, registration approval, class waiting lists, timetable clash check, and meeting links (paste any link, or create Zoom meetings automatically when the three ZOOM_ variables are set; Zoom automatic creation has not been tested against a real Zoom account). Online timed exams are not included: teachers type in test and exam scores, and lesson quizzes are automatic.


Schools: english, french, arabic, it. Stripe price IDs: PRICE_ID_ENGLISH, PRICE_ID_FRENCH, PRICE_ID_ARABIC, PRICE_ID_IT.
