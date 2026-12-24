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
INSERT INTO schools (id, name, monthly_price_cents) VALUES
 ('english','English Language',1900),('french','French Language',1900),('arabic','Arabic & Islamic Studies',1900),('it','IT School',1900)
ON CONFLICT (id) DO NOTHING;
