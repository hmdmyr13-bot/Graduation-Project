// End-to-end API tests on a throwaway database: npm test
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { openDb, deleteDb } from '../src/db.js';
import net from 'node:net';
import { seed, ensureAdminAccount, lockDefaultPasswords } from '../src/seed.js';
import * as auth from '../src/auth.js';
import { outbox, smtpSend } from '../src/mail.js';
import { createApp } from '../src/app.js';
import { today, addDays, dayOfWeek, WEEKEND, nowTime, toMin, fromMin } from '../src/time.js';

// Verification emails stay in memory (mail.js outbox) during the tests, even when mail.json exists.
process.env.ICRS_MAIL = 'test';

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

// The administrator's password is not in the code base, so tests open an administrator session directly.
function adminLogin() {
  const { id } = db.prepare("SELECT id FROM users WHERE role = 'admin'").get();
  return `icrs_session=${auth.createSession(db, id)}`;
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
  const admin = adminLogin();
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

test('smart search by room offers its three nearest free times, which can really be booked', async () => {
  const student = await login('student');
  const res = await call(student, 'GET', '/api/search/room?room=g-91&duration=60');
  assert.equal(res.status, 200);
  assert.equal(res.data.room.room_no, 'G091');
  const times = res.data.times;
  assert.equal(times.length, 3);
  const minutes = hm => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));
  for (const [i, s] of times.entries()) {
    assert.ok(!WEEKEND.includes(dayOfWeek(s.date)), 'working day');
    assert.equal(minutes(s.end) - minutes(s.start), 60);
    assert.ok(s.freeUntil >= s.end);
    if (i) assert.ok(`${s.date} ${s.start}` > `${times[i - 1].date} ${times[i - 1].start}`, 'in order');
    // The room-by-time search agrees that the room is free then.
    const check = await call(student, 'GET', `/api/search?date=${s.date}&start=${s.start}&end=${s.end}`);
    assert.ok(check.data.available.some(r => r.room_no === 'G091'));
  }

  // Booking the soonest time takes it out of the suggestions.
  const first = times[0];
  const booked = await call(student, 'POST', '/api/reservations', { classroom_id: res.data.room.id, date: first.date, start: first.start, end: first.end, purpose: 'Project meeting' });
  assert.equal(booked.data.status, 'pending');
  const again = (await call(student, 'GET', '/api/search/room?room=G091&duration=60')).data.times;
  assert.ok(!again.some(s => s.date === first.date && s.start < first.end && first.start < s.end));
  await call(student, 'POST', `/api/reservations/${booked.data.id}/cancel`);

  const unknown = await call(student, 'GET', '/api/search/room?room=Z999');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.data.error, 'room_code_not_found');
  const badDuration = await call(student, 'GET', '/api/search/room?room=G091&duration=45');
  assert.equal(badDuration.data.error, 'invalid_duration');
});

test('a rejected request frees its time for students and instructors again', async () => {
  const admin = adminLogin();
  const student = await login('student2');
  const instructor = await login('instructor');
  const date = nextWorkday(6);
  const room = roomId('S302');
  const slot = { classroom_id: room, date, start: '19:00', end: '20:00' };

  const first = await call(student, 'POST', '/api/reservations', { ...slot, purpose: 'Study group' });
  assert.equal(first.data.status, 'pending');
  // While it waits, the request holds the time.
  assert.equal((await call(instructor, 'POST', '/api/reservations', { ...slot, purpose: 'Seminar' })).status, 409);

  const rejected = await call(admin, 'POST', `/api/admin/reservations/${first.data.id}/decision`, { decision: 'reject', note: 'Room needed' });
  assert.equal(rejected.data.status, 'rejected');

  // Once rejected, the time is free again: both searches offer it and it can be booked.
  const byTime = await call(student, 'GET', `/api/search?date=${date}&start=19:00&end=20:00`);
  assert.ok(byTime.data.available.some(r => r.id === room));
  const again = await call(student, 'POST', '/api/reservations', { ...slot, purpose: 'Study group' });
  assert.equal(again.data.status, 'pending');
  await call(student, 'POST', `/api/reservations/${again.data.id}/cancel`);
  const doctor = await call(instructor, 'POST', '/api/reservations', { ...slot, purpose: 'Seminar' });
  assert.equal(doctor.data.status, 'approved');
  await call(instructor, 'POST', `/api/reservations/${doctor.data.id}/cancel`);
});

const minutesNow = toMin(nowTime());
test('a time that has already started can still be booked from now on', {
  skip: minutesNow < 7 * 60 + 25 || minutesNow > 21 * 60 + 15 ? 'runs only during booking hours' : false,
}, async () => {
  const instructor = await login('instructor');
  // A room with no lecture and no booking today.
  const room = db.prepare(`SELECT id FROM classrooms c WHERE maintenance = 0
    AND NOT EXISTS (SELECT 1 FROM schedules s WHERE s.classroom_id = c.id AND s.day_of_week = ?)
    AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.classroom_id = c.id AND r.date = ? AND r.status IN ('approved', 'pending'))
    LIMIT 1`).get(dayOfWeek(today()), today());
  const window = { classroom_id: room.id, date: today(), start: fromMin(minutesNow - 20), end: fromMin(minutesNow + 40), purpose: 'Started already' };

  const res = await call(instructor, 'POST', '/api/reservations', window);
  assert.equal(res.status, 400);
  assert.equal(res.data.error, 'already_started');
  assert.ok(res.data.from >= nowTime() && res.data.from < window.end);

  const booked = await call(instructor, 'POST', '/api/reservations', { ...window, start: res.data.from });
  assert.equal(booked.data.status, 'approved');
  await call(instructor, 'POST', `/api/reservations/${booked.data.id}/cancel`);
});

test('students book at least two hours ahead; instructors do not have to', {
  skip: minutesNow < 7 * 60 || minutesNow > 18 * 60 + 30 ? 'runs only when two hours ahead is still inside booking hours' : false,
}, async () => {
  const student = await login('student2');
  const instructor = await login('instructor');
  // A room free all day today that this student has no open request for (one request per room).
  const room = db.prepare(`SELECT id, room_no FROM classrooms c WHERE maintenance = 0
    AND NOT EXISTS (SELECT 1 FROM schedules s WHERE s.classroom_id = c.id AND s.day_of_week = ?)
    AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.classroom_id = c.id AND r.date = ? AND r.status IN ('approved', 'pending'))
    AND NOT EXISTS (SELECT 1 FROM reservations r JOIN users u ON u.id = r.user_id
      WHERE r.classroom_id = c.id AND u.username = 'student2' AND r.status IN ('approved', 'pending'))
    LIMIT 1`).get(dayOfWeek(today()), today());
  const soon = { classroom_id: room.id, date: today(), start: fromMin(minutesNow + 30), end: fromMin(minutesNow + 90), purpose: 'Soon' };

  const res = await call(student, 'POST', '/api/reservations', soon);
  assert.equal(res.status, 400);
  assert.equal(res.data.error, 'too_soon');
  assert.equal(res.data.hours, 2);
  assert.equal(res.data.date, today());
  assert.ok(toMin(res.data.from) >= minutesNow + 120 && toMin(res.data.from) < minutesNow + 130);

  // Searching that window lists no rooms, only the earliest allowed time.
  const search = await call(student, 'GET', `/api/search?date=${today()}&start=${soon.start}&end=${soon.end}`);
  assert.equal(search.data.available.length, 0);
  assert.equal(search.data.tooSoon.start, res.data.from);
  // The smart search by room starts two hours ahead too.
  const byRoom = await call(student, 'GET', `/api/search/room?room=${room.room_no}`);
  assert.ok(byRoom.data.times.length > 0);
  assert.ok(byRoom.data.times.every(s => s.date > today() || toMin(s.start) >= minutesNow + 120));

  // From the earliest allowed time the request goes through.
  const ok = await call(student, 'POST', '/api/reservations', { ...soon, start: res.data.from, end: fromMin(toMin(res.data.from) + 60) });
  assert.equal(ok.data.status, 'pending');
  await call(student, 'POST', `/api/reservations/${ok.data.id}/cancel`);

  // Instructors can still book the near time.
  const doctor = await call(instructor, 'POST', '/api/reservations', soon);
  assert.equal(doctor.data.status, 'approved');
  await call(instructor, 'POST', `/api/reservations/${doctor.data.id}/cancel`);
});

