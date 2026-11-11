import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_DB = path.join(ROOT, 'data', 'icrs.db');

// Data layer of the 3-tier architecture. The four ERD entities (USER, CLASSROOM, SCHEDULE,
// RESERVATION) plus the supporting tables the use cases need (courses, enrollments,
// notifications, sessions).
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('student', 'instructor', 'admin')),
  email         TEXT,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

CREATE TABLE IF NOT EXISTS classrooms (
  id                INTEGER PRIMARY KEY,
  room_no           TEXT NOT NULL UNIQUE COLLATE NOCASE,
  building          TEXT NOT NULL,
  name_ar           TEXT NOT NULL,
  name_en           TEXT NOT NULL,
  type              TEXT NOT NULL CHECK (type IN ('classroom', 'lab', 'grad_lab', 'research_lab')),
  capacity          INTEGER NOT NULL CHECK (capacity > 0),
  maintenance       INTEGER NOT NULL DEFAULT 0,
  maintenance_note  TEXT,
  maintenance_until TEXT
);

CREATE TABLE IF NOT EXISTS courses (
  code    TEXT PRIMARY KEY,
  name    TEXT NOT NULL,
  level   INTEGER,
  credits INTEGER,
  kind    TEXT,
  track   TEXT
);

CREATE TABLE IF NOT EXISTS schedules (
  id              INTEGER PRIMARY KEY,
  classroom_id    INTEGER NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
  course_code     TEXT NOT NULL,
  section         TEXT NOT NULL DEFAULT 'A',
  activity        TEXT CHECK (activity IN ('theory', 'lab')),
  group_no        TEXT,
  instructor_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  instructor_name TEXT,
  day_of_week     INTEGER NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
  start_time      TEXT NOT NULL,
  end_time        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_schedules_day ON schedules(day_of_week, classroom_id);

CREATE TABLE IF NOT EXISTS enrollments (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_code TEXT NOT NULL,
  section     TEXT NOT NULL DEFAULT 'A',
  PRIMARY KEY (user_id, course_code)
);

CREATE TABLE IF NOT EXISTS reservations (
  id           INTEGER PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  classroom_id INTEGER NOT NULL REFERENCES classrooms(id) ON DELETE CASCADE,
  date         TEXT NOT NULL,
  start_time   TEXT NOT NULL,
  end_time     TEXT NOT NULL,
  purpose      TEXT NOT NULL,
  attendees    INTEGER,
  status       TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  admin_note   TEXT,
  decided_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at   TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
CREATE INDEX IF NOT EXISTS idx_reservations_date ON reservations(date, classroom_id);

-- Sign-ups waiting for their email code (the account is created once the code is right).
CREATE TABLE IF NOT EXISTS signups (
  email         TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('student', 'instructor')),
  password_hash TEXT NOT NULL,
  code_hash     TEXT NOT NULL DEFAULT '',
  expires_at    INTEGER NOT NULL DEFAULT 0,
  attempts      INTEGER NOT NULL DEFAULT 0,
  sent_at       INTEGER NOT NULL DEFAULT 0,
  sends         INTEGER NOT NULL DEFAULT 0,
  first_sent_at INTEGER NOT NULL DEFAULT 0
);

-- "Forgot my password": a 4-digit code sent to the account's email. user_id is NULL when no account has
-- that email (nothing is sent then, but the answer looks the same, so nobody can test which emails exist).
CREATE TABLE IF NOT EXISTS password_resets (
  email         TEXT PRIMARY KEY,
  user_id       INTEGER REFERENCES users(id) ON DELETE CASCADE,
  code_hash     TEXT NOT NULL DEFAULT '',
  expires_at    INTEGER NOT NULL DEFAULT 0,
  attempts      INTEGER NOT NULL DEFAULT 0,
  sent_at       INTEGER NOT NULL DEFAULT 0,
  sends         INTEGER NOT NULL DEFAULT 0,
  first_sent_at INTEGER NOT NULL DEFAULT 0
);

-- Every code email asked for (sign-up and password reset), to cap them per address and per day so the
-- sending Gmail account is never used to flood people.
CREATE TABLE IF NOT EXISTS mail_log (
  id        INTEGER PRIMARY KEY,
  ip        TEXT NOT NULL,
  kind      TEXT NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 1,
  at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mail_log_at ON mail_log(at);

-- Wrong codes typed for an email (sign-up or password reset), to cap them per day: with 5 tries per code and
-- new codes every few minutes, a 4-digit code could otherwise be guessed in a day.
CREATE TABLE IF NOT EXISTS code_failures (
  email TEXT NOT NULL,
  at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_code_failures ON code_failures(email, at);

-- Requests the administrator cleaned up: kept for two hours (restore) and then deleted for good.
-- data is the reservation row as JSON; seq gives the order of deletion ("restore the last one").
CREATE TABLE IF NOT EXISTS reservations_trash (
  seq            INTEGER PRIMARY KEY,
  reservation_id INTEGER NOT NULL UNIQUE,
  data           TEXT NOT NULL,
  deleted_at     TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  deleted_by     INTEGER
);

CREATE TABLE IF NOT EXISTS notifications (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  data       TEXT NOT NULL,
  is_read    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
`;

export function openDb(file = DEFAULT_DB) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  // Databases created before theory/lab support get the new columns.
  const cols = new Set(db.prepare('PRAGMA table_info(schedules)').all().map(c => c.name));
  if (!cols.has('activity')) db.exec("ALTER TABLE schedules ADD COLUMN activity TEXT CHECK (activity IN ('theory', 'lab'))");
  if (!cols.has('group_no')) db.exec('ALTER TABLE schedules ADD COLUMN group_no TEXT');
  return db;
}

export function deleteDb(file = DEFAULT_DB) {
  for (const f of [file, `${file}-journal`, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true });
}

export function transaction(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
