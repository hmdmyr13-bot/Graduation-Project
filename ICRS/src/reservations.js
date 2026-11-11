import { HttpError, bad } from './http.js';
import { isDate, isTime, toMin, fromMin, today, nowTime, addDays } from './time.js';
import { transaction } from './db.js';
import { notify, notifyAdmins } from './notify.js';
import * as avail from './availability.js';

const MAX_MINUTES = 360;
const MAX_DAYS_AHEAD = 90;
// A student holds at most two open bookings (pending or approved, not over yet). The Arabic text of
// err.limit_reached / search.limitReached says "two" in words: update it if this changes.
export const STUDENT_ACTIVE_LIMIT = 2;

export const SELECT = `
  SELECT r.*, cl.room_no, cl.name_ar, cl.name_en, cl.building, cl.capacity,
         u.name AS user_name, u.role AS user_role, u.username, d.name AS decided_by_name
  FROM reservations r
  JOIN classrooms cl ON cl.id = r.classroom_id
  JOIN users u ON u.id = r.user_id
  LEFT JOIN users d ON d.id = r.decided_by`;

const isUpcoming = r => r.date > today() || (r.date === today() && r.end_time > nowTime());

// Students book at least two hours ahead. The earliest moment they may book: now + 2 h, rounded up to
// five minutes, moved into booking hours (to 07:00, or to 07:00 the next day after 22:00).
export const STUDENT_NOTICE_HOURS = 2;
export function studentEarliest() {
  let date = today();
  let m = Math.ceil((toMin(nowTime()) + STUDENT_NOTICE_HOURS * 60) / 5) * 5;
  if (m >= 24 * 60) {
    date = addDays(date, 1);
    m -= 24 * 60;
  }
  if (m >= toMin(avail.BOOK_END)) {
    date = addDays(date, 1);
    m = 0;
  }
  return { date, start: fromMin(Math.max(m, toMin(avail.BOOK_START))) };
}
export const activeCountOf = (db, userId) => db.prepare(`SELECT date, end_time FROM reservations
  WHERE user_id = ? AND status IN ('pending', 'approved')`).all(userId).filter(isUpcoming).length;
export const startsBefore = ({ date, start }, limit) => date < limit.date || (date === limit.date && start < limit.start);

// A student's upcoming requests and bookings that still hold a room (pending, or approved and not over yet),
// one per room: the earliest. While one exists, that student cannot ask for the same room again.
export function activeRoomsOf(db, userId) {
  const rows = db.prepare(`SELECT classroom_id, status, date, start_time, end_time FROM reservations
    WHERE user_id = ? AND status IN ('pending', 'approved') ORDER BY date, start_time`).all(userId).filter(isUpcoming);
  const byRoom = new Map();
  for (const r of rows) {
    if (!byRoom.has(r.classroom_id)) byRoom.set(r.classroom_id, { classroom_id: r.classroom_id, status: r.status, date: r.date, start: r.start_time, end: r.end_time });
  }
  return [...byRoom.values()];
}

export function validateWindow({ date, start, end }, { booking = false } = {}) {
  if (!isDate(date)) throw bad('invalid_date');
  if (!isTime(start) || !isTime(end)) throw bad('invalid_time');
  if (start >= end) throw bad('time_order');
  if (start < avail.BOOK_START || end > avail.BOOK_END) {
    throw bad('outside_hours', { from: avail.BOOK_START, to: avail.BOOK_END });
  }
  if (toMin(end) - toMin(start) > MAX_MINUTES) throw bad('too_long', { hours: MAX_MINUTES / 60 });
  if (booking) {
    const d = today();
    const now = nowTime();
    // A window that has already begun can still be booked from now on (say a slot freed by a rejected
    // request): the answer carries the earliest start, rounded up to five minutes, for the form to use.
    if (date === d && start < now && end > now) {
      const from = fromMin(Math.ceil(toMin(now) / 5) * 5);
      if (from < end) throw bad('already_started', { from });
    }
    if (date < d || (date === d && start < now)) throw bad('in_past');
    if (date > addDays(d, MAX_DAYS_AHEAD)) throw bad('too_far', { days: MAX_DAYS_AHEAD });
  }
}

