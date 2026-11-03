// Automated schedule analysis: turns an uploaded timetable (CSV exported from Excel) into
// structured weekly lectures, and reports bad rows, room clashes, instructor clashes and
// existing reservations the new timetable would collide with, before anything is saved.
import { transaction } from './db.js';
import { bad } from './http.js';
import { notify } from './notify.js';
import { dayOfWeek, overlaps, today, fromMin } from './time.js';

export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const DAY_WORDS = {
  sun: 0, sunday: 0, 'الأحد': 0, 'الاحد': 0, 'أحد': 0, 'احد': 0,
  mon: 1, monday: 1, 'الاثنين': 1, 'الإثنين': 1, 'الأثنين': 1, 'اثنين': 1,
  tue: 2, tues: 2, tuesday: 2, 'الثلاثاء': 2, 'ثلاثاء': 2,
  wed: 3, wednesday: 3, 'الأربعاء': 3, 'الاربعاء': 3, 'أربعاء': 3, 'اربعاء': 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, 'الخميس': 4, 'خميس': 4,
  fri: 5, friday: 5, 'الجمعة': 5, 'جمعة': 5,
  sat: 6, saturday: 6, 'السبت': 6, 'سبت': 6,
};

const HEADERS = {
  course: ['course_code', 'course', 'code', 'المقرر', 'رمز المقرر'],
  name: ['course_name', 'name', 'title', 'اسم المقرر'],
  section: ['section', 'sec', 'group', 'الشعبة'],
  room: ['room', 'room_no', 'classroom', 'hall', 'القاعة', 'رقم القاعة'],
  day: ['day', 'days', 'اليوم', 'الأيام'],
  start: ['start', 'start_time', 'from', 'البداية', 'من'],
  end: ['end', 'end_time', 'to', 'النهاية', 'إلى', 'الى'],
  time: ['time', 'الوقت'],
  instructor: ['instructor', 'teacher', 'lecturer', 'faculty', 'المحاضر', 'المدرس'],
};

export function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const delim = [',', ';', '\t'].sort((a, b) => firstLine.split(b).length - firstLine.split(a).length)[0];
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.map(r => r.map(f => f.trim())).filter(r => r.some(f => f !== ''));
}

