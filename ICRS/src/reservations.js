import { HttpError, bad } from './http.js';
import { isDate, isTime, toMin, today, nowTime, addDays } from './time.js';
import { transaction } from './db.js';
import { notify, notifyAdmins } from './notify.js';
import * as avail from './availability.js';

const MAX_MINUTES = 360;
const MAX_DAYS_AHEAD = 90;
const STUDENT_ACTIVE_LIMIT = 5;

export const SELECT = `
  SELECT r.*, cl.room_no, cl.name_ar, cl.name_en, cl.building, cl.capacity,
         u.name AS user_name, u.role AS user_role, u.username, d.name AS decided_by_name
  FROM reservations r
  JOIN classrooms cl ON cl.id = r.classroom_id
  JOIN users u ON u.id = r.user_id
  LEFT JOIN users d ON d.id = r.decided_by`;

const isUpcoming = r => r.date > today() || (r.date === today() && r.end_time > nowTime());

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
    if (date < d || (date === d && start < nowTime())) throw bad('in_past');
    if (date > addDays(d, MAX_DAYS_AHEAD)) throw bad('too_far', { days: MAX_DAYS_AHEAD });
  }
}

// Reserve Classroom use case, which always includes Check Booking Conflict.
// Instructors are confirmed straight away; student requests wait for an administrator.
export function createReservation(db, user, body) {
  const room = db.prepare('SELECT * FROM classrooms WHERE id = ?').get(Number(body.classroom_id) || 0);
  if (!room) throw new HttpError(404, 'room_not_found');
  const req = { date: body.date, start: body.start, end: body.end };
  validateWindow(req, { booking: true });

  const purpose = String(body.purpose ?? '').trim();
  if (purpose.length < 3 || purpose.length > 200) throw bad('invalid_purpose');
  let attendees = null;
  if (body.attendees !== undefined && body.attendees !== null && body.attendees !== '') {
    attendees = Number(body.attendees);
    if (!Number.isInteger(attendees) || attendees < 1) throw bad('invalid_attendees');
    if (attendees > room.capacity) throw bad('capacity_exceeded', { capacity: room.capacity });
  }

  if (user.role === 'student') {
    const active = db.prepare(`SELECT date, end_time FROM reservations
      WHERE user_id = ? AND status IN ('pending', 'approved')`).all(user.id).filter(isUpcoming).length;
    if (active >= STUDENT_ACTIVE_LIMIT) throw bad('limit_reached', { limit: STUDENT_ACTIVE_LIMIT });
  }

  return transaction(db, () => {
    const conflicts = avail.conflictsFor(room, avail.loadDay(db, req.date), req.start, req.end);
    if (conflicts.length) {
      throw new HttpError(409, 'conflict', { conflicts, alternatives: avail.alternativesFor(db, room, req, attendees) });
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

export function cancelReservation(db, user, id) {
  const r = db.prepare('SELECT * FROM reservations WHERE id = ?').get(Number(id) || 0);
  if (!r) throw new HttpError(404, 'reservation_not_found');
  if (r.user_id !== user.id && user.role !== 'admin') throw new HttpError(403, 'forbidden');
  if (!['pending', 'approved'].includes(r.status)) throw bad('not_cancellable');
  if (!isUpcoming(r)) throw bad('in_past');
  db.prepare("UPDATE reservations SET status = 'cancelled' WHERE id = ?").run(r.id);
  if (r.user_id !== user.id) {
    const room = db.prepare('SELECT room_no FROM classrooms WHERE id = ?').get(r.classroom_id);
    notify(db, r.user_id, 'cancelled_by_admin', { room: room.room_no, date: r.date, start: r.start_time, end: r.end_time });
  }
  return { id: r.id, status: 'cancelled' };
}