// Reserve Classroom use case, which always includes Check Booking Conflict.
// Instructors are confirmed straight away; student requests wait for an administrator.
export function createReservation(db, user, body) {
  const room = db.prepare('SELECT * FROM classrooms WHERE id = ?').get(Number(body.classroom_id) || 0);
  if (!room) throw new HttpError(404, 'room_not_found');
  const req = { date: body.date, start: body.start, end: body.end };
  validateWindow(req);
  const student = user.role === 'student';
  const notBefore = student ? studentEarliest() : null;
  if (student && startsBefore(req, notBefore)) {
    throw bad('too_soon', { hours: STUDENT_NOTICE_HOURS, date: notBefore.date, from: notBefore.start });
  }
  validateWindow(req, { booking: true });

  const purpose = String(body.purpose ?? '').trim();
  if (purpose.length < 3 || purpose.length > 200) throw bad('invalid_purpose');
  let attendees = null;
  if (body.attendees !== undefined && body.attendees !== null && body.attendees !== '') {
    attendees = Number(body.attendees);
    if (!Number.isInteger(attendees) || attendees < 1) throw bad('invalid_attendees');
    if (attendees > room.capacity) throw bad('capacity_exceeded', { capacity: room.capacity });
  }

  if (student) {
    const active = activeRoomsOf(db, user.id);
    // One request per room at a time: wait for the answer (a rejection frees the room for a new request),
    // and after an approval wait until that booking is over.
    const held = active.find(a => a.classroom_id === room.id);
    if (held) {
      throw bad(held.status === 'pending' ? 'room_request_pending' : 'room_booking_active',
        { room: room.room_no, date: held.date, start: held.start, end: held.end });
    }
    if (activeCountOf(db, user.id) >= STUDENT_ACTIVE_LIMIT) throw bad('limit_reached', { limit: STUDENT_ACTIVE_LIMIT });
  }

  return transaction(db, () => {
    const conflicts = avail.conflictsFor(room, avail.loadDay(db, req.date), req.start, req.end);
    if (conflicts.length) {
      throw new HttpError(409, 'conflict', { conflicts, alternatives: avail.alternativesFor(db, room, req, attendees, notBefore) });
    }
    const status = user.role === 'student' ? 'pending' : 'approved';
    const { lastInsertRowid } = db.prepare(`
      INSERT INTO reservations (user_id, classroom_id, date, start_time, end_time, purpose, attendees, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(user.id, room.id, req.date, req.start, req.end, purpose, attendees, status);
    if (status === 'pending') {
      notifyAdmins(db, 'request_new', { user: user.name, room: room.room_no, date: req.date, start: req.start, end: req.end });
    }
    return { id: Number(lastInsertRowid), status };
  });
}

// Conflicts a pending request would have if approved now (the timetable or maintenance may
// have changed since it was submitted).
export function conflictsOfRequest(db, r, dayCache = new Map()) {
  const room = db.prepare('SELECT * FROM classrooms WHERE id = ?').get(r.classroom_id);
  if (!dayCache.has(r.date)) dayCache.set(r.date, avail.loadDay(db, r.date));
  return avail.conflictsFor(room, dayCache.get(r.date), r.start_time, r.end_time, { ignore: r.id });
}

export function decide(db, admin, id, decision, note) {
  const r = db.prepare('SELECT * FROM reservations WHERE id = ?').get(Number(id) || 0);
  if (!r) throw new HttpError(404, 'reservation_not_found');
  if (!['approve', 'reject'].includes(decision)) throw bad('invalid_decision');
  if (r.status !== 'pending') throw bad('not_pending');
  const cleanNote = String(note ?? '').trim().slice(0, 200) || null;
  const room = db.prepare('SELECT room_no FROM classrooms WHERE id = ?').get(r.classroom_id);

  return transaction(db, () => {
    if (decision === 'approve') {
      if (!isUpcoming(r)) throw bad('in_past');
      const conflicts = conflictsOfRequest(db, r);
      if (conflicts.length) throw new HttpError(409, 'conflict', { conflicts });
    }
    const status = decision === 'approve' ? 'approved' : 'rejected';
    db.prepare(`UPDATE reservations SET status = ?, admin_note = ?, decided_by = ?,
      decided_at = datetime('now', 'localtime') WHERE id = ?`).run(status, cleanNote, admin.id, r.id);
    notify(db, r.user_id, status === 'approved' ? 'request_approved' : 'request_rejected',
      { room: room.room_no, date: r.date, start: r.start_time, end: r.end_time, note: cleanNote });
    return { id: r.id, status };
  });
}

// Owners cancel their own bookings; an administrator can cancel anyone's (an emergency, say) and give a
// reason, which is kept on the booking and sent to its owner. The slot is free again straight away.
export function cancelReservation(db, user, id, note) {
  const r = db.prepare('SELECT * FROM reservations WHERE id = ?').get(Number(id) || 0);
  if (!r) throw new HttpError(404, 'reservation_not_found');
  if (r.user_id !== user.id && user.role !== 'admin') throw new HttpError(403, 'forbidden');
  if (!['pending', 'approved'].includes(r.status)) throw bad('not_cancellable');
  if (!isUpcoming(r)) throw bad('in_past');
  if (r.user_id === user.id) {
    db.prepare("UPDATE reservations SET status = 'cancelled' WHERE id = ?").run(r.id);
    return { id: r.id, status: 'cancelled' };
  }
  const reason = String(note ?? '').trim().slice(0, 200) || null;
  db.prepare("UPDATE reservations SET status = 'cancelled', admin_note = COALESCE(?, admin_note) WHERE id = ?").run(reason, r.id);
  const room = db.prepare('SELECT room_no FROM classrooms WHERE id = ?').get(r.classroom_id);
  notify(db, r.user_id, 'cancelled_by_admin', { room: room.room_no, date: r.date, start: r.start_time, end: r.end_time, note: reason });
  return { id: r.id, status: 'cancelled' };
}

// ---- Cleaning up requests ----------------------------------------------------------------
// The administrator can delete finished requests one by one or a whole list at once. Deleted requests
// wait in the trash for two hours, where they can be restored (all, the last one, or one by one);
// after that they are deleted for good. Only finished requests can be deleted: a pending request or an
// approved booking that has not ended yet still holds a room, so it must be answered or cancelled first.
export const TRASH_HOURS = 2;
export const isDeletable = r => !(['pending', 'approved'].includes(r.status) && isUpcoming(r));

export function purgeTrash(db) {
  db.prepare("DELETE FROM reservations_trash WHERE deleted_at <= datetime('now', 'localtime', ?)").run(`-${TRASH_HOURS} hours`);
}

// what: { id } for one request, or { status } for a list: 'approved' | 'rejected' | 'cancelled' | 'pending' | 'all'.
export function deleteReservations(db, admin, { id = null, status = null } = {}) {
  purgeTrash(db);
  let rows;
  if (id !== null) {
    const r = db.prepare('SELECT * FROM reservations WHERE id = ?').get(Number(id) || 0);
    if (!r) throw new HttpError(404, 'reservation_not_found');
    if (!isDeletable(r)) throw bad('not_deletable', { status: r.status });
    rows = [r];
  } else {
    if (!['all', 'pending', 'approved', 'rejected', 'cancelled'].includes(status)) throw bad('invalid_status');
    rows = (status === 'all'
      ? db.prepare('SELECT * FROM reservations ORDER BY id').all()
      : db.prepare('SELECT * FROM reservations WHERE status = ? ORDER BY id').all(status)).filter(isDeletable);
  }
  return transaction(db, () => {
    const put = db.prepare('INSERT OR REPLACE INTO reservations_trash (reservation_id, data, deleted_by) VALUES (?, ?, ?)');
    const del = db.prepare('DELETE FROM reservations WHERE id = ?');
    for (const r of rows) {
      put.run(r.id, JSON.stringify({ ...r }), admin.id);
      del.run(r.id);
    }
    return { deleted: rows.length, hours: TRASH_HOURS };
  });
}

export const trashCount = db => db.prepare('SELECT COUNT(*) AS n FROM reservations_trash').get().n;

// A request in the trash can only come back while its owner and its room still exist: 'user' or 'room'
// when one of them was deleted meanwhile, otherwise null.
function goneOf(db, r) {
  if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(r.user_id)) return 'user';
  if (!db.prepare('SELECT 1 FROM classrooms WHERE id = ?').get(r.classroom_id)) return 'room';
  return null;
}

export function trashList(db) {
  purgeTrash(db);
  const user = db.prepare('SELECT name, role, username FROM users WHERE id = ?');
  const room = db.prepare('SELECT room_no FROM classrooms WHERE id = ?');
  const items = db.prepare(`SELECT seq, data, deleted_at, datetime(deleted_at, ?) AS expires_at
    FROM reservations_trash ORDER BY seq DESC`).all(`+${TRASH_HOURS} hours`).map(t => {
    const r = JSON.parse(t.data);
    const u = user.get(r.user_id) || {};
    return {
      ...r, user_name: u.name || '—', user_role: u.role || 'student', username: u.username || '',
      room_no: room.get(r.classroom_id)?.room_no || '—', deleted_at: t.deleted_at, expires_at: t.expires_at,
      gone: goneOf(db, r),
    };
  });
  return { items, hours: TRASH_HOURS };
}

// which: { all: true } | { last: true } | { id }
// One request (the last, or by id) whose owner or room was deleted is refused with the reason; "all" restores
// the others and says how many could not come back.
export function restoreReservations(db, { all = false, last = false, id = null } = {}) {
  purgeTrash(db);
  const rows = all ? db.prepare('SELECT * FROM reservations_trash ORDER BY seq').all()
    : last ? [db.prepare('SELECT * FROM reservations_trash ORDER BY seq DESC LIMIT 1').get()]
      : [db.prepare('SELECT * FROM reservations_trash WHERE reservation_id = ?').get(Number(id) || 0)];
  if (!rows[0]) throw bad('trash_empty');
  if (!all) {
    const gone = goneOf(db, JSON.parse(rows[0].data));
    if (gone) throw new HttpError(409, gone === 'user' ? 'restore_user_gone' : 'restore_room_gone');
  }
  const columns = db.prepare('PRAGMA table_info(reservations)').all().map(c => c.name);
  const userExists = db.prepare('SELECT 1 FROM users WHERE id = ?');
  return transaction(db, () => {
    let restored = 0;
    let skipped = 0;
    for (const t of rows) {
      const r = JSON.parse(t.data);
      if (goneOf(db, r)) {
        skipped++;
        continue;
      }
      // The administrator who answered it may have been deleted too: then it simply has no answerer.
      if (r.decided_by != null && !userExists.get(r.decided_by)) r.decided_by = null;
      // Keep the original id unless a newer request has taken it meanwhile.
      const idTaken = !!db.prepare('SELECT 1 FROM reservations WHERE id = ?').get(r.id);
      const use = columns.filter(c => c in r && !(c === 'id' && idTaken));
      db.prepare(`INSERT INTO reservations (${use.join(', ')}) VALUES (${use.map(() => '?').join(', ')})`).run(...use.map(c => r[c]));
      db.prepare('DELETE FROM reservations_trash WHERE seq = ?').run(t.seq);
      restored++;
    }
    return { restored, skipped };
  });
}