test('a student holds one request per room and at most two open bookings', async () => {
  const admin = adminLogin();
  const student = await login('student2');
  // Start from no open bookings.
  for (const r of (await call(student, 'GET', '/api/my/reservations')).data.reservations) {
    if (['pending', 'approved'].includes(r.status) && r.date >= today()) await call(student, 'POST', `/api/reservations/${r.id}/cancel`);
  }
  const date = nextWorkday(7);
  const room = roomId('F076');
  const ask = (classroom_id, start, end) => call(student, 'POST', '/api/reservations', { classroom_id, date, start, end, purpose: 'Study group' });

  const first = await ask(room, '19:00', '20:00');
  assert.equal(first.data.status, 'pending');
  const again = await ask(room, '20:30', '21:30');
  assert.equal(again.status, 400);
  assert.equal(again.data.error, 'room_request_pending');
  assert.equal(again.data.room, 'F076');

  // A second, different room is fine; a third is over the limit of two.
  const otherRoom = await ask(roomId('F079'), '20:30', '21:30');
  assert.equal(otherRoom.data.status, 'pending');
  const third = await ask(roomId('F082'), '20:30', '21:30');
  assert.equal(third.status, 400);
  assert.equal(third.data.error, 'limit_reached');
  assert.equal(third.data.limit, 2);

  // The searches tell the student which rooms they already asked for, and that they are at the limit.
  const search = await call(student, 'GET', `/api/search?date=${date}&start=20:30&end=21:30`);
  assert.ok(search.data.mine.some(m => m.classroom_id === room && m.status === 'pending'));
  assert.deepEqual(search.data.limit, { max: 2, used: 2 });

  // Once rejected, the student may ask for the room again (and is back under the limit).
  await call(admin, 'POST', `/api/admin/reservations/${first.data.id}/decision`, { decision: 'reject' });
  const second = await ask(room, '20:30', '21:30');
  assert.equal(second.data.status, 'pending');

  // Once approved, not again until that booking is over.
  await call(admin, 'POST', `/api/admin/reservations/${second.data.id}/decision`, { decision: 'approve' });
  await call(student, 'POST', `/api/reservations/${otherRoom.data.id}/cancel`);
  const afterApproval = await ask(room, '19:00', '20:00');
  assert.equal(afterApproval.status, 400);
  assert.equal(afterApproval.data.error, 'room_booking_active');
  const byRoom = await call(student, 'GET', '/api/search/room?room=F076');
  assert.equal(byRoom.data.mine.status, 'approved');
  assert.deepEqual(byRoom.data.limit, { max: 2, used: 1 });

  await call(student, 'POST', `/api/reservations/${second.data.id}/cancel`);
});

