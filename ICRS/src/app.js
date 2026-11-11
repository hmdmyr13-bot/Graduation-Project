// Application layer of the 3-tier architecture: a JSON API under /api plus the static
// front end in /public.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, transaction } from './db.js';
import { HttpError, bad } from './http.js';
import * as auth from './auth.js';
import * as accounts from './accounts.js';
import * as avail from './availability.js';
import * as booking from './reservations.js';
import * as timetable from './timetable.js';
import { notify } from './notify.js';
import { createLoginGuard, clientIp, LOGIN_LIMITS } from './guard.js';
import { today, nowTime, isDate, toMin, fromMin, dayOfWeek } from './time.js';

const PUBLIC_DIR = path.join(ROOT, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
};
const COOKIE = 'icrs_session';
const MAX_BODY = 12 * 1024 * 1024; // room for an Excel timetable sent as base64
const ROLES = ['student', 'instructor', 'admin'];
const TYPES = ['classroom', 'lab', 'grad_lab', 'research_lab'];
const SEARCH_DURATIONS = [30, 60, 90, 120, 180]; // minutes offered by the smart search by room
const STATUSES = ['pending', 'approved', 'rejected', 'cancelled'];

const LECTURE_SELECT = `
  SELECT s.id, s.classroom_id, s.day_of_week, s.start_time, s.end_time, s.course_code, s.section, s.activity, s.group_no,
         s.instructor_id, c.name AS course_name, COALESCE(u.name, s.instructor_name) AS instructor,
         cl.room_no, cl.name_ar, cl.name_en, cl.building
  FROM schedules s
  JOIN classrooms cl ON cl.id = s.classroom_id
  LEFT JOIN courses c ON c.code = s.course_code
  LEFT JOIN users u ON u.id = s.instructor_id`;

