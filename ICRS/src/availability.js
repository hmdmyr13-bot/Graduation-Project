import { dayOfWeek, overlaps, toMin, fromMin, addDays, today, nowTime, WEEKEND } from './time.js';

// Reservations may be made inside this window; the day view shows VIEW_START..VIEW_END.
export const BOOK_START = '07:00';
export const BOOK_END = '22:00';
export const VIEW_START = '08:00';
export const VIEW_END = '20:00';

const EMPTY = { lectures: [], reservations: [] };

export function underMaintenance(room, date) {
  return !!room.maintenance && (!room.maintenance_until || date <= room.maintenance_until);
}

// Everything that occupies a room on one date: the weekly lectures for that weekday plus
// approved and pending reservations. Pending requests also block the slot so two people
// cannot ask for the same room at the same time.
export function loadDay(db, date) {
  const lectures = db.prepare(`
    SELECT s.id, s.classroom_id, s.course_code, s.section, s.start_time, s.end_time,
           c.name AS course_name, COALESCE(u.name, s.instructor_name) AS instructor
    FROM schedules s
    LEFT JOIN courses c ON c.code = s.course_code
    LEFT JOIN users u ON u.id = s.instructor_id
    WHERE s.day_of_week = ?`).all(dayOfWeek(date));
  const reservations = db.prepare(`
    SELECT r.id, r.classroom_id, r.user_id, r.start_time, r.end_time, r.purpose, r.status,
           u.name AS user_name, u.role AS user_role
    FROM reservations r JOIN users u ON u.id = r.user_id
    WHERE r.date = ? AND r.status IN ('approved', 'pending')`).all(date);

  const byRoom = new Map();
  const bucket = id => {
    if (!byRoom.has(id)) byRoom.set(id, { lectures: [], reservations: [] });
    return byRoom.get(id);
  };
  for (const l of lectures) bucket(l.classroom_id).lectures.push(l);
  for (const r of reservations) bucket(r.classroom_id).reservations.push(r);
  return { date, byRoom };
}

// Conflict detection: why a room cannot be used in [start, end) on day.date.
// `ignore` skips one reservation, so a pending request is not reported as conflicting with itself.
export function conflictsFor(room, day, start, end, { ignore = null } = {}) {
  const b = day.byRoom.get(room.id) || EMPTY;
  const out = [];
  if (underMaintenance(room, day.date)) {
    out.push({ type: 'maintenance', note: room.maintenance_note, until: room.maintenance_until });
  }
  for (const l of b.lectures) {
    if (overlaps(start, end, l.start_time, l.end_time)) {
      out.push({
        type: 'lecture', course_code: l.course_code, course_name: l.course_name, section: l.section,
        instructor: l.instructor, start: l.start_time, end: l.end_time,
      });
    }
  }
  for (const r of b.reservations) {
    if (r.id !== ignore && overlaps(start, end, r.start_time, r.end_time)) {
      out.push({
        type: 'reservation', status: r.status, purpose: r.purpose, user_name: r.user_name,
        user_role: r.user_role, start: r.start_time, end: r.end_time,
      });
    }
  }
  return out;
}

// Available / Busy / Faulty, plus "pending" when only an unapproved request holds the slot.
export function statusOf(room, day, start, end) {
  const c = conflictsFor(room, day, start, end);
  const faulty = c.find(x => x.type === 'maintenance');
  if (faulty) return { status: 'faulty', occupant: faulty };
  const busy = c.find(x => x.type === 'lecture') || c.find(x => x.type === 'reservation' && x.status === 'approved');
  if (busy) return { status: 'busy', occupant: busy };
  const pending = c.find(x => x.type === 'reservation');
  if (pending) return { status: 'pending', occupant: pending };
  return { status: 'available', occupant: null };
}

function busyIntervals(room, day) {
  const b = day.byRoom.get(room.id) || EMPTY;
  return [...b.lectures, ...b.reservations]
    .map(x => [toMin(x.start_time), toMin(x.end_time)])
    .sort((a, b) => a[0] - b[0]);
}

export function freeSlots(room, day, from = VIEW_START, to = VIEW_END) {
  if (underMaintenance(room, day.date)) return [];
  const stop = toMin(to);
  const slots = [];
  let cursor = toMin(from);
  for (const [s, e] of busyIntervals(room, day)) {
    if (e <= cursor) continue;
    if (s >= stop) break;
    if (s > cursor) slots.push([cursor, s]);
    cursor = Math.max(cursor, e);
  }
  if (cursor < stop) slots.push([cursor, stop]);
  return slots.map(([s, e]) => ({ start: fromMin(s), end: fromMin(e) }));
}

// Recommendation step: score each free room against the request so the best match is shown
// first. Rooms close to the group size waste fewer seats, rooms that are quiet that day
// spread the load across the building, and rooms that stay free afterwards let a meeting run over.
export function rankRooms(rooms, day, { end, attendees }) {
  return rooms.map(room => {
    const intervals = busyIntervals(room, day);
    const reasons = [];
    let score = 100;
    if (attendees) {
      const spare = (room.capacity - attendees) / room.capacity;
      score -= spare * 40;
      if (spare <= 0.35) reasons.push('fit');
    }
    const load = intervals.reduce((sum, [s, e]) => sum + (e - s), 0);
    score -= Math.min(load / 60, 8) * 2;
    if (load === 0) reasons.push('quiet');
    const next = intervals.find(([s]) => s >= toMin(end));
    if ((next ? next[0] : toMin(VIEW_END)) - toMin(end) >= 60) {
      score += 5;
      reasons.push('flexible');
    }
    return { ...room, score: Math.round(score), reasons };
  }).sort((a, b) => b.score - a.score || a.room_no.localeCompare(b.room_no));
}