test('rooms under maintenance are faulty and cannot be booked', async () => {
  const admin = adminLogin();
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

test('timetable analysis lists bad rows and rejects room and instructor clashes', async () => {
  const admin = adminLogin();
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
  assert.equal(data.checks.rooms.count, 1);
  assert.equal(data.checks.rooms.items[0].room, 'G091');
  assert.deepEqual([data.checks.rooms.items[0].a.row, data.checks.rooms.items[0].b.row], [2, 3]);
  assert.equal(data.checks.instructors.count, 1);
  assert.equal(data.checks.instructors.items[0].instructor, 'Dr. Khalid Al-Zahrani');
  assert.deepEqual([data.checks.instructors.items[0].a.row, data.checks.instructors.items[0].b.row], [2, 4]);
  assert.equal(data.checks.courses.applicable, false);
  assert.ok(data.warnings.some(w => w.code === 'assumed_pm' && w.row === 7));
  assert.equal(data.validCount, 5);
  assert.equal(data.accepted, false);

  const before = db.prepare('SELECT COUNT(*) AS n FROM schedules').get().n;
  const res = await call(admin, 'POST', '/api/admin/timetable/import', { csv, mode: 'replace' });
  assert.equal(res.status, 400);
  assert.equal(res.data.error, 'timetable_rejected');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM schedules').get().n, before);
});

// The layout of the university system export: title rows, a merged "Time" header with From / To below it,
// days as numbers (1 = Sunday), AM / PM written as ص / م, theory / lab activity, a sequence per student
// group, and a follow-on row (no course) for the second meeting of a section.
const BOM = String.fromCharCode(0xfeff);
const universityExport = rows => BOM + [
  'الأيام: 1 الأحد | 2 الاثنين | 3 الثلاثاء | 4 الأربعاء | 5 الخميس;;;;;;;;;',
  'الجدول الدراسي - قسم علوم الحاسب;;;;;;;;;',
  'المحاضر;القاعة;الوقت;;الأيام;التسلسل;النشاط;اسم المقرر;المقرر;الشعبة',
  ';;إلى;من;;;;;;',
  ...rows,
].join('\r\n');
const asFile = (text, name) => ({ file: Buffer.from(text, 'utf8').toString('base64'), name });

test('timetable analysis reads the university export and accepts a clean timetable', async () => {
  const admin = adminLogin();
  const csv = universityExport([
    '4300001 أحمد سالم;F095 - قاعة دراسية;10:50 ص;09:00 ص;2;1;نظري;مقدمة في الحوسبة;COMP 111;30101',
    '4300002 خالد علي;G099 - معمل تطبيقات الحاسب;03:50 م;02:00 م;1;1;عملي;مقدمة في الحوسبة;COMP 111;30102',
    '4300003 سارة محمد;F178 - قاعة دراسية;01:50 م;12:00 م;3;1;نظري;التفاضل والتكامل;MATH 105;30109',
    ';F191 - قاعة دراسية;02:50 م;01:00 م;5;;;;;',
  ]);
  const { status, data } = await call(admin, 'POST', '/api/admin/timetable/analyze', { ...asFile(csv, 'table.csv'), mode: 'replace' });
  assert.equal(status, 200);
  assert.equal(data.headerRow, 3);
  assert.equal(data.totalRows, 4);
  assert.equal(data.validCount, 4);
  assert.deepEqual(data.errors, []);
  assert.deepEqual([data.checks.courses.count, data.checks.rooms.count, data.checks.instructors.count], [0, 0, 0]);
  assert.equal(data.checks.courses.applicable, true);
  assert.equal(data.checks.courses.groups, 1);
  assert.deepEqual([data.stats.theory, data.stats.lab, data.stats.instructors], [3, 1, 3]);
  assert.equal(data.accepted, true);
});

test('timetable analysis rejects course, room and instructor conflicts and names them', async () => {
  const admin = adminLogin();
  const csv = universityExport([
    '4300001 أحمد سالم;F095 - قاعة دراسية;10:50 ص;09:00 ص;2;1;نظري;مقدمة في الحوسبة;COMP 111;30101',
    '4300002 خالد علي;G099 - معمل تطبيقات الحاسب;11:50 ص;10:00 ص;2;1;عملي;مقدمة في الحوسبة;COMP 111;30102',
    '4300004 نورة فهد;F095 - قاعة دراسية;10:50 ص;10:00 ص;2;2;نظري;البرمجة (1);COMP 112;30120',
    '4300001 أحمد سالم;F152 - قاعة دراسية;10:50 ص;09:00 ص;2;1;نظري;البرمجة (2);COMP 213;30130',
  ]);
  const { data } = await call(admin, 'POST', '/api/admin/timetable/analyze', { ...asFile(csv, 'table.csv'), mode: 'replace' });
  const { courses, rooms, instructors } = data.checks;
  assert.equal(courses.count, 1);
  assert.equal(courses.items[0].course, 'COMP 111');
  assert.equal(courses.items[0].day, 1);
  assert.deepEqual([courses.items[0].theory.row, courses.items[0].lab.row], [5, 6]);
  assert.equal(rooms.count, 1);
  assert.equal(rooms.items[0].room, 'F095');
  assert.deepEqual([rooms.items[0].a.course, rooms.items[0].b.course], ['COMP 111', 'COMP 112']);
  assert.equal(instructors.count, 1);
  assert.equal(instructors.items[0].instructor, 'أحمد سالم');
  assert.deepEqual([instructors.items[0].a.course, instructors.items[0].b.course], ['COMP 111', 'COMP 213']);
  assert.equal(data.accepted, false);

  const res = await call(admin, 'POST', '/api/admin/timetable/import', { ...asFile(csv, 'table.csv'), mode: 'replace' });
  assert.equal(res.status, 400);
  assert.equal(res.data.error, 'timetable_rejected');
  assert.equal(res.data.checks.courses.count, 1);
});

test('timetable analysis checks an appended file against the current timetable', async () => {
  const admin = adminLogin();
  const lecture = db.prepare(`SELECT s.day_of_week, s.start_time, s.end_time, s.course_code, cl.room_no
    FROM schedules s JOIN classrooms cl ON cl.id = s.classroom_id ORDER BY s.id LIMIT 1`).get();
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][lecture.day_of_week];
  const csv = ['course_code,section,room,day,start,end', `ZZZ 999,A,${lecture.room_no},${day},${lecture.start_time},${lecture.end_time}`].join('\n');
  const { data } = await call(admin, 'POST', '/api/admin/timetable/analyze', { csv, mode: 'append' });
  assert.equal(data.checks.rooms.count, 1);
  assert.equal(data.checks.rooms.items[0].a.existing, true);
  assert.equal(data.checks.rooms.items[0].a.course, lecture.course_code);
  assert.equal(data.checks.instructors.applicable, false);
  assert.equal(data.accepted, false);
});

// A small .xlsx built here: shared strings, numbers, merged cells (a merged "Time" header and a section whose
// second meeting sits in a merged follow-on row), English headers and values.
function zipFiles(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8');
    const packed = zlib.deflateRawSync(data);
    const nameBuf = Buffer.from(name);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, packed);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  const count = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function buildXlsx(rows, merges) {
  const strings = [];
  const xmlEsc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const cell = (v, ref) => {
    if (v === '' || v == null) return '';
    if (typeof v === 'number') return `<c r="${ref}"><v>${v}</v></c>`;
    if (!strings.includes(v)) strings.push(v);
    return `<c r="${ref}" t="s"><v>${strings.indexOf(v)}</v></c>`;
  };
  const sheetRows = rows.map((r, i) => `<row r="${i + 1}">${r.map((v, c) => cell(v, String.fromCharCode(65 + c) + (i + 1))).join('')}</row>`).join('');
  const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  return zipFiles({
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'xl/workbook.xml': `<?xml version="1.0"?><workbook ${ns}><sheets><sheet name="Timetable" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': `<?xml version="1.0"?><worksheet ${ns}><sheetData>${sheetRows}</sheetData><mergeCells>${merges.map(m => `<mergeCell ref="${m}"/>`).join('')}</mergeCells></worksheet>`,
    'xl/sharedStrings.xml': `<?xml version="1.0"?><sst ${ns}>${strings.map(s => `<si><t>${xmlEsc(s)}</t></si>`).join('')}</sst>`,
  });
}

test('timetable import reads Excel workbooks with English headers and merged cells', async () => {
  const admin = adminLogin();
  const backup = (await call(admin, 'GET', '/api/admin/timetable.csv')).data;
  const xlsx = buildXlsx([
    ['Timetable - Department of Computer Science'],
    ['Instructor', 'Room', 'Time', '', 'Days', 'Sequence', 'Activity', 'Course Name', 'Course', 'Section'],
    ['', '', 'From', 'To'],
    ['4300001 Ahmed Salem', 'F095 - Classroom', '09:00 AM', '10:50 AM', 2, 1, 'Theory', 'Introduction to Computing', 'COMP 111', 30101],
    ['4300002 Khalid Ali', 'G099 - Lab', '02:00 PM', '03:50 PM', 1, 1, 'Practical', 'Introduction to Computing', 'COMP 111', 30102],
    ['4300003 Sara Mohammed', 'F178 - Classroom', '12:00 PM', '01:50 PM', 3, 1, 'Lecture', 'Calculus', 'MATH 105', 30109],
    ['', 'F191 - Classroom', '01:00 PM', '02:50 PM', 5],
  ], ['C2:D2', 'A6:A7', 'F6:F7', 'G6:G7', 'H6:H7', 'I6:I7', 'J6:J7']);
  const upload = { file: xlsx.toString('base64'), name: 'timetable.xlsx', mode: 'replace' };

  const { data } = await call(admin, 'POST', '/api/admin/timetable/analyze', upload);
  assert.equal(data.format, 'xlsx');
  assert.equal(data.sheet, 'Timetable');
  assert.equal(data.headerRow, 2);
  assert.equal(data.validCount, 4);
  assert.deepEqual(data.errors, []);
  assert.equal(data.checks.courses.applicable, true);
  assert.equal(data.accepted, true);

  const res = await call(admin, 'POST', '/api/admin/timetable/import', upload);
  assert.equal(res.status, 200);
  assert.equal(res.data.imported, 4);
  const entries = (await call(admin, 'GET', '/api/admin/timetable')).data.entries;
  const lab = entries.find(e => e.section === '30102');
  assert.equal(lab.activity, 'lab');
  assert.equal(lab.group_no, '1');
  const second = entries.find(e => e.room_no === 'F191');
  assert.deepEqual([second.course_code, second.section, second.day_of_week, second.start_time, second.instructor],
    ['MATH 105', '30109', 4, '13:00', 'Sara Mohammed']);

  // Put the demo timetable back for the tests that follow.
  const restore = await call(admin, 'POST', '/api/admin/timetable/import', { csv: backup, mode: 'replace' });
  assert.equal(restore.status, 200);
});

test('old .xls workbooks are refused with a clear message', async () => {
  const admin = adminLogin();
  const xls = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]).toString('base64');
  const res = await call(admin, 'POST', '/api/admin/timetable/analyze', { file: xls, name: 'old.xls', mode: 'replace' });
  assert.equal(res.status, 400);
  assert.equal(res.data.error, 'xls_unsupported');
});

test('timetable export round-trips through import', async () => {
  const admin = adminLogin();
  const before = db.prepare('SELECT COUNT(*) AS n FROM schedules').get().n;
  const csv = (await call(admin, 'GET', '/api/admin/timetable.csv')).data;
  const res = await call(admin, 'POST', '/api/admin/timetable/import', { csv, mode: 'replace' });
  assert.equal(res.status, 200);
  assert.equal(res.data.imported, before);
  assert.equal(res.data.errors.length, 0);
  assert.equal(res.data.accepted, true);
});

test('applying a timetable cancels bookings in its lecture times and blocks new ones there', async () => {
  const admin = adminLogin();
  const instructor = await login('instructor');
  const student = await login('student2');
  const backup = (await call(admin, 'GET', '/api/admin/timetable.csv')).data;
  const date = nextWorkday(4);
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][dayOfWeek(date)];
  const room = roomId('S301');
  const booked = await call(instructor, 'POST', '/api/reservations', { classroom_id: room, date, start: '19:00', end: '20:00', purpose: 'Seminar' });
  assert.equal(booked.data.status, 'approved', JSON.stringify(booked.data));
  const requested = await call(student, 'POST', '/api/reservations', { classroom_id: room, date, start: '20:00', end: '21:00', purpose: 'Study group' });
  assert.equal(requested.data.status, 'pending');

  // Both bookings appear in the administrator's current timetable.
  const current = (await call(admin, 'GET', '/api/admin/timetable')).data.reservations.map(r => r.id);
  assert.ok(current.includes(booked.data.id) && current.includes(requested.data.id));

  const csv = ['course_code,section,room,day,start,end', `COMP 499,A,S301,${day},19:00,21:30`].join('\n');
  const analysis = (await call(admin, 'POST', '/api/admin/timetable/analyze', { csv, mode: 'append' })).data;
  assert.equal(analysis.accepted, true);
  assert.deepEqual(analysis.reservationClashes.map(c => c.reservation_id).sort((a, b) => a - b),
    [booked.data.id, requested.data.id].sort((a, b) => a - b));
  const res = await call(admin, 'POST', '/api/admin/timetable/import', { csv, mode: 'append' });
  assert.equal(res.status, 200);

  const row = id => ({ ...db.prepare('SELECT status, admin_note FROM reservations WHERE id = ?').get(id) });
  assert.deepEqual(row(booked.data.id), { status: 'cancelled', admin_note: 'timetable:COMP 499' });
  assert.equal(row(requested.data.id).status, 'cancelled');
  for (const who of [instructor, student]) {
    const notes = (await call(who, 'GET', '/api/notifications')).data.items;
    assert.ok(notes.some(n => n.kind === 'timetable_clash' && n.data.course === 'COMP 499'));
  }

  // Nobody can book the lecture time any more.
  for (const who of [instructor, student]) {
    const again = await call(who, 'POST', '/api/reservations', { classroom_id: room, date, start: '19:30', end: '20:30', purpose: 'Retry' });
    assert.equal(again.status, 409);
    assert.ok(again.data.conflicts.some(c => c.type === 'lecture' && c.course_code === 'COMP 499'));
  }

  const restore = await call(admin, 'POST', '/api/admin/timetable/import', { csv: backup, mode: 'replace' });
  assert.equal(restore.status, 200);
});

test('administrators cancel an approved booking with a reason and the slot is free again', async () => {
  const admin = adminLogin();
  const instructor = await login('instructor');
  const student = await login('student2');
  const date = nextWorkday(5);
  const room = roomId('S303');
  const booked = await call(instructor, 'POST', '/api/reservations', { classroom_id: room, date, start: '19:00', end: '20:00', purpose: 'Workshop' });
  assert.equal(booked.data.status, 'approved');

  // The slot is held: nobody else can book it, and only the owner or an administrator can cancel it.
  const taken = await call(student, 'POST', '/api/reservations', { classroom_id: room, date, start: '19:00', end: '20:00', purpose: 'Study group' });
  assert.equal(taken.status, 409);
  const notYours = await call(student, 'POST', `/api/reservations/${booked.data.id}/cancel`);
  assert.equal(notYours.status, 403);

  const cancel = await call(admin, 'POST', `/api/reservations/${booked.data.id}/cancel`, { note: 'Emergency: power outage' });
  assert.equal(cancel.data.status, 'cancelled');
  assert.equal(db.prepare('SELECT admin_note FROM reservations WHERE id = ?').get(booked.data.id).admin_note, 'Emergency: power outage');
  const notes = (await call(instructor, 'GET', '/api/notifications')).data.items;
  assert.ok(notes.some(n => n.kind === 'cancelled_by_admin' && n.data.note === 'Emergency: power outage'));
  const listed = (await call(admin, 'GET', '/api/admin/timetable')).data.reservations;
  assert.ok(!listed.some(r => r.id === booked.data.id));

  const free = await call(student, 'POST', '/api/reservations', { classroom_id: room, date, start: '19:00', end: '20:00', purpose: 'Study group' });
  assert.equal(free.data.status, 'pending');
  await call(student, 'POST', `/api/reservations/${free.data.id}/cancel`);
});

test('deleting the timetable frees every room at the lecture times and keeps bookings', async () => {
  const admin = adminLogin();
  const instructor = await login('instructor');
  const student = await login('student');
  const backup = (await call(admin, 'GET', '/api/admin/timetable.csv')).data;
  const lecture = db.prepare(`SELECT s.classroom_id, s.day_of_week, s.start_time, s.end_time FROM schedules s
    JOIN classrooms c ON c.id = s.classroom_id WHERE c.maintenance = 0 AND s.day_of_week BETWEEN 0 AND 4 LIMIT 1`).get();
  const count = sql => db.prepare(sql).get().n;
  const lectures = count('SELECT COUNT(*) AS n FROM schedules');
  const bookings = count("SELECT COUNT(*) AS n FROM reservations WHERE status IN ('approved', 'pending')");
  assert.ok(lectures > 0);

  assert.equal((await call(student, 'DELETE', '/api/admin/timetable')).status, 403);
  const res = await call(admin, 'DELETE', '/api/admin/timetable');
  assert.equal(res.status, 200);
  assert.equal(res.data.deleted, lectures);
  assert.equal(count('SELECT COUNT(*) AS n FROM schedules'), 0);
  assert.equal(count("SELECT COUNT(*) AS n FROM reservations WHERE status IN ('approved', 'pending')"), bookings);
  assert.equal((await call(admin, 'GET', '/api/admin/timetable')).data.entries.length, 0);

  // The room that had the lecture is free at that time now.
  const date = nextDate(lecture.day_of_week);
  const search = await call(instructor, 'GET', `/api/search?date=${date}&start=${lecture.start_time}&end=${lecture.end_time}`);
  assert.ok(search.data.available.some(r => r.id === lecture.classroom_id));

  // Put the demo timetable back for the tests that follow.
  assert.equal((await call(admin, 'POST', '/api/admin/timetable/import', { csv: backup, mode: 'replace' })).status, 200);
});

test('administrators clean up finished requests, can restore them for two hours, then they are gone', async () => {
  const admin = adminLogin();
  const student = await login('student');
  const instructor = await login('instructor');
  const date = nextWorkday(8);
  const exists = id => db.prepare('SELECT COUNT(*) AS n FROM reservations WHERE id = ?').get(id).n === 1;

  // A rejected request (finished) and a pending one (still holds a room).
  const done = await call(student, 'POST', '/api/reservations', { classroom_id: roomId('F080'), date, start: '19:00', end: '20:00', purpose: 'Group A' });
  await call(admin, 'POST', `/api/admin/reservations/${done.data.id}/decision`, { decision: 'reject' });
  const open = await call(student, 'POST', '/api/reservations', { classroom_id: roomId('F081'), date, start: '19:00', end: '20:00', purpose: 'Group B' });
  assert.equal(open.data.status, 'pending');

  const keep = await call(admin, 'DELETE', `/api/admin/reservations/${open.data.id}`);
  assert.equal(keep.status, 400);
  assert.equal(keep.data.error, 'not_deletable');
  const rejectedList = (await call(admin, 'GET', '/api/admin/reservations?status=rejected')).data;
  assert.equal(rejectedList.reservations.find(r => r.id === done.data.id).deletable, true);
  assert.equal(rejectedList.trashHours, 2);

  // One request: deleted from the system for everyone (the student no longer sees it).
  const one = await call(admin, 'DELETE', `/api/admin/reservations/${done.data.id}`);
  assert.equal(one.data.deleted, 1);
  assert.equal(exists(done.data.id), false);
  assert.ok(!(await call(student, 'GET', '/api/my/reservations')).data.reservations.some(r => r.id === done.data.id));

  // A whole list: two cancelled bookings, plus any others already cancelled.
  for (const no of ['F082', 'F083']) {
    const b = await call(instructor, 'POST', '/api/reservations', { classroom_id: roomId(no), date, start: '20:00', end: '21:00', purpose: 'Cancelled later' });
    await call(instructor, 'POST', `/api/reservations/${b.data.id}/cancel`);
  }
  const cancelled = () => db.prepare("SELECT COUNT(*) AS n FROM reservations WHERE status = 'cancelled'").get().n;
  const before = cancelled();
  const clean = await call(admin, 'POST', '/api/admin/reservations/cleanup', { status: 'cancelled' });
  assert.equal(clean.data.deleted, before);
  assert.equal(cancelled(), 0);
  const trash = (await call(admin, 'GET', '/api/admin/reservations/trash')).data;
  assert.equal(trash.items.length, before + 1);
  assert.equal(trash.hours, 2);
  assert.ok(trash.items[trash.items.length - 1].id === done.data.id, 'oldest deletion listed last');

  // Restore the last deleted one, then all the rest.
  assert.equal((await call(admin, 'POST', '/api/admin/reservations/restore', { last: true })).data.restored, 1);
  assert.equal((await call(admin, 'POST', '/api/admin/reservations/restore', { all: true })).data.restored, before);
  assert.equal(cancelled(), before);
  assert.equal(exists(done.data.id), true);
  assert.equal((await call(admin, 'POST', '/api/admin/reservations/restore', { all: true })).data.error, 'trash_empty');

  // Two hours after it was deleted, a request is gone for good.
  await call(admin, 'DELETE', `/api/admin/reservations/${done.data.id}`);
  db.prepare("UPDATE reservations_trash SET deleted_at = datetime('now', 'localtime', '-121 minutes')").run();
  assert.equal((await call(admin, 'GET', '/api/admin/reservations/trash')).data.items.length, 0);
  assert.equal((await call(admin, 'POST', '/api/admin/reservations/restore', { last: true })).data.error, 'trash_empty');
  assert.equal(exists(done.data.id), false);

  // Only administrators.
  assert.equal((await call(student, 'POST', '/api/admin/reservations/cleanup', { status: 'all' })).status, 403);
  assert.equal((await call(student, 'GET', '/api/admin/reservations/trash')).status, 403);
  await call(student, 'POST', `/api/reservations/${open.data.id}/cancel`);
});

test('the old demo administrator login no longer works', async () => {
  assert.equal((await call(null, 'POST', '/api/login', { username: 'admin', password: 'admin123' })).status, 401);
  const admins = db.prepare("SELECT username FROM users WHERE role = 'admin'").all();
  assert.deepEqual(admins.map(a => a.username), ['hmdmyr-ICRS-ad@s']);
});

test('an older database gets the new administrator account', () => {
  const other = path.join(os.tmpdir(), `icrs-test-admin-${process.pid}.db`);
  deleteDb(other);
  const db2 = openDb(other);
  db2.prepare("INSERT INTO users (username, name, role, email, password_hash) VALUES ('admin', 'Old', 'admin', 'admin@icrs.local', 'x')").run();
  assert.equal(ensureAdminAccount(db2), true);
  const admins = db2.prepare("SELECT * FROM users WHERE role = 'admin'").all();
  assert.equal(admins.length, 1);
  assert.equal(admins[0].username, 'hmdmyr-ICRS-ad@s');
  assert.ok(admins[0].password_hash.startsWith('scrypt$'));
  assert.equal(ensureAdminAccount(db2), false);
  db2.close();
  deleteDb(other);
});

const codeOf = message => message.subject.match(/(\d{4})/)[1];

test('students and faculty sign up with their university email, confirmed by a 4-digit code', async () => {
  const refused = async (email, error) => {
    const r = await call(null, 'POST', '/api/register/start', { email, name: 'Test Person', password: 'secret123' });
    assert.equal(r.status, 400, email);
    assert.equal(r.data.error, error, email);
  };
  await refused('202201760@gmail.com', 'email_domain');
  await refused('2022017600@stu.jazanu.edu.sa', 'student_id_length');
  await refused('20220176@stu.jazanu.edu.sa', 'student_id_length');
  await refused('201601760@stu.jazanu.edu.sa', 'student_id_year');
  await refused('204101760@stu.jazanu.edu.sa', 'student_id_year');
  await refused('not-an-email', 'email_format');
  await refused('aalharbi@stu.jazanu.edu.sa', 'student_needs_number');
  await refused('202201760@jazanu.edu.sa', 'faculty_needs_name');
  await refused('ahmed!@jazanu.edu.sa', 'email_local');
  await refused('aalharbi@mail.jazanu.edu.sa', 'email_domain');
  const weak = await call(null, 'POST', '/api/register/start', { email: '202201760@stu.jazanu.edu.sa', name: 'Test Person', password: 'short1' });
  assert.equal(weak.data.error, 'weak_new_password');

  // A student: the code goes to the email; the account exists only after the right code.
  const email = '202201760@stu.jazanu.edu.sa';
  const start = await call(null, 'POST', '/api/register/start', { email: '202201760@STU.jazanu.edu.sa', name: 'Sara Ali', password: 'secret123' });
  assert.equal(start.status, 200);
  assert.deepEqual([start.data.email, start.data.role, start.data.minutes], [email, 'student', 10]);
  const sent = outbox.at(-1);
  assert.equal(sent.to, email);
  const code = codeOf(sent);
  assert.ok(sent.text.includes(code));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE email = ?').get(email).n, 0);
  const wrong = await call(null, 'POST', '/api/register/verify', { email, code: code === '0000' ? '1111' : '0000' });
  assert.equal(wrong.data.error, 'code_wrong');
  assert.equal(wrong.data.left, 4);
  const ok = await call(null, 'POST', '/api/register/verify', { email, code });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.user.role, 'student');
  assert.ok(ok.headers.get('set-cookie').startsWith('icrs_session='));

  // From then on: sign in with the email and password; the same email cannot sign up again.
  const signin = await call(null, 'POST', '/api/login', { username: email, password: 'secret123' });
  assert.equal(signin.status, 200);
  assert.equal(signin.data.user.name, 'Sara Ali');
  assert.equal((await call(null, 'POST', '/api/register/start', { email, name: 'Again', password: 'secret123' })).status, 409);

  // Faculty: letters (and digits) before @jazanu.edu.sa. Arabic-Indic digits in the code are fine too.
  const faculty = 'aalharbi2@jazanu.edu.sa';
  const f = await call(null, 'POST', '/api/register/start', { email: faculty, name: 'Dr. Amal Saleh', password: 'teach2026' });
  assert.equal(f.data.role, 'instructor');
  const arabic = [...codeOf(outbox.at(-1))].map(d => String.fromCharCode(0x660 + Number(d))).join('');
  const fok = await call(null, 'POST', '/api/register/verify', { email: faculty, code: arabic });
  assert.equal(fok.data.user.role, 'instructor');
});

test('verification codes allow five tries, expire, and are not resent within a minute', async () => {
  const email = '202300001@stu.jazanu.edu.sa';
  await call(null, 'POST', '/api/register/start', { email, name: 'Code Test', password: 'secret123' });
  const code = codeOf(outbox.at(-1));
  assert.equal((await call(null, 'POST', '/api/register/resend', { email })).data.error, 'code_wait');
  for (let i = 0; i < 5; i++) await call(null, 'POST', '/api/register/verify', { email, code: 'xxxx' });
  assert.equal((await call(null, 'POST', '/api/register/verify', { email, code })).data.error, 'code_attempts');

  // A new code (a minute later) starts over; once expired it is refused.
  db.prepare('UPDATE signups SET sent_at = 0 WHERE email = ?').run(email);
  assert.equal((await call(null, 'POST', '/api/register/resend', { email })).status, 200);
  const fresh = codeOf(outbox.at(-1));
  db.prepare('UPDATE signups SET expires_at = ? WHERE email = ?').run(Date.now() - 1000, email);
  assert.equal((await call(null, 'POST', '/api/register/verify', { email, code: fresh })).data.error, 'code_expired');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE email = ?').get(email).n, 0);
});

test('the mail client speaks SMTP: login, sender, recipient and a UTF-8 message', async () => {
  const seen = [];
  let body = '';
  const fake = net.createServer(sock => {
    let buffer = '';
    let step = '';
    sock.write('220 fake ESMTP\r\n');
    sock.on('data', chunk => {
      buffer += chunk.toString('utf8');
      let i;
      while ((i = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        if (step === 'data') {
          if (line === '.') { step = ''; sock.write('250 queued\r\n'); } else body += `${line}\n`;
          continue;
        }
        seen.push(line);
        if (line.startsWith('EHLO')) sock.write('250-fake\r\n250 AUTH LOGIN\r\n');
        else if (line === 'AUTH LOGIN') { step = 'user'; sock.write('334 VXNlcm5hbWU6\r\n'); }
        else if (step === 'user') { step = 'pass'; sock.write('334 UGFzc3dvcmQ6\r\n'); }
        else if (step === 'pass') { step = ''; sock.write('235 ok\r\n'); }
        else if (line === 'DATA') { step = 'data'; sock.write('354 go\r\n'); }
        else if (line === 'QUIT') sock.end('221 bye\r\n');
        else sock.write('250 ok\r\n');
      }
    });
  });
  await new Promise(resolve => fake.listen(0, '127.0.0.1', resolve));
  const cfg = { host: '127.0.0.1', port: fake.address().port, security: 'none', user: 'ICRS1@outlook.sa', pass: 'pw', from: 'ICRS1@outlook.sa' };
  await smtpSend(cfg, { to: '2022017600@stu.jazanu.edu.sa', subject: 'رمز التحقق: 1234', text: 'مرحباً، الرمز 1234' });
  fake.close();
  const fromB64 = s => Buffer.from(s, 'base64').toString('utf8');
  assert.equal(fromB64(seen[seen.indexOf('AUTH LOGIN') + 1]), 'ICRS1@outlook.sa');
  assert.equal(fromB64(seen[seen.indexOf('AUTH LOGIN') + 2]), 'pw');
  assert.ok(seen.includes('MAIL FROM:<ICRS1@outlook.sa>'));
  assert.ok(seen.includes('RCPT TO:<2022017600@stu.jazanu.edu.sa>'));
  const [head, text] = body.split('\n\n');
  const subject = head.split('\n').find(l => l.startsWith('Subject: ')).match(/=\?UTF-8\?B\?(.+)\?=/)[1];
  assert.equal(fromB64(subject), 'رمز التحقق: 1234');
  assert.equal(fromB64(text.replace(/\n/g, '')), 'مرحباً، الرمز 1234');
});

test('demo accounts with the public password are locked when the server starts', () => {
  const other = path.join(os.tmpdir(), `icrs-test-lock-${process.pid}.db`);
  deleteDb(other);
  const db2 = openDb(other);
  seed(db2, { log: () => {}, writeSample: false });
  const demo = db2.prepare("SELECT COUNT(*) AS n FROM users WHERE role != 'admin'").get().n;
  // One account already has its own password: it is kept.
  db2.prepare("UPDATE users SET password_hash = ? WHERE username = 'dr.khalid'").run(auth.hashPassword('own-pass-1'));
  assert.equal(lockDefaultPasswords(db2), demo - 1);
  assert.equal(auth.login(db2, 'student', '123456'), null);
  assert.equal(auth.login(db2, 'dr.khalid', 'own-pass-1').username, 'dr.khalid');
  assert.ok(db2.prepare("SELECT COUNT(*) AS n FROM schedules").get().n > 0, 'their data stays');
  assert.equal(lockDefaultPasswords(db2), 0);
  db2.close();
  deleteDb(other);
});

test('administrators manage users, enrollments and rooms', async () => {
  const admin = adminLogin();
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

// ---- Accounts and passwords -------------------------------------------------------------------
// An account made directly in the database with a known password (username = its university email).
function makeAccount(email, password, role = 'student') {
  const { lastInsertRowid } = db.prepare('INSERT INTO users (username, name, role, email, password_hash) VALUES (?, ?, ?, ?, ?)')
    .run(email, 'Account Test', role, email, auth.hashPassword(password));
  return Number(lastInsertRowid);
}
const sessionsOf = id => db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(id).n;

test('administrators edit accounts whose username is an email, and a new password signs them out', async () => {
  const admin = adminLogin();
  const id = makeAccount('202400001@stu.jazanu.edu.sa', 'first123');
  await login('202400001@stu.jazanu.edu.sa', 'first123');
  assert.equal(sessionsOf(id), 1);
  const renamed = await call(admin, 'PUT', `/api/admin/users/${id}`, { name: 'Renamed By Admin' });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.data));
  assert.equal(db.prepare('SELECT name FROM users WHERE id = ?').get(id).name, 'Renamed By Admin');
  assert.equal(sessionsOf(id), 1, 'a rename keeps them signed in');
  assert.equal((await call(admin, 'PUT', `/api/admin/users/${id}`, { password: 'second123' })).status, 200);
  assert.equal(sessionsOf(id), 0, 'a new password signs them out');
  assert.equal((await call(null, 'POST', '/api/login', { username: '202400001@stu.jazanu.edu.sa', password: 'second123' })).status, 200);

  // The administrator account itself (its username has an "@" too) can be edited.
  const boss = db.prepare("SELECT id FROM users WHERE username = 'hmdmyr-ICRS-ad@s'").get();
  assert.equal((await call(admin, 'PUT', `/api/admin/users/${boss.id}`, { email: 'boss@jazanu.edu.sa' })).status, 200);
  // Spaces are still refused.
  assert.equal((await call(admin, 'PUT', `/api/admin/users/${id}`, { username: 'has space' })).data.error, 'invalid_username');
});

test('signing in pauses after five wrong passwords for an account, even with the right one', async () => {
  const email = '202400002@stu.jazanu.edu.sa';
  makeAccount(email, 'right123');
  const tries = [];
  for (let i = 0; i < 5; i++) tries.push(await call(null, 'POST', '/api/login', { username: email, password: `wrong${i}` }));
  assert.deepEqual(tries.map(r => r.status), [401, 401, 401, 401, 429]);
  assert.deepEqual(tries.slice(0, 4).map(r => r.data.left), [4, 3, 2, 1]);
  assert.equal(tries[4].data.error, 'too_many_attempts');
  assert.equal(tries[4].data.minutes, 15);
  const right = await call(null, 'POST', '/api/login', { username: email.toUpperCase(), password: 'right123' });
  assert.equal(right.status, 429, 'paused even with the right password (and any letter case)');
  // Other accounts are not affected.
  assert.equal((await call(null, 'POST', '/api/login', { username: 'student', password: '123456' })).status, 200);

  // Username and email of one account share the count; resetting the password by email ends the pause.
  const id = Number(db.prepare("INSERT INTO users (username, name, role, email, password_hash) VALUES ('lock.user', 'Lock Test', 'instructor', 'lockuser@jazanu.edu.sa', ?)")
    .run(auth.hashPassword('right123')).lastInsertRowid);
  const mixed = [];
  for (const name of ['lock.user', 'LOCKUSER@jazanu.edu.sa', 'lock.user', 'lockuser@jazanu.edu.sa', 'Lock.User']) {
    mixed.push((await call(null, 'POST', '/api/login', { username: name, password: 'nope' })).status);
  }
  assert.deepEqual(mixed, [401, 401, 401, 401, 429]);
  await call(null, 'POST', '/api/password/forgot', { email: 'lockuser@jazanu.edu.sa' });
  const reset = await call(null, 'POST', '/api/password/reset', { email: 'lockuser@jazanu.edu.sa', code: codeOf(outbox.at(-1)), password: 'brandnew1' });
  assert.equal(reset.status, 200);
  assert.equal((await call(null, 'POST', '/api/login', { username: 'lock.user', password: 'brandnew1' })).status, 200, 'no longer paused');
  assert.equal(sessionsOf(id), 2);
});

test('forgot password: a code by email, then a new password; unknown emails look the same', async () => {
  const email = '202400003@stu.jazanu.edu.sa';
  const id = makeAccount(email, 'old12345');
  const old = await login(email, 'old12345');

  // An email with no account: the same answer, and nothing is sent.
  const sentBefore = outbox.length;
  const unknown = await call(null, 'POST', '/api/password/forgot', { email: '202499999@stu.jazanu.edu.sa' });
  assert.equal(unknown.status, 200);
  assert.deepEqual(Object.keys(unknown.data).sort(), ['delivery', 'email', 'from', 'minutes', 'resendSeconds']);
  assert.equal(outbox.length, sentBefore);
  assert.equal((await call(null, 'POST', '/api/password/reset', { email: '202499999@stu.jazanu.edu.sa', code: '1234', password: 'new12345' })).data.error, 'code_wrong');
  assert.equal((await call(null, 'POST', '/api/password/forgot', { email: 'not-an-email' })).data.error, 'email_format');

  const start = await call(null, 'POST', '/api/password/forgot', { email: email.toUpperCase() });
  assert.deepEqual(Object.keys(start.data).sort(), Object.keys(unknown.data).sort());
  const sent = outbox.at(-1);
  assert.equal(sent.to, email);
  const code = codeOf(sent);
  assert.equal((await call(null, 'POST', '/api/password/forgot', { email })).data.error, 'code_wait');
  // A weak password is refused without using up a try; a wrong code uses one.
  assert.equal((await call(null, 'POST', '/api/password/reset', { email, code, password: 'short' })).data.error, 'weak_new_password');
  const wrong = await call(null, 'POST', '/api/password/reset', { email, code: code === '0000' ? '1111' : '0000', password: 'new12345' });
  assert.deepEqual([wrong.data.error, wrong.data.left], ['code_wrong', 4]);
  const done = await call(null, 'POST', '/api/password/reset', { email, code, password: 'new12345' });
  assert.equal(done.status, 200);
  assert.ok(done.headers.get('set-cookie').startsWith('icrs_session='));
  assert.equal((await call(old, 'GET', '/api/me')).status, 401, 'devices signed in before are signed out');
  assert.equal(sessionsOf(id), 1);
  assert.equal((await call(null, 'POST', '/api/login', { username: email, password: 'old12345' })).status, 401);
  assert.equal((await call(null, 'POST', '/api/login', { username: email, password: 'new12345' })).status, 200);
  assert.equal((await call(null, 'POST', '/api/password/reset', { email, code, password: 'again1234' })).data.error, 'reset_not_found', 'a code works once');
});

test('ten wrong codes in a day lock that email\'s codes for the rest of the day', async () => {
  const email = '202400005@stu.jazanu.edu.sa';
  makeAccount(email, 'safe1234');
  await call(null, 'POST', '/api/password/forgot', { email });
  const code = codeOf(outbox.at(-1));
  const other = code === '0000' ? '1111' : '0000';
  for (let i = 0; i < 5; i++) await call(null, 'POST', '/api/password/reset', { email, code: other, password: 'new12345' });
  // A second code a minute later: five more wrong tries reach the daily cap.
  const aMinuteAgo = () => db.prepare('UPDATE password_resets SET sent_at = ? WHERE email = ?').run(Date.now() - 61000, email);
  aMinuteAgo();
  await call(null, 'POST', '/api/password/forgot', { email });
  const second = codeOf(outbox.at(-1));
  for (let i = 0; i < 5; i++) await call(null, 'POST', '/api/password/reset', { email, code: second === '0000' ? '1111' : '0000', password: 'new12345' });
  // Now even a fresh, right code is refused until the day is over, and no more codes are sent.
  aMinuteAgo();
  db.prepare('UPDATE password_resets SET attempts = 0 WHERE email = ?').run(email);
  const locked = await call(null, 'POST', '/api/password/forgot', { email });
  assert.equal(locked.data.error, 'code_locked_day');
  assert.ok(locked.data.hours >= 23 && locked.data.hours <= 24);
  assert.equal((await call(null, 'POST', '/api/password/reset', { email, code: second, password: 'new12345' })).data.error, 'code_locked_day');
  assert.equal((await call(null, 'POST', '/api/login', { username: email, password: 'safe1234' })).status, 200, 'the password is unchanged');
});

test('signed-in people change their password with the current one; other devices are signed out', async () => {
  const email = '202400004@stu.jazanu.edu.sa';
  const id = makeAccount(email, 'mine1234');
  const here = await login(email, 'mine1234');
  const phone = await login(email, 'mine1234');
  const change = body => call(here, 'POST', '/api/me/password', body);
  assert.equal((await change({ current: 'nope1234', password: 'next1234' })).data.error, 'wrong_current_password');
  assert.equal((await change({ current: 'mine1234', password: 'short' })).data.error, 'weak_new_password');
  assert.equal((await change({ current: 'mine1234', password: 'mine1234' })).data.error, 'same_password');
  const ok = await change({ current: 'mine1234', password: 'next1234' });
  assert.deepEqual(ok.data, { ok: true, signedOut: 1 });
  assert.equal((await call(here, 'GET', '/api/me')).status, 200, 'this device stays signed in');
  assert.equal((await call(phone, 'GET', '/api/me')).status, 401, 'the other device is signed out');
  assert.equal(sessionsOf(id), 1);
  assert.equal((await call(null, 'POST', '/api/login', { username: email, password: 'next1234' })).status, 200);
  assert.equal((await call(null, 'POST', '/api/me/password', { current: 'x', password: 'y' })).status, 401);
});

test('code emails are capped per visitor address and per day', async () => {
  const send = (email, address) => fetch(`${base}/api/register/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(address ? { 'CF-Connecting-IP': address } : {}) },
    body: JSON.stringify({ email, name: 'Cap Test', password: 'secret123' }),
  }).then(async r => ({ status: r.status, data: await r.json() }));
  const fill = (ip, n, delivered = 1) => {
    const add = db.prepare('INSERT INTO mail_log (ip, kind, delivered, at) VALUES (?, ?, ?, ?)');
    db.exec('BEGIN');
    for (let i = 0; i < n; i++) add.run(ip, 'signup', delivered, Date.now() - 1000);
    db.exec('COMMIT');
  };
  try {
    // 30 code emails asked from one address within the hour: that address waits; others do not.
    fill('203.0.113.9', 30);
    const capped = await send('202400010@stu.jazanu.edu.sa', '203.0.113.9');
    assert.equal(capped.status, 429);
    assert.equal(capped.data.error, 'too_many_codes_ip');
    assert.ok(capped.data.minutes >= 1 && capped.data.minutes <= 60);
    assert.equal((await send('202400011@stu.jazanu.edu.sa', '198.51.100.7')).status, 200);
    // Password reset codes count too.
    const reset = await fetch(`${base}/api/password/forgot`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.9' },
      body: JSON.stringify({ email: 'student@stu.jazanu.edu.sa' }),
    });
    assert.equal(reset.status, 429);

    // 300 delivered in the last day across everyone: no more until the next day.
    db.prepare('DELETE FROM mail_log').run();
    fill('192.0.2.1', 300);
    const daily = await send('202400012@stu.jazanu.edu.sa', '198.51.100.8');
    assert.deepEqual([daily.status, daily.data.error], [429, 'mail_daily_limit']);
  } finally {
    db.prepare('DELETE FROM mail_log').run();
  }
});