const plusOne = t => fromMin(toMin(t) + 1);
const byStart = list => [...list].sort((a, b) => a.start_time.localeCompare(b.start_time));
const publicUser = u => ({ id: u.id, username: u.username, name: u.name, role: u.role, email: u.email });

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const sessionCookie = (token, maxAge) => `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`;

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'too_large'));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      if (!String(req.headers['content-type']).includes('application/json')) return reject(new HttpError(415, 'json_required'));
      try {
        const body = JSON.parse(text);
        resolve(body && typeof body === 'object' ? body : {});
      } catch {
        reject(bad('invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(pathname, res) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (rel === '/') rel = '/index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

function pick(body, keys) {
  const out = {};
  for (const k of keys) if (body[k] !== undefined) out[k] = body[k];
  return out;
}

function roomInput(body, existing = {}) {
  const v = { ...existing, ...pick(body, ['room_no', 'name_ar', 'name_en', 'type', 'capacity', 'maintenance', 'maintenance_note', 'maintenance_until']) };
  v.room_no = String(v.room_no ?? '').trim().toUpperCase();
  if (!/^[A-Z]\d{2,4}$/.test(v.room_no)) throw bad('invalid_room_no');
  v.building = v.room_no[0];
  v.name_ar = String(v.name_ar ?? '').trim();
  v.name_en = String(v.name_en ?? '').trim();
  if (!v.name_ar && !v.name_en) throw bad('invalid_room_name');
  v.name_ar ||= v.name_en;
  v.name_en ||= v.name_ar;
  if (!TYPES.includes(v.type)) throw bad('invalid_type');
  v.capacity = Number(v.capacity);
  if (!Number.isInteger(v.capacity) || v.capacity < 1 || v.capacity > 1000) throw bad('invalid_capacity');
  v.maintenance = v.maintenance && v.maintenance !== '0' ? 1 : 0;
  v.maintenance_note = v.maintenance ? String(v.maintenance_note ?? '').trim().slice(0, 200) || null : null;
  v.maintenance_until = v.maintenance && v.maintenance_until ? v.maintenance_until : null;
  if (v.maintenance_until && !isDate(v.maintenance_until)) throw bad('invalid_date');
  return v;
}

function userInput(body, existing = {}) {
  const v = { username: existing.username, name: existing.name, role: existing.role, email: existing.email ?? null };
  for (const k of ['username', 'name', 'role', 'email']) {
    if (body[k] !== undefined) v[k] = typeof body[k] === 'string' ? body[k].trim() : body[k];
  }
  // Accounts made by sign-up use their university email as the username, and the administrator's
  // username has an "@" too, so "@" is allowed (no spaces).
  if (!/^[A-Za-z0-9._@-]{3,100}$/.test(v.username || '')) throw bad('invalid_username');
  if (!v.name || v.name.length < 2 || v.name.length > 80) throw bad('invalid_name');
  if (!ROLES.includes(v.role)) throw bad('invalid_role');
  v.email = v.email || null;
  if (v.email && !/^[^\s@]+@[^\s@]+$/.test(v.email)) throw bad('invalid_email');
  return v;
}

// "COMP 582-A, COMP 555" → [{ code: 'COMP 582', section: 'A' }, { code: 'COMP 555', section: 'A' }]
function parseEnrollments(text) {
  const out = [];
  for (const part of String(text ?? '').split(/[,\n،;]+/).map(s => s.trim()).filter(Boolean)) {
    const m = part.match(/^([A-Za-z]{2,5})\s*-?\s*(\d{3})(?:\s*[-/:]\s*([A-Za-z0-9]{1,3}))?$/);
    if (!m) throw bad('invalid_enrollment', { value: part });
    const code = `${m[1].toUpperCase()} ${m[2]}`;
    if (!out.some(e => e.code === code)) out.push({ code, section: (m[3] || 'A').toUpperCase() });
  }
  return out;
}

export function createApp(db, { loginLimits = LOGIN_LIMITS } = {}) {
  const routes = [];
  const guard = createLoginGuard(loginLimits);
  const on = (method, pattern, handler, access = 'user') => {
    const keys = [];
    const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)'))}$`);
    routes.push({ method, re, keys, handler, access });
  };

  const allRooms = () => db.prepare('SELECT * FROM classrooms ORDER BY room_no').all();
  // Buildings in the order of the source room list (G, F, S) rather than alphabetically.
  const buildingOrder = () => db.prepare('SELECT building FROM classrooms GROUP BY building ORDER BY MIN(id)').all().map(r => r.building);
  const roomOr404 = id => {
    const room = db.prepare('SELECT * FROM classrooms WHERE id = ?').get(Number(id) || 0);
    if (!room) throw new HttpError(404, 'room_not_found');
    return room;
  };
  const unread = userId => db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND is_read = 0').get(userId).n;
  const statusCounts = (rooms, day, time) => {
    const counts = { available: 0, busy: 0, pending: 0, faulty: 0 };
    for (const r of rooms) counts[avail.statusOf(r, day, time, plusOne(time)).status]++;
    return counts;
  };

  // ---- Authentication -------------------------------------------------------------------
  // Wrong passwords are counted (see guard.js): after five for one account from one address, signing in
  // to it from there pauses for 15 minutes, even with the right password.
  // Tries are counted per account, whether it is typed as its username or its email.
  const guardKey = typed => {
    const id = db.prepare('SELECT id FROM users WHERE username = ? OR lower(email) = lower(?) ORDER BY username = ? DESC LIMIT 1')
      .get(typed, typed, typed)?.id;
    return id ? `user:${id}` : typed;
  };
  on('POST', '/api/login', ({ req, body, res }) => {
    const username = String(body.username ?? '').trim();
    const ip = clientIp(req);
    const key = guardKey(username);
    guard.check(key, ip);
    const user = auth.login(db, username, String(body.password ?? ''));
    if (!user) {
      const left = guard.fail(key, ip);
      if (left === 0) throw new HttpError(429, 'too_many_attempts', { minutes: loginLimits.minutes });
      throw new HttpError(401, 'bad_credentials', { left, minutes: loginLimits.minutes });
    }
    guard.success(key, ip);
    res.setHeader('Set-Cookie', sessionCookie(auth.createSession(db, user.id), auth.SESSION_SECONDS));
    return { user: publicUser(user) };
  }, 'public');

  // Sign-up with a university email: details → code by email → account (and signed in).
  on('POST', '/api/register/start', ({ req, body }) => accounts.startSignup(db, body, { ip: clientIp(req) }), 'public');
  on('POST', '/api/register/resend', ({ req, body }) => accounts.resendCode(db, body, { ip: clientIp(req) }), 'public');
  on('POST', '/api/register/verify', ({ body, res }) => {
    const user = accounts.verifySignup(db, body);
    res.setHeader('Set-Cookie', sessionCookie(auth.createSession(db, user.id), auth.SESSION_SECONDS));
    return { user: publicUser(user) };
  }, 'public');

  // Forgot password: a code to the account's email, then the code and a new password (and signed in).
  on('POST', '/api/password/forgot', ({ req, body }) => accounts.startReset(db, body, { ip: clientIp(req) }), 'public');
  on('POST', '/api/password/reset', ({ req, body, res }) => {
    const user = accounts.finishReset(db, body);
    guard.success(`user:${user.id}`, clientIp(req)); // the emailed code proved it is theirs: wrong tries are forgiven
    res.setHeader('Set-Cookie', sessionCookie(auth.createSession(db, user.id), auth.SESSION_SECONDS));
    return { user: publicUser(user) };
  }, 'public');

  // Change password while signed in (needs the current one; wrong ones count like wrong sign-ins).
  on('POST', '/api/me/password', ({ req, user, body, token }) => {
    const ip = clientIp(req);
    const key = `user:${user.id}`;
    guard.check(key, ip);
    try {
      const done = accounts.changePassword(db, user, body, token);
      guard.success(key, ip);
      return done;
    } catch (err) {
      if (err.code === 'wrong_current_password') {
        const left = guard.fail(key, ip);
        if (left === 0) throw new HttpError(429, 'too_many_attempts', { minutes: loginLimits.minutes });
      }
      throw err;
    }
  });

  on('POST', '/api/logout', ({ token, res }) => {
    if (token) auth.destroySession(db, token);
    res.setHeader('Set-Cookie', sessionCookie('', 0));
    return { ok: true };
  }, 'public');

  on('GET', '/api/me', ({ user }) => ({
    user: publicUser(user),
    unread: unread(user.id),
    pending: user.role === 'admin' ? db.prepare("SELECT COUNT(*) AS n FROM reservations WHERE status = 'pending'").get().n : 0,
  }));

  // ---- Rooms, search and schedules ------------------------------------------------------
  on('GET', '/api/meta', () => ({
    buildings: buildingOrder(),
    types: TYPES,
    bookingHours: { start: avail.BOOK_START, end: avail.BOOK_END },
    viewHours: { start: avail.VIEW_START, end: avail.VIEW_END },
  }));

  on('GET', '/api/rooms/status', ({ query }) => {
    const date = isDate(query.date) ? query.date : today();
    const time = /^\d{2}:\d{2}$/.test(query.time ?? '') ? query.time : nowTime();
    const day = avail.loadDay(db, date);
    const rooms = allRooms().map(room => ({ ...room, ...avail.statusOf(room, day, time, plusOne(time)) }));
    return { date, time, rooms };
  });

  on('GET', '/api/rooms/:id', ({ params, query }) => {
    const room = roomOr404(params.id);
    const date = isDate(query.date) ? query.date : today();
    const day = avail.loadDay(db, date);
    const b = day.byRoom.get(room.id) || { lectures: [], reservations: [] };
    const time = nowTime();
    const todayDay = date === today() ? day : avail.loadDay(db, today());
    return {
      room,
      date,
      faulty: avail.underMaintenance(room, date),
      lectures: byStart(b.lectures),
      reservations: byStart(b.reservations),
      free: avail.freeSlots(room, day),
      weekly: db.prepare(`${LECTURE_SELECT} WHERE s.classroom_id = ? ORDER BY s.day_of_week, s.start_time`).all(room.id),
      now: avail.statusOf(room, todayDay, time, plusOne(time)),
    };
  });

  on('GET', '/api/search', ({ query, user }) => {
    const q = {
      date: query.date, start: query.start, end: query.end,
      attendees: query.attendees ? Number(query.attendees) : null,
      type: TYPES.includes(query.type) ? query.type : null,
      building: query.building || null,
    };
    booking.validateWindow(q);
    if (q.attendees !== null && (!Number.isInteger(q.attendees) || q.attendees < 1)) throw bad('invalid_attendees');
    // Students book at least two hours ahead: a sooner window lists no rooms, only the earliest allowed time.
    if (user.role !== 'student') return avail.search(db, q);
    const notBefore = booking.studentEarliest();
    const mine = booking.activeRoomsOf(db, user.id);
    const limit = { max: booking.STUDENT_ACTIVE_LIMIT, used: booking.activeCountOf(db, user.id) };
    if (booking.startsBefore(q, notBefore)) {
      return { query: q, available: [], unavailable: [], tooSmall: 0, alternatives: [], mine, limit, tooSoon: { ...notBefore, hours: booking.STUDENT_NOTICE_HOURS } };
    }
    return { ...avail.search(db, q, { notBefore }), mine, limit };
  });

  // Smart search by room: type a room code (G188, g-91, …) and get its three nearest free times.
  on('GET', '/api/search/room', ({ query, user }) => {
    const typed = String(query.room ?? '').trim();
    const room = typed && db.prepare('SELECT * FROM classrooms WHERE upper(room_no) = ?').get(timetable.normalizeRoom(typed));
    if (!room) throw new HttpError(404, 'room_code_not_found', { room: typed });
    const duration = Number(query.duration || 60);
    if (!SEARCH_DURATIONS.includes(duration)) throw bad('invalid_duration');
    if (user.role !== 'student') return avail.nextFreeTimes(db, room, { duration });
    // For students: times from two hours ahead, and their own request for this room if one is still open.
    const result = avail.nextFreeTimes(db, room, { duration, notBefore: booking.studentEarliest() });
    return { ...result, mine: booking.activeRoomsOf(db, user.id).find(a => a.classroom_id === room.id) || null, noticeHours: booking.STUDENT_NOTICE_HOURS,
      limit: { max: booking.STUDENT_ACTIVE_LIMIT, used: booking.activeCountOf(db, user.id) } };
  });

  on('GET', '/api/my/schedule', ({ user }) => {
    if (user.role === 'instructor') {
      return { lectures: db.prepare(`${LECTURE_SELECT} WHERE s.instructor_id = ? ORDER BY s.day_of_week, s.start_time`).all(user.id) };
    }
    if (user.role === 'student') {
      return {
        lectures: db.prepare(`${LECTURE_SELECT}
          JOIN enrollments e ON e.course_code = s.course_code AND e.section = s.section AND e.user_id = ?
          ORDER BY s.day_of_week, s.start_time`).all(user.id),
      };
    }
    return { lectures: [] };
  });

  // ---- Reservations ---------------------------------------------------------------------
  on('GET', '/api/my/reservations', ({ user }) => ({
    reservations: db.prepare(`${booking.SELECT} WHERE r.user_id = ? ORDER BY r.date DESC, r.start_time DESC`).all(user.id),
  }));

  on('POST', '/api/reservations', ({ user, body }) => booking.createReservation(db, user, body));
  on('POST', '/api/reservations/:id/cancel', ({ user, params, body }) => booking.cancelReservation(db, user, params.id, body.note));

  on('GET', '/api/dashboard', ({ user }) => {
    const date = today();
    const time = nowTime();
    const upcoming = db.prepare(`${booking.SELECT}
      WHERE r.user_id = ? AND r.status IN ('pending', 'approved') AND (r.date > ? OR (r.date = ? AND r.end_time > ?))
      ORDER BY r.date, r.start_time LIMIT 5`).all(user.id, date, date, time);
    return { date, time, dow: dayOfWeek(date), counts: statusCounts(allRooms(), avail.loadDay(db, date), time), upcoming };
  });

  on('GET', '/api/notifications', ({ user }) => ({
    items: db.prepare('SELECT id, kind, data, is_read, created_at FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 30')
      .all(user.id).map(n => ({ ...n, data: JSON.parse(n.data) })),
    unread: unread(user.id),
  }));

  on('POST', '/api/notifications/read', ({ user }) => {
    db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(user.id);
    return { ok: true };
  });

  // ---- Administration -------------------------------------------------------------------
  on('GET', '/api/admin/stats', () => {
    const rooms = allRooms();
    const date = today();
    const minutes = new Map();
    for (const s of db.prepare('SELECT classroom_id, start_time, end_time FROM schedules WHERE day_of_week BETWEEN 0 AND 4').all()) {
      minutes.set(s.classroom_id, (minutes.get(s.classroom_id) || 0) + toMin(s.end_time) - toMin(s.start_time));
    }
    const WEEK_MINUTES = 5 * 8 * 60; // Sunday–Thursday, 08:00–16:00
    const groupBy = (key, order) => {
      const groups = new Map();
      for (const r of rooms) {
        const g = groups.get(r[key]) || { key: r[key], rooms: 0, minutes: 0 };
        g.rooms++;
        g.minutes += minutes.get(r.id) || 0;
        groups.set(r[key], g);
      }
      return [...groups.values()]
        .sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key))
        .map(g => ({ key: g.key, rooms: g.rooms, hours: Math.round(g.minutes / 60), pct: Math.round((100 * g.minutes) / (g.rooms * WEEK_MINUTES)) }));
    };
    return {
      now: statusCounts(rooms, avail.loadDay(db, date), nowTime()),
      totals: {
        rooms: rooms.length,
        lectures: db.prepare('SELECT COUNT(*) AS n FROM schedules').get().n,
        users: Object.fromEntries(db.prepare('SELECT role, COUNT(*) AS n FROM users GROUP BY role').all().map(r => [r.role, r.n])),
        idleRooms: rooms.filter(r => !minutes.get(r.id)).length,
      },
      reservations: Object.fromEntries(db.prepare('SELECT status, COUNT(*) AS n FROM reservations GROUP BY status').all().map(r => [r.status, r.n])),
      upcomingApproved: db.prepare("SELECT COUNT(*) AS n FROM reservations WHERE status = 'approved' AND date >= ?").get(date).n,
      byBuilding: groupBy('building', buildingOrder()),
      byType: groupBy('type', TYPES),
      topRooms: rooms.map(r => ({ id: r.id, room_no: r.room_no, name_ar: r.name_ar, name_en: r.name_en, hours: Math.round((minutes.get(r.id) || 0) / 6) / 10 }))
        .sort((a, b) => b.hours - a.hours).slice(0, 5),
      maintenance: rooms.filter(r => avail.underMaintenance(r, date)),
    };
  }, 'admin');

  on('GET', '/api/admin/reservations', ({ query }) => {
    const status = STATUSES.includes(query.status) ? query.status : null;
    const rows = status
      ? db.prepare(`${booking.SELECT} WHERE r.status = ? ORDER BY r.date, r.start_time`).all(status)
      : db.prepare(`${booking.SELECT} ORDER BY r.date DESC, r.start_time DESC`).all();
    const cache = new Map();
    for (const r of rows) {
      if (r.status === 'pending') r.conflicts = booking.conflictsOfRequest(db, r, cache);
      r.deletable = booking.isDeletable(r);
    }
    booking.purgeTrash(db);
    return { reservations: rows, trashCount: booking.trashCount(db), trashHours: booking.TRASH_HOURS };
  }, 'admin');

  // Cleaning up finished requests; deleted ones wait two hours in the trash, then they are gone for good.
  on('DELETE', '/api/admin/reservations/:id', ({ user, params }) => booking.deleteReservations(db, user, { id: params.id }), 'admin');
  on('POST', '/api/admin/reservations/cleanup', ({ user, body }) => booking.deleteReservations(db, user, { status: String(body.status ?? '') }), 'admin');
  on('GET', '/api/admin/reservations/trash', () => booking.trashList(db), 'admin');
  on('POST', '/api/admin/reservations/restore', ({ body }) => booking.restoreReservations(db, {
    all: body.all === true, last: body.last === true, id: body.id ?? null,
  }), 'admin');

  on('POST', '/api/admin/reservations/:id/decision', ({ user, params, body }) =>
    booking.decide(db, user, params.id, body.decision, body.note), 'admin');

  on('GET', '/api/admin/users', () => {
    const enrollments = new Map();
    for (const e of db.prepare('SELECT user_id, course_code, section FROM enrollments ORDER BY course_code').all()) {
      if (!enrollments.has(e.user_id)) enrollments.set(e.user_id, []);
      enrollments.get(e.user_id).push(`${e.course_code}-${e.section}`);
    }
    return {
      users: db.prepare("SELECT id, username, name, role, email, created_at FROM users ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'instructor' THEN 1 ELSE 2 END, name")
        .all().map(u => ({ ...u, enrollments: (enrollments.get(u.id) || []).join(', ') })),
    };
  }, 'admin');

  const saveEnrollments = (userId, role, text) => {
    if (text === undefined) return;
    const list = role === 'student' ? parseEnrollments(text) : [];
    db.prepare('DELETE FROM enrollments WHERE user_id = ?').run(userId);
    const add = db.prepare('INSERT INTO enrollments (user_id, course_code, section) VALUES (?, ?, ?)');
    for (const e of list) add.run(userId, e.code, e.section);
  };
  const uniqueUsername = fn => {
    try {
      return fn();
    } catch (err) {
      if (/UNIQUE/.test(err.message)) throw new HttpError(409, 'username_taken');
      throw err;
    }
  };

  on('POST', '/api/admin/users', ({ body }) => {
    const v = userInput(body);
    if (String(body.password ?? '').length < 6) throw bad('weak_password');
    return uniqueUsername(() => transaction(db, () => {
      const { lastInsertRowid } = db.prepare('INSERT INTO users (username, name, role, email, password_hash) VALUES (?, ?, ?, ?, ?)')
        .run(v.username, v.name, v.role, v.email, auth.hashPassword(String(body.password)));
      saveEnrollments(Number(lastInsertRowid), v.role, body.enrollments ?? '');
      return { id: Number(lastInsertRowid) };
    }));
  }, 'admin');

  on('PUT', '/api/admin/users/:id', ({ user, params, body, token }) => {
    const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(params.id) || 0);
    if (!existing) throw new HttpError(404, 'user_not_found');
    const v = userInput(body, existing);
    if (existing.id === user.id && v.role !== 'admin') throw bad('cannot_demote_self');
    const password = String(body.password ?? '');
    if (password && password.length < 6) throw bad('weak_password');
    return uniqueUsername(() => transaction(db, () => {
      db.prepare('UPDATE users SET username = ?, name = ?, role = ?, email = ? WHERE id = ?').run(v.username, v.name, v.role, v.email, existing.id);
      if (password) {
        db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(auth.hashPassword(password), existing.id);
        // A new password signs the account out everywhere (except this administrator's own session).
        db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(existing.id, token || '');
      }
      saveEnrollments(existing.id, v.role, v.role === 'student' ? body.enrollments : '');
      return { id: existing.id };
    }));
  }, 'admin');

  on('DELETE', '/api/admin/users/:id', ({ user, params }) => {
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(params.id) || 0);
    if (!target) throw new HttpError(404, 'user_not_found');
    if (target.id === user.id) throw bad('cannot_delete_self');
    transaction(db, () => {
      // Keep the instructor's name on the timetable after the account is gone.
      db.prepare('UPDATE schedules SET instructor_name = ?, instructor_id = NULL WHERE instructor_id = ?').run(target.name, target.id);
      db.prepare('DELETE FROM users WHERE id = ?').run(target.id);
    });
    return { ok: true };
  }, 'admin');

  const uniqueRoom = fn => {
    try {
      return fn();
    } catch (err) {
      if (/UNIQUE/.test(err.message)) throw new HttpError(409, 'room_taken');
      throw err;
    }
  };

  on('POST', '/api/admin/rooms', ({ body }) => {
    const v = roomInput(body);
    return uniqueRoom(() => {
      const { lastInsertRowid } = db.prepare(`INSERT INTO classrooms
        (room_no, building, name_ar, name_en, type, capacity, maintenance, maintenance_note, maintenance_until)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(v.room_no, v.building, v.name_ar, v.name_en, v.type, v.capacity, v.maintenance, v.maintenance_note, v.maintenance_until);
      return { id: Number(lastInsertRowid) };
    });
  }, 'admin');

  // Manage Maintenance Status: putting a room out of service warns everyone holding it.
  on('PUT', '/api/admin/rooms/:id', ({ params, body }) => {
    const existing = roomOr404(params.id);
    const v = roomInput(body, existing);
    return uniqueRoom(() => transaction(db, () => {
      db.prepare(`UPDATE classrooms SET room_no = ?, building = ?, name_ar = ?, name_en = ?, type = ?, capacity = ?,
        maintenance = ?, maintenance_note = ?, maintenance_until = ? WHERE id = ?`)
        .run(v.room_no, v.building, v.name_ar, v.name_en, v.type, v.capacity, v.maintenance, v.maintenance_note, v.maintenance_until, existing.id);
      let affected = 0;
      if (v.maintenance && !existing.maintenance) {
        const held = db.prepare(`SELECT * FROM reservations WHERE classroom_id = ? AND status IN ('pending', 'approved')
          AND date >= ? AND (? IS NULL OR date <= ?)`).all(existing.id, today(), v.maintenance_until, v.maintenance_until);
        for (const r of held) {
          notify(db, r.user_id, 'room_maintenance', { room: v.room_no, date: r.date, start: r.start_time, end: r.end_time, note: v.maintenance_note });
        }
        affected = held.length;
      }
      return { id: existing.id, affected };
    }));
  }, 'admin');

  on('DELETE', '/api/admin/rooms/:id', ({ params }) => {
    const room = roomOr404(params.id);
    db.prepare('DELETE FROM classrooms WHERE id = ?').run(room.id);
    return { ok: true };
  }, 'admin');

  // The current timetable: weekly lectures plus the upcoming bookings (approved or pending) that hold rooms.
  on('GET', '/api/admin/timetable', () => ({
    entries: db.prepare(`${LECTURE_SELECT} ORDER BY s.day_of_week, s.start_time, cl.room_no`).all(),
    reservations: db.prepare(`${booking.SELECT} WHERE r.status IN ('approved', 'pending')
      AND (r.date > ? OR (r.date = ? AND r.end_time > ?)) ORDER BY r.date, r.start_time`).all(today(), today(), nowTime()),
  }), 'admin');

  // Delete the whole timetable (say, between terms): every room is free again at every lecture time.
  // Bookings, rooms and courses are kept.
  on('DELETE', '/api/admin/timetable', () => {
    const { changes } = db.prepare('DELETE FROM schedules').run();
    return { deleted: Number(changes) };
  }, 'admin');

  // Body: { file: base64 of an .xlsx or .csv, name } or { csv: text }, plus mode = replace | append.
  const upload = body => (body.file != null ? { file: String(body.file), name: String(body.name ?? '') } : { csv: String(body.csv ?? '') });
  on('POST', '/api/admin/timetable/analyze', ({ body }) =>
    timetable.summarize(timetable.analyze(db, upload(body), body.mode || 'replace')), 'admin');

  on('POST', '/api/admin/timetable/import', ({ body }) =>
    timetable.importTimetable(db, upload(body), body.mode || 'replace'), 'admin');

  on('GET', '/api/admin/timetable.csv', ({ res }) => {
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="icrs-timetable-${today()}.csv"`,
    });
    res.end('﻿' + timetable.exportCsv(db));
  }, 'admin');

  // ---- Request handling -----------------------------------------------------------------
  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      return serveStatic(url.pathname, res);
    }
    const route = routes.find(r => r.method === req.method && r.re.test(url.pathname));
    if (!route) return sendJson(res, 404, { error: 'not_found' });

    const match = url.pathname.match(route.re);
    const params = Object.fromEntries(route.keys.map((k, i) => [k, decodeURIComponent(match[i + 1])]));
    const token = parseCookies(req.headers.cookie)[COOKIE];
    const user = token ? auth.userForToken(db, token) : null;
    if (route.access !== 'public' && !user) return sendJson(res, 401, { error: 'unauthorized' });
    if (route.access === 'admin' && user.role !== 'admin') return sendJson(res, 403, { error: 'forbidden' });

    const body = req.method === 'GET' ? {} : await readJson(req);
    const result = await route.handler({ req, res, params, query: Object.fromEntries(url.searchParams), body, user, token });
    if (!res.headersSent) sendJson(res, 200, result);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(err => {
      if (res.headersSent) return res.end();
      if (err instanceof HttpError) return sendJson(res, err.status, { error: err.code, ...err.extra });
      console.error(err);
      sendJson(res, 500, { error: 'server_error' });
    });
  });
  // Requests left in the trash for two hours are deleted for good, even when nobody opens the page.
  const purge = setInterval(() => {
    try {
      booking.purgeTrash(db);
    } catch {
      // the database may be closing
    }
  }, 5 * 60 * 1000);
  purge.unref();
  server.on('close', () => clearInterval(purge));
  return server;
}
