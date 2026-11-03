// End-to-end API tests on a throwaway database: npm test
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { openDb, deleteDb } from '../src/db.js';
import { seed } from '../src/seed.js';
import { createApp } from '../src/app.js';
import { today, addDays, dayOfWeek, WEEKEND } from '../src/time.js';

const file = path.join(os.tmpdir(), `icrs-test-${process.pid}.db`);
let db;
let server;
let base;

before(async () => {
  deleteDb(file);
  db = openDb(file);
  seed(db, { log: () => {}, writeSample: false });
  server = createApp(db);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  db.close();
  deleteDb(file);
});

async function call(cookie, method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, data: type.includes('json') ? await res.json() : await res.text(), headers: res.headers };
}

async function login(username, password = '123456') {
  const res = await call(null, 'POST', '/api/login', { username, password });
  assert.equal(res.status, 200, `login ${username}`);
  return res.headers.get('set-cookie').split(';')[0];
}

// Next working day (Sun–Thu) on the given weekday, at least a day ahead.
function nextDate(weekday) {
  for (let i = 1; i < 15; i++) {
    const d = addDays(today(), i);
    if (dayOfWeek(d) === weekday) return d;
  }
  throw new Error('no date');
}

function nextWorkday(offset = 1) {
  let d = today();
  for (let n = 0; n < offset;) {
    d = addDays(d, 1);
    if (!WEEKEND.includes(dayOfWeek(d))) n++;
  }
  return d;
}

const roomId = no => db.prepare('SELECT id FROM classrooms WHERE room_no = ?').get(no).id;

test('rejects wrong passwords and anonymous requests', async () => {
  assert.equal((await call(null, 'POST', '/api/login', { username: 'admin', password: 'nope' })).status, 401);
  assert.equal((await call(null, 'GET', '/api/me')).status, 401);
});

test('students cannot use admin endpoints', async () => {
  const student = await login('student');
  assert.equal((await call(student, 'GET', '/api/admin/stats')).status, 403);
});

test('search ranks free rooms and excludes rooms that are too small', async () => {
  const student = await login('student');
  const date = nextWorkday(2);
  const { status, data } = await call(student, 'GET', `/api/search?date=${date}&start=16:00&end=17:00&attendees=45`);
  assert.equal(status, 200);
  assert.ok(data.available.length > 0);
  assert.ok(data.available.every(r => r.capacity >= 45));
  assert.ok(data.tooSmall > 0);
  const scores = data.available.map(r => r.score);
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a));
});

test('booking over a scheduled lecture is a conflict with alternatives', async () => {
  const instructor = await login('instructor');
  const lecture = db.prepare(`SELECT s.* FROM schedules s JOIN classrooms c ON c.id = s.classroom_id
    WHERE s.day_of_week BETWEEN 0 AND 4 AND c.maintenance = 0 LIMIT 1`).get();
  const res = await call(instructor, 'POST', '/api/reservations', {
    classroom_id: lecture.classroom_id, date: nextDate(lecture.day_of_week),
    start: lecture.start_time, end: lecture.end_time, purpose: 'Clash test',
  });
  assert.equal(res.status, 409);
  assert.equal(res.data.error, 'conflict');
  assert.equal(res.data.conflicts[0].type, 'lecture');
  assert.ok(res.data.alternatives.times.length > 0);
  assert.ok(res.data.alternatives.rooms.length > 0);
});

test('instructor bookings are confirmed, student bookings wait for approval', async () => {
  const instructor = await login('instructor');
  const student = await login('student');
  const admin = await login('admin', 'admin123');
  const date = nextWorkday(3);

  const a = await call(instructor, 'POST', '/api/reservations', { classroom_id: roomId('S302'), date, start: '18:00', end: '19:00', purpose: 'Office hours' });
  assert.equal(a.status, 200);
  assert.equal(a.data.status, 'approved');

  const b = await call(student, 'POST', '/api/reservations', { classroom_id: roomId('S303'), date, start: '18:00', end: '19:00', purpose: 'Study group', attendees: 6 });
  assert.equal(b.data.status, 'pending');

  // The pending request already holds the slot.
  const c = await call(instructor, 'POST', '/api/reservations', { classroom_id: roomId('S303'), date, start: '18:30', end: '19:30', purpose: 'Overlap' });
  assert.equal(c.status, 409);

  const d = await call(admin, 'POST', `/api/admin/reservations/${b.data.id}/decision`, { decision: 'approve' });
  assert.equal(d.data.status, 'approved');
  const notes = await call(student, 'GET', '/api/notifications');
  assert.ok(notes.data.items.some(n => n.kind === 'request_approved'));

  const e = await call(student, 'POST', `/api/reservations/${b.data.id}/cancel`);
  assert.equal(e.data.status, 'cancelled');
});

test('rooms under maintenance are faulty and cannot be booked', async () => {
  const admin = await login('admin', 'admin123');
  const id = roomId('S304');
  const room = db.prepare('SELECT * FROM classrooms WHERE id = ?').get(id);
  await call(admin, 'PUT', `/api/admin/rooms/${id}`, { ...room, maintenance: true, maintenance_note: 'Broken projector' });
  const date = nextWorkday(1);
  const status = await call(admin, 'GET', `/api/rooms/status?date=${date}&time=12:00`);
  assert.equal(status.data.rooms.find(r => r.id === id).status, 'faulty');
  const res = await call(admin, 'POST', '/api/reservations', { classroom_id: id, date, start: '18:00', end: '19:00', purpose: 'Test' });
  assert.equal(res.status, 409);
  assert.equal(res.data.conflicts[0].type, 'maintenance');
});