// Earliest start (minutes) worth offering on `date`: from now on today, and never before `notBefore`
// ({ date, start }), the two hours' notice students must give. Infinity when the whole day is too early.
function earliestStart(date, notBefore = null) {
  let m = date !== today() ? 0 : Math.ceil(toMin(nowTime()) / 15) * 15;
  if (notBefore) {
    if (date < notBefore.date) return Infinity;
    if (date === notBefore.date) m = Math.max(m, toMin(notBefore.start));
  }
  return m;
}

// When nothing matches, look for the closest windows of the same length that day.
function nearbyWindows(rooms, day, start, end, notBefore) {
  const s0 = toMin(start);
  const len = toMin(end) - s0;
  const out = [];
  for (const shift of [30, -30, 60, -60, 90, -90, 120, -120, 180, -180, 240, -240]) {
    const s = s0 + shift;
    const e = s + len;
    if (s < Math.max(toMin(BOOK_START), earliestStart(day.date, notBefore)) || e > toMin(BOOK_END)) continue;
    const st = fromMin(s);
    const en = fromMin(e);
    const count = rooms.filter(r => statusOf(r, day, st, en).status === 'available').length;
    if (count) out.push({ date: day.date, start: st, end: en, count });
    if (out.length === 4) break;
  }
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

export function search(db, q, { notBefore = null } = {}) {
  const rooms = db.prepare('SELECT * FROM classrooms ORDER BY room_no').all();
  const day = loadDay(db, q.date);
  const matching = rooms.filter(r => (!q.type || r.type === q.type) && (!q.building || r.building === q.building));
  const fits = matching.filter(r => !q.attendees || r.capacity >= q.attendees);
  const available = [];
  const unavailable = [];
  for (const room of fits) {
    const st = statusOf(room, day, q.start, q.end);
    if (st.status === 'available') available.push(room);
    else unavailable.push({ ...room, status: st.status, occupant: st.occupant });
  }
  const ranked = rankRooms(available, day, q);
  return {
    query: q,
    available: ranked,
    unavailable,
    tooSmall: matching.length - fits.length,
    alternatives: ranked.length ? [] : nearbyWindows(fits, day, q.start, q.end, notBefore),
  };
}

// Smart search by room: the nearest windows of `duration` minutes when the room is free (no lecture,
// booking, pending request or maintenance), from now on, on working days. One window per free gap, so the
// suggestions are genuinely different times rather than 10:00, 10:15, 10:30 of the same gap.
export function nextFreeTimes(db, room, { duration = 60, count = 3, horizonDays = 21, notBefore = null } = {}) {
  const times = [];
  for (let i = 0; i <= horizonDays && times.length < count; i++) {
    const d = addDays(today(), i);
    if (WEEKEND.includes(dayOfWeek(d))) continue;
    for (const f of freeSlots(room, loadDay(db, d), BOOK_START, BOOK_END)) {
      const start = Math.max(toMin(f.start), earliestStart(d, notBefore));
      if (toMin(f.end) - start < duration) continue;
      times.push({ date: d, start: fromMin(start), end: fromMin(start + duration), freeUntil: f.end });
      if (times.length === count) break;
    }
  }
  const t = today();
  return {
    room,
    duration,
    times,
    maintenance: underMaintenance(room, t) ? { note: room.maintenance_note, until: room.maintenance_until } : null,
  };
}

// Offered when a booking conflicts: the same room at other times, and similar rooms at the
// requested time.
export function alternativesFor(db, room, { date, start, end }, attendees, notBefore = null) {
  const want = toMin(start);
  const len = toMin(end) - want;
  const times = [];
  for (let i = 0; i < 8 && times.length < 4; i++) {
    const d = addDays(date, i);
    if (i > 0 && WEEKEND.includes(dayOfWeek(d))) continue;
    const day = loadDay(db, d);
    const candidates = [];
    for (const f of freeSlots(room, day, BOOK_START, BOOK_END)) {
      const lo = Math.max(toMin(f.start), earliestStart(d, notBefore));
      const hi = toMin(f.end) - len;
      if (hi >= lo) candidates.push(Math.min(Math.max(want, lo), hi));
    }
    candidates.sort((a, b) => Math.abs(a - want) - Math.abs(b - want));
    for (const s of candidates.slice(0, 2)) {
      if (times.length < 4) times.push({ date: d, start: fromMin(s), end: fromMin(s + len) });
    }
  }

  const day = loadDay(db, date);
  const similar = db.prepare('SELECT * FROM classrooms WHERE id != ? AND type = ? AND capacity >= ?')
    .all(room.id, room.type, attendees || 1)
    .filter(r => statusOf(r, day, start, end).status === 'available');
  return { times, rooms: rankRooms(similar, day, { end, attendees }).slice(0, 4) };
}