test('requests whose owner or room was deleted stay in the trash with the reason, without a server error', async () => {
  const admin = adminLogin();
  const adminId = db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
  const userId = name => db.prepare('SELECT id FROM users WHERE username = ?').get(name).id;
  const ownerId = makeAccount('202400020@stu.jazanu.edu.sa', 'owner123');
  const temp = await call(admin, 'POST', '/api/admin/rooms', { room_no: 'S399', name_en: 'Temp Room', type: 'classroom', capacity: 20 });
  const past = addDays(today(), -3);
  const add = db.prepare(`INSERT INTO reservations (user_id, classroom_id, date, start_time, end_time, purpose, status, decided_by)
    VALUES (?, ?, ?, '10:00', '11:00', 'Old meeting', 'approved', ?)`);
  const ownerGone = Number(add.run(ownerId, roomId('G091'), past, adminId).lastInsertRowid);
  const roomGone = Number(add.run(userId('student'), temp.data.id, past, adminId).lastInsertRowid);
  const fine = Number(add.run(userId('student2'), roomId('G091'), past, adminId).lastInsertRowid);
  for (const id of [ownerGone, roomGone, fine]) assert.equal((await call(admin, 'DELETE', `/api/admin/reservations/${id}`)).status, 200);
  assert.equal((await call(admin, 'DELETE', `/api/admin/users/${ownerId}`)).status, 200);
  assert.equal((await call(admin, 'DELETE', `/api/admin/rooms/${temp.data.id}`)).status, 200);

  const bin = (await call(admin, 'GET', '/api/admin/reservations/trash')).data.items;
  assert.deepEqual([ownerGone, roomGone, fine].map(id => bin.find(x => x.id === id).gone), ['user', 'room', null]);
  const restore = body => call(admin, 'POST', '/api/admin/reservations/restore', body);
  const one = await restore({ id: ownerGone });
  assert.deepEqual([one.status, one.data.error], [409, 'restore_user_gone']);
  assert.equal((await restore({ id: roomGone })).data.error, 'restore_room_gone');
  const all = await restore({ all: true });
  assert.equal(all.status, 200);
  assert.equal(all.data.skipped, 2);
  assert.ok(db.prepare('SELECT 1 FROM reservations WHERE id = ?').get(fine), 'the other request came back');
});
