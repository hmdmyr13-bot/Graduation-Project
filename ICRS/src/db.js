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
