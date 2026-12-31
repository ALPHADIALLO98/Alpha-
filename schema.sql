-- Alpha Learning Academy: platform schema (safe to run repeatedly)
CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'student' CHECK (role IN ('student','teacher','admin')),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  phone         TEXT,
  must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login    TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

CREATE TABLE IF NOT EXISTS schools (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  monthly_price_cents INTEGER NOT NULL DEFAULT 1900,
  currency            TEXT NOT NULL DEFAULT 'usd',
  active              BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS courses (
  id          SERIAL PRIMARY KEY,
  school_id   TEXT NOT NULL REFERENCES schools(id),
  track       TEXT NOT NULL,
  slug        TEXT NOT NULL,
  title       TEXT NOT NULL,
  level       TEXT,
  description TEXT,
  lessons     INTEGER NOT NULL DEFAULT 0,
  path        TEXT,
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (school_id, track, slug)
);
-- a student's access to a whole school (matches the per-school subscription)
CREATE TABLE IF NOT EXISTS enrollments (
  id         SERIAL PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  school_id  TEXT NOT NULL REFERENCES schools(id),
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled','expired')),
  source     TEXT NOT NULL DEFAULT 'admin',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, school_id)
);
-- a live class group (cohort) taught by one teacher
CREATE TABLE IF NOT EXISTS classes (
  id         SERIAL PRIMARY KEY,
  course_id  INTEGER NOT NULL REFERENCES courses(id),
  title      TEXT NOT NULL,
  teacher_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  capacity   INTEGER NOT NULL DEFAULT 30 CHECK (capacity > 0),
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','archived')),
  notes      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS class_students (
  class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (class_id, user_id)
);
-- one live meeting (Zoom fields are filled by the Zoom integration stage)
CREATE TABLE IF NOT EXISTS class_sessions (
  id           SERIAL PRIMARY KEY,
  class_id     INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  topic        TEXT NOT NULL,
  starts_at    TIMESTAMPTZ NOT NULL,
  duration_min INTEGER NOT NULL DEFAULT 60 CHECK (duration_min BETWEEN 5 AND 480),
  status       TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','live','completed','cancelled')),
  zoom_meeting_id TEXT,
  zoom_passcode   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_time_idx ON class_sessions(starts_at);
CREATE TABLE IF NOT EXISTS attendance (
  session_id INTEGER NOT NULL REFERENCES class_sessions(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status     TEXT NOT NULL CHECK (status IN ('present','absent','late','excused')),
  marked_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, user_id)
);
CREATE TABLE IF NOT EXISTS payments (
  id           SERIAL PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  school_id    TEXT REFERENCES schools(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  currency     TEXT NOT NULL DEFAULT 'usd',
  status       TEXT NOT NULL DEFAULT 'paid' CHECK (status IN ('paid','pending','failed','refunded')),
  provider     TEXT NOT NULL DEFAULT 'manual',
  provider_ref TEXT,
  note         TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS announcements (
  id         SERIAL PRIMARY KEY,
  author_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  audience   TEXT NOT NULL DEFAULT 'all' CHECK (audience IN ('all','students','teachers')),
  school_id  TEXT REFERENCES schools(id),
  pinned     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS audit_log (
  id         SERIAL PRIMARY KEY,
  actor_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action     TEXT NOT NULL,
  entity     TEXT,
  entity_id  TEXT,
  detail     JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---- Stage 2: parents, progress, settings (safe to run repeatedly) ----
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname='users_role_check') THEN
    ALTER TABLE users DROP CONSTRAINT users_role_check;
  END IF;
  ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('student','teacher','admin','parent'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname='announcements_audience_check') THEN
    ALTER TABLE announcements DROP CONSTRAINT announcements_audience_check;
  END IF;
  ALTER TABLE announcements ADD CONSTRAINT announcements_audience_check CHECK (audience IN ('all','students','teachers','parents'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- one row per lesson a student has opened; completed = the lesson quiz was answered
CREATE TABLE IF NOT EXISTS lesson_progress (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  school_id  TEXT NOT NULL REFERENCES schools(id),
  track      TEXT NOT NULL,
  course     TEXT NOT NULL,
  lesson     TEXT NOT NULL,
  completed  BOOLEAN NOT NULL DEFAULT FALSE,
  correct    BOOLEAN,
  attempts   INTEGER NOT NULL DEFAULT 0,
  first_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, school_id, track, course, lesson)
);
CREATE INDEX IF NOT EXISTS lesson_progress_user_idx ON lesson_progress(user_id, updated_at DESC);

-- which parent can see which student
CREATE TABLE IF NOT EXISTS parent_links (
  parent_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  relation   TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (parent_id, student_id)
);
-- teacher / admin comments that parents can read
CREATE TABLE IF NOT EXISTS progress_notes (
  id         SERIAL PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  author_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  body       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS progress_notes_student_idx ON progress_notes(student_id, created_at DESC);
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ---- Stage 3: assignments and grading ----
CREATE TABLE IF NOT EXISTS assignments (
  id           SERIAL PRIMARY KEY,
  class_id     INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  title        TEXT NOT NULL,
  instructions TEXT,
  due_at       TIMESTAMPTZ,
  max_points   INTEGER NOT NULL DEFAULT 100 CHECK (max_points BETWEEN 1 AND 1000),
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS assignments_class_idx ON assignments(class_id, due_at);
CREATE TABLE IF NOT EXISTS submissions (
  assignment_id INTEGER NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body          TEXT NOT NULL,
  submitted_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  points        INTEGER,
  feedback      TEXT,
  graded_at     TIMESTAMPTZ,
  graded_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (assignment_id, user_id)
);

-- ---- Stage 4: messages, notifications, exams, certificates, invoices, waiting lists, meeting links ----
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname='users_status_check') THEN
    ALTER TABLE users DROP CONSTRAINT users_status_check;
  END IF;
  ALTER TABLE users ADD CONSTRAINT users_status_check CHECK (status IN ('active','suspended','pending'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE IF NOT EXISTS messages (
  id           SERIAL PRIMARY KEY,
  sender_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body         TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS messages_pair_idx ON messages(sender_id, recipient_id, created_at DESC);
CREATE INDEX IF NOT EXISTS messages_inbox_idx ON messages(recipient_id, read_at);
CREATE TABLE IF NOT EXISTS notifications (
  id         SERIAL PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT,
  link       TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications(user_id, read_at, created_at DESC);
CREATE TABLE IF NOT EXISTS exams (
  id         SERIAL PRIMARY KEY,
  class_id   INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'test' CHECK (kind IN ('test','exam')),
  held_on    DATE,
  max_points INTEGER NOT NULL DEFAULT 100 CHECK (max_points BETWEEN 1 AND 1000),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS exam_results (
  exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  points  INTEGER NOT NULL CHECK (points >= 0),
  remarks TEXT,
  PRIMARY KEY (exam_id, user_id)
);
CREATE TABLE IF NOT EXISTS certificates (
  id        SERIAL PRIMARY KEY,
  code      TEXT NOT NULL UNIQUE,
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  issued_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (user_id, course_id)
);
CREATE TABLE IF NOT EXISTS invoices (
  id               SERIAL PRIMARY KEY,
  user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  school_id        TEXT NOT NULL REFERENCES schools(id),
  period           TEXT NOT NULL,
  amount_cents     INTEGER NOT NULL CHECK (amount_cents >= 0),
  discount_percent INTEGER NOT NULL DEFAULT 0 CHECK (discount_percent BETWEEN 0 AND 100),
  status           TEXT NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid','paid','void')),
  due_on           DATE,
  paid_at          TIMESTAMPTZ,
  payment_id       INTEGER REFERENCES payments(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, school_id, period)
);
CREATE TABLE IF NOT EXISTS waitlist (
  class_id   INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (class_id, user_id)
);
ALTER TABLE class_sessions ADD COLUMN IF NOT EXISTS join_url  TEXT;
ALTER TABLE class_sessions ADD COLUMN IF NOT EXISTS start_url TEXT;
-- Stage 6: students request a school and pay manually; the enrolment waits as 'pending'
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname='enrollments_status_check') THEN
    ALTER TABLE enrollments DROP CONSTRAINT enrollments_status_check;
  END IF;
  ALTER TABLE enrollments ADD CONSTRAINT enrollments_status_check CHECK (status IN ('active','pending','cancelled','expired'));
EXCEPTION WHEN others THEN NULL; END $$;
INSERT INTO settings (key, value) VALUES ('academy_whatsapp', '224626669434') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('academy_email', 'alphalearningacademyy@gmail.com') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('payment_instructions', 'To activate your school, send the monthly fee and then message the academy on WhatsApp with your name and the school. We confirm your payment and open your school the same day.') ON CONFLICT (key) DO NOTHING;

-- Stage 5: teacher pay, session confirmation, automatic join links
ALTER TABLE users ADD COLUMN IF NOT EXISTS hourly_rate_cents INTEGER CHECK (hourly_rate_cents IS NULL OR hourly_rate_cents >= 0);
ALTER TABLE class_sessions ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;
ALTER TABLE class_sessions ADD COLUMN IF NOT EXISTS confirmed_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE class_sessions ADD COLUMN IF NOT EXISTS zoom_meeting_id TEXT;
ALTER TABLE class_sessions ADD COLUMN IF NOT EXISTS zoom_passcode TEXT;
CREATE TABLE IF NOT EXISTS payroll_payments (
  id            SERIAL PRIMARY KEY,
  teacher_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period        TEXT NOT NULL CHECK (period ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  minutes       INTEGER NOT NULL CHECK (minutes >= 0),
  rate_cents    INTEGER NOT NULL CHECK (rate_cents >= 0),
  amount_cents  INTEGER NOT NULL CHECK (amount_cents >= 0),
  note          TEXT,
  paid_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  paid_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (teacher_id, period)
);
UPDATE class_sessions SET join_url = 'https://meet.jit.si/ALA-' || substr(md5(random()::text || id::text), 1, 12)
  WHERE join_url IS NULL AND status IN ('scheduled','live') AND starts_at > now() - interval '1 day';
INSERT INTO schools (id, name, monthly_price_cents) VALUES
 ('english','English Language',1900),('french','French Language',1900),('arabic','Arabic & Islamic Studies',1900),('it','IT School',1900)
ON CONFLICT (id) DO NOTHING;

-- Stage 7: online payments (Flutterwave): every checkout attempt is recorded
CREATE TABLE IF NOT EXISTS pay_attempts (
  tx_ref      TEXT PRIMARY KEY,
  invoice_id  INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  currency    TEXT NOT NULL,
  amount      NUMERIC(14,2) NOT NULL,
  status      TEXT NOT NULL DEFAULT 'started' CHECK (status IN ('started','paid','failed')),
  provider_id TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pay_attempts_invoice_idx ON pay_attempts (invoice_id);
INSERT INTO settings (key, value) VALUES ('pay_rates', '') ON CONFLICT (key) DO NOTHING;

-- Stage 8: administrator levels (one owner, hired admins with presets)
ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_level TEXT;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname='users_admin_level_check') THEN
    ALTER TABLE users DROP CONSTRAINT users_admin_level_check;
  END IF;
  ALTER TABLE users ADD CONSTRAINT users_admin_level_check CHECK (admin_level IS NULL OR admin_level IN ('owner','full','finance','academic','support'));
END $$;
UPDATE users SET admin_level='owner'
  WHERE role='admin' AND admin_level IS NULL
    AND id=(SELECT min(id) FROM users WHERE role='admin')
    AND NOT EXISTS (SELECT 1 FROM users WHERE admin_level='owner');
UPDATE users SET admin_level='full' WHERE role='admin' AND admin_level IS NULL;
UPDATE users SET admin_level=NULL WHERE role<>'admin' AND admin_level IS NOT NULL;

-- ---- Stage 11: "Teach with us" applications ----
CREATE TABLE IF NOT EXISTS teacher_applications (
  id            SERIAL PRIMARY KEY,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL,
  phone         TEXT,
  country       TEXT,
  schools       TEXT[] NOT NULL DEFAULT '{}',
  languages     TEXT,
  experience    TEXT,
  qualifications TEXT,
  availability  TEXT,
  intro         TEXT,
  cv_link       TEXT,
  status        TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','shortlisted','interview','rejected','hired')),
  notes         TEXT,
  reviewed_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at   TIMESTAMPTZ,
  user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS teacher_apps_status_idx ON teacher_applications(status, created_at DESC);

-- ---- Stage 12: staff shifts, timesheets, no-show alerts ----
ALTER TABLE class_sessions ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;
ALTER TABLE class_sessions ADD COLUMN IF NOT EXISTS noshow_alerted_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS shifts (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  starts_at   TIMESTAMPTZ NOT NULL,
  ends_at     TIMESTAMPTZ NOT NULL,
  notes       TEXT,
  status      TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','cancelled')),
  clock_in    TIMESTAMPTZ,
  clock_out   TIMESTAMPTZ,
  approved_at TIMESTAMPTZ,
  approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  approved_minutes INTEGER,
  noshow_alerted_at TIMESTAMPTZ,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS shifts_user_idx ON shifts(user_id, starts_at);
CREATE INDEX IF NOT EXISTS shifts_time_idx ON shifts(starts_at);

-- ---- Stage 13: staff tasks ----
CREATE TABLE IF NOT EXISTS tasks (
  id          SERIAL PRIMARY KEY,
  title       TEXT NOT NULL,
  details     TEXT,
  assignee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  priority    TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high')),
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','done')),
  due_at      TIMESTAMPTZ,
  done_at     TIMESTAMPTZ,
  done_note   TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tasks_assignee_idx ON tasks(assignee_id, status, due_at);

-- ---- Stage 14: quality audits ----
CREATE TABLE IF NOT EXISTS quality_criteria (
  id         SERIAL PRIMARY KEY,
  label      TEXT NOT NULL,
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  sort       INTEGER NOT NULL DEFAULT 0
);
INSERT INTO quality_criteria (label, sort)
SELECT x.label, x.sort FROM (VALUES
  ('Started and ended on time', 1), ('Clear lesson plan and objectives', 2), ('Students were engaged and spoke or answered', 3),
  ('Clear explanations and good examples', 4), ('Professional manner and respectful tone', 5), ('Good use of time and materials', 6)
) AS x(label, sort) WHERE NOT EXISTS (SELECT 1 FROM quality_criteria);
CREATE TABLE IF NOT EXISTS quality_audits (
  id          SERIAL PRIMARY KEY,
  teacher_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id  INTEGER REFERENCES class_sessions(id) ON DELETE SET NULL,
  audited_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  scores      JSONB NOT NULL,
  score_pct   INTEGER NOT NULL CHECK (score_pct BETWEEN 0 AND 100),
  comments    TEXT,
  task_id     INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS quality_audits_teacher_idx ON quality_audits(teacher_id, created_at DESC);

-- ---- Stage 15: class recordings ----
ALTER TABLE class_sessions ADD COLUMN IF NOT EXISTS recording_url TEXT;
ALTER TABLE class_sessions ADD COLUMN IF NOT EXISTS recording_added_at TIMESTAMPTZ;

-- ---- Stage 16: website editor (banner, public team) ----
INSERT INTO settings (key, value) VALUES ('site_banner_on', '0') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('site_banner_text', '') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('site_banner_link', '') ON CONFLICT (key) DO NOTHING;
CREATE TABLE IF NOT EXISTS site_team (
  id         SERIAL PRIMARY KEY,
  name       TEXT NOT NULL,
  title      TEXT,
  bio        TEXT,
  school_id  TEXT,
  visible    BOOLEAN NOT NULL DEFAULT TRUE,
  sort       INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