export function toCsv(rows) {
  const cell = v => {
    const s = String(v ?? '');
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return rows.map(r => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

// "8", "08:00", "0800", "1:30 PM", "1:30 م". Without AM/PM, 1–6 o'clock is read as afternoon,
// since no lectures run at night.
export function parseTime(raw) {
  const m = String(raw).trim().toLowerCase().replace(/\s+/g, '').match(/^(\d{1,2})(?:[:.]?(\d{2}))?(am|pm|ص|م)?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const min = m[2] ? Number(m[2]) : 0;
  const ap = m[3];
  let assumedPm = false;
  if (ap === 'pm' || ap === 'م') { if (h < 12) h += 12; }
  else if (ap === 'am' || ap === 'ص') { if (h === 12) h = 0; }
  else if (h >= 1 && h <= 6) { h += 12; assumedPm = true; }
  if (h > 23 || min > 59) return null;
  return { value: fromMin(h * 60 + min), assumedPm };
}

// "Sun/Tue", "Sun Tue Thu", "الأحد والثلاثاء" → [0, 2]
export function parseDays(raw) {
  const tokens = String(raw).toLowerCase().split(/[\/,&،\s+\-]+/).filter(Boolean);
  if (!tokens.length) return null;
  const days = [];
  for (let t of tokens) {
    if (!(t in DAY_WORDS) && t.startsWith('و')) t = t.slice(1);
    if (!(t in DAY_WORDS)) return null;
    if (!days.includes(DAY_WORDS[t])) days.push(DAY_WORDS[t]);
  }
  return days;
}

export function normalizeRoom(raw) {
  const s = String(raw).toUpperCase().replace(/[\s\-_]/g, '');
  const m = s.match(/^([A-Z])(\d{1,4})$/);
  return m ? m[1] + m[2].padStart(3, '0') : s;
}

export function normalizeCourse(raw) {
  const s = String(raw).trim();
  const m = s.match(/^([A-Za-z]{2,5})\s*[-_]?\s*(\d{3})$/);
  return m ? `${m[1].toUpperCase()} ${m[2]}` : s.toUpperCase();
}

export function analyze(db, csvText, mode = 'replace') {
  if (!['replace', 'append'].includes(mode)) throw bad('invalid_mode');
  const result = { mode, totalRows: 0, meetings: 0, errors: [], warnings: [], conflicts: [], reservationClashes: [], valid: [] };
  const rows = parseCsv(csvText);
  if (!rows.length) {
    result.errors.push({ row: 0, code: 'empty_file' });
    return result;
  }

  const header = rows[0].map(h => h.toLowerCase().trim());
  const col = {};
  for (const [key, aliases] of Object.entries(HEADERS)) col[key] = header.findIndex(h => aliases.includes(h));
  const missing = ['course', 'room', 'day'].filter(k => col[k] < 0);
  if ((col.start < 0 || col.end < 0) && col.time < 0) missing.push('start', 'end');
  if (missing.length) {
    result.errors.push({ row: 1, code: 'missing_columns', detail: missing.join(', ') });
    return result;
  }

  const rooms = new Map(db.prepare('SELECT id, room_no FROM classrooms').all().map(r => [r.room_no.toUpperCase(), r.id]));
  const courses = new Set(db.prepare('SELECT code FROM courses').all().map(c => c.code));
  const instructors = db.prepare("SELECT id, username, name FROM users WHERE role = 'instructor'").all();
  const findInstructor = raw => {
    const k = raw.toLowerCase();
    return instructors.find(u => u.username.toLowerCase() === k || u.name.toLowerCase() === k) || null;
  };
  const get = (r, k) => (col[k] >= 0 ? r[col[k]] ?? '' : '').trim();

  const entries = [];
  rows.slice(1).forEach((r, i) => {
    const row = i + 2;
    result.totalRows++;
    const courseRaw = get(r, 'course');
    if (!courseRaw) return result.errors.push({ row, code: 'missing_course' });
    const course = normalizeCourse(courseRaw);
    const roomNo = normalizeRoom(get(r, 'room'));
    const classroomId = rooms.get(roomNo);
    if (!classroomId) return result.errors.push({ row, code: 'unknown_room', detail: get(r, 'room') || '—' });
    const days = parseDays(get(r, 'day'));
    if (!days) return result.errors.push({ row, code: 'bad_day', detail: get(r, 'day') || '—' });

    let startRaw = get(r, 'start');
    let endRaw = get(r, 'end');
    if ((!startRaw || !endRaw) && col.time >= 0) [startRaw = '', endRaw = ''] = get(r, 'time').split(/\s*(?:-|–|—|to|إلى|الى)\s*/);
    const start = parseTime(startRaw);
    const end = parseTime(endRaw);
    if (!start || !end) return result.errors.push({ row, code: 'bad_time', detail: `${startRaw || '—'} – ${endRaw || '—'}` });
    if (start.value >= end.value) return result.errors.push({ row, code: 'time_order', detail: `${start.value} – ${end.value}` });
    if (start.assumedPm || end.assumedPm) result.warnings.push({ row, code: 'assumed_pm', detail: `${start.value} – ${end.value}` });
    if (!courses.has(course)) result.warnings.push({ row, code: 'unknown_course', detail: course });

    const instRaw = get(r, 'instructor');
    const inst = instRaw ? findInstructor(instRaw) : null;
    for (const d of days) {
      entries.push({
        row, course_code: course, course_name: get(r, 'name') || null,
        section: (get(r, 'section') || 'A').toUpperCase().slice(0, 5),
        classroom_id: classroomId, room_no: roomNo, day_of_week: d,
        start_time: start.value, end_time: end.value,
        instructor_id: inst ? inst.id : null, instructor_name: inst ? null : instRaw || null,
      });
    }
  });
  result.meetings = entries.length;

  // A room can host one lecture at a time: the later row of a clash is dropped.
  // A linked instructor teaching two lectures at once is only a warning.
  const accepted = mode === 'append'
    ? db.prepare('SELECT classroom_id, course_code, instructor_id, day_of_week, start_time, end_time FROM schedules').all()
    : [];
  const sameSlot = (a, b) => a.day_of_week === b.day_of_week && overlaps(a.start_time, a.end_time, b.start_time, b.end_time);
  for (const e of entries) {
    const clash = accepted.find(a => a.classroom_id === e.classroom_id && sameSlot(a, e));
    if (clash) {
      result.conflicts.push({
        row: e.row, withRow: clash.row ?? null, room: e.room_no, day: e.day_of_week,
        start: e.start_time, end: e.end_time, course: e.course_code, withCourse: clash.course_code,
      });
      continue;
    }
    const busy = e.instructor_id && accepted.find(a => a.instructor_id === e.instructor_id && sameSlot(a, e));
    if (busy) result.warnings.push({ row: e.row, code: 'instructor_clash', detail: `${e.course_code} / ${busy.course_code}` });
    accepted.push(e);
    result.valid.push(e);
  }

  const upcoming = db.prepare(`
    SELECT r.id, r.classroom_id, r.date, r.start_time, r.end_time, r.user_id, u.name AS user_name, cl.room_no
    FROM reservations r JOIN users u ON u.id = r.user_id JOIN classrooms cl ON cl.id = r.classroom_id
    WHERE r.status IN ('approved', 'pending') AND r.date >= ?`).all(today());
  for (const r of upcoming) {
    const dow = dayOfWeek(r.date);
    const hit = result.valid.find(e => e.classroom_id === r.classroom_id && e.day_of_week === dow
      && overlaps(e.start_time, e.end_time, r.start_time, r.end_time));
    if (hit) {
      result.reservationClashes.push({
        reservation_id: r.id, user_id: r.user_id, user_name: r.user_name, room: r.room_no,
        date: r.date, start: r.start_time, end: r.end_time, course: hit.course_code,
      });
    }
  }
  return result;
}

export function summarize(a) {
  const { valid, ...rest } = a;
  const byDay = [0, 0, 0, 0, 0, 0, 0];
  for (const e of valid) byDay[e.day_of_week]++;
  return {
    ...rest,
    validCount: valid.length,
    stats: {
      byDay,
      rooms: new Set(valid.map(e => e.classroom_id)).size,
      courses: new Set(valid.map(e => e.course_code)).size,
      linkedInstructors: new Set(valid.filter(e => e.instructor_id).map(e => e.instructor_id)).size,
      otherInstructors: new Set(valid.filter(e => e.instructor_name).map(e => e.instructor_name)).size,
    },
    preview: valid.slice(0, 12).map(e => ({
      course_code: e.course_code, section: e.section, room_no: e.room_no, day_of_week: e.day_of_week,
      start_time: e.start_time, end_time: e.end_time, instructor: e.instructor_name,
      instructor_id: e.instructor_id,
    })),
  };
}

export function importCsv(db, csvText, mode = 'replace') {
  const a = analyze(db, csvText, mode);
  if (!a.valid.length) throw bad('nothing_to_import', summarize(a));
  transaction(db, () => {
    if (mode === 'replace') db.exec('DELETE FROM schedules');
    const insert = db.prepare(`INSERT INTO schedules
      (classroom_id, course_code, section, instructor_id, instructor_name, day_of_week, start_time, end_time)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const addCourse = db.prepare('INSERT OR IGNORE INTO courses (code, name) VALUES (?, ?)');
    for (const e of a.valid) {
      if (e.course_name) addCourse.run(e.course_code, e.course_name);
      insert.run(e.classroom_id, e.course_code, e.section, e.instructor_id, e.instructor_name, e.day_of_week, e.start_time, e.end_time);
    }
    for (const c of a.reservationClashes) {
      notify(db, c.user_id, 'timetable_clash', { room: c.room, date: c.date, start: c.start, end: c.end, course: c.course });
    }
  });
  return { imported: a.valid.length, ...summarize(a) };
}

export function exportCsv(db) {
  const rows = db.prepare(`
    SELECT s.course_code, c.name AS course_name, s.section, cl.room_no, s.day_of_week, s.start_time, s.end_time,
           COALESCE(u.name, s.instructor_name, '') AS instructor
    FROM schedules s
    JOIN classrooms cl ON cl.id = s.classroom_id
    LEFT JOIN courses c ON c.code = s.course_code
    LEFT JOIN users u ON u.id = s.instructor_id
    ORDER BY s.day_of_week, s.start_time, cl.room_no`).all();
  return toCsv([
    ['course_code', 'course_name', 'section', 'room', 'day', 'start', 'end', 'instructor'],
    ...rows.map(r => [r.course_code, r.course_name, r.section, r.room_no, DAY_NAMES[r.day_of_week], r.start_time, r.end_time, r.instructor]),
  ]);
}