test('rejects invalid booking windows', async () => {
  const instructor = await login('instructor');
  const id = roomId('S301');
  const cases = [
    [{ date: addDays(today(), -1), start: '10:00', end: '11:00' }, 'in_past'],
    [{ date: nextWorkday(1), start: '11:00', end: '10:00' }, 'time_order'],
    [{ date: nextWorkday(1), start: '05:00', end: '06:00' }, 'outside_hours'],
    [{ date: nextWorkday(1), start: '08:00', end: '15:00' }, 'too_long'],
  ];
  for (const [window, code] of cases) {
    const res = await call(instructor, 'POST', '/api/reservations', { classroom_id: id, purpose: 'Test', ...window });
    assert.equal(res.data.error, code);
  }
});

test('timetable analysis reports bad rows and room clashes', async () => {
  const admin = await login('admin', 'admin123');
  const csv = [
    'course_code,section,room,day,start,end,instructor',
    'COMP 111,A,G091,Sun/Tue,08:00,09:40,Dr. Khalid Al-Zahrani',
    'COMP 112,A,g91,Sun,9:00,10:00,',
    'COMP 213,A,F078,Tue,09:00,10:00,dr.khalid',
    'COMP 213,B,X999,Mon,08:00,09:40,',
    'COMP 214,A,F076,Funday,08:00,09:40,',
    'COMP 231,A,F077,Wed,1:00,2:30,',
  ].join('\n');
  const { data } = await call(admin, 'POST', '/api/admin/timetable/analyze', { csv, mode: 'replace' });
  assert.equal(data.totalRows, 6);
  assert.deepEqual(data.errors.map(e => e.code).sort(), ['bad_day', 'unknown_room']);
  assert.equal(data.conflicts.length, 1);
  assert.equal(data.conflicts[0].room, 'G091');
  assert.equal(data.conflicts[0].withRow, 2);
  assert.ok(data.warnings.some(w => w.code === 'assumed_pm' && w.row === 7));
  assert.ok(data.warnings.some(w => w.code === 'instructor_clash' && w.row === 4));
  assert.equal(data.validCount, 4);
});

test('timetable export round-trips through import', async () => {
  const admin = await login('admin', 'admin123');
  const before = db.prepare('SELECT COUNT(*) AS n FROM schedules').get().n;
  const csv = (await call(admin, 'GET', '/api/admin/timetable.csv')).data;
  const res = await call(admin, 'POST', '/api/admin/timetable/import', { csv, mode: 'replace' });
  assert.equal(res.status, 200);
  assert.equal(res.data.imported, before);
  assert.equal(res.data.errors.length, 0);
  assert.equal(res.data.conflicts.length, 0);
});

test('administrators manage users, enrollments and rooms', async () => {
  const admin = await login('admin', 'admin123');
  const created = await call(admin, 'POST', '/api/admin/users', {
    username: 'new.student', name: 'New Student', role: 'student', password: 'secret1', enrollments: 'COMP 525-A, comp582',
  });
  assert.equal(created.status, 200);
  const users = (await call(admin, 'GET', '/api/admin/users')).data.users;
  assert.equal(users.find(u => u.username === 'new.student').enrollments, 'COMP 525-A, COMP 582-A');
  assert.equal((await call(admin, 'POST', '/api/admin/users', { username: 'new.student', name: 'Dup', role: 'student', password: 'secret1' })).data.error, 'username_taken');
  assert.equal((await call(admin, 'POST', '/api/admin/users', { username: 'x.y', name: 'Bad', role: 'student', password: 'secret1', enrollments: 'nonsense' })).data.error, 'invalid_enrollment');
  const me = (await call(admin, 'GET', '/api/me')).data.user;
  assert.equal((await call(admin, 'DELETE', `/api/admin/users/${me.id}`)).data.error, 'cannot_delete_self');

  const room = await call(admin, 'POST', '/api/admin/rooms', { room_no: 'f200', name_en: 'New Hall', type: 'classroom', capacity: 80 });
  assert.equal(room.status, 200);
  const saved = db.prepare('SELECT * FROM classrooms WHERE id = ?').get(room.data.id);
  assert.equal(saved.room_no, 'F200');
  assert.equal(saved.building, 'F');
  assert.equal(saved.name_ar, 'New Hall');
  assert.equal((await call(admin, 'POST', '/api/admin/rooms', { room_no: 'F200', name_en: 'Again', type: 'classroom', capacity: 10 })).data.error, 'room_taken');
});

test('personal schedules come from enrollments and teaching assignments', async () => {
  const student = await login('student');
  const instructor = await login('instructor');
  const s = await call(student, 'GET', '/api/my/schedule');
  assert.ok(s.data.lectures.length > 0);
  assert.ok(s.data.lectures.some(l => l.course_code === 'COMP 582'));
  const i = await call(instructor, 'GET', '/api/my/schedule');
  assert.ok(i.data.lectures.length > 0);
});
