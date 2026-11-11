// Automated schedule analysis: turns an uploaded timetable (Excel .xlsx or CSV, Arabic or English) into
// structured weekly lectures and checks the three acceptance conditions before anything is saved:
//   1. rooms       – a room holds one lecture at a time;
//   2. instructors – an instructor teaches one lecture at a time;
//   3. courses     – a course's theory and lab meetings for the same student group do not overlap.
// A timetable that breaks any condition is rejected as a whole. Rows that cannot be read are listed
// and skipped; reservations the new timetable would collide with are reported and notified on import.
import { transaction } from './db.js';
import { bad } from './http.js';
import { notify } from './notify.js';
import { dayOfWeek, overlaps, today, nowTime, fromMin } from './time.js';
import { readXlsx, isZip, isOldExcel } from './xlsx.js';

export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MAX_LISTED = 200; // conflicts of each kind sent to the browser (the counts are always exact)

// ---- Text normalisation ------------------------------------------------------------------
// Arabic-Indic digits → ASCII, invisible direction marks removed, spaces collapsed.
export const normText = v => String(v ?? '')
  .replace(/[\u0660-\u0669\u06F0-\u06F9]/g, d => String(d.charCodeAt(0) & 0xf))
  .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
  .replace(/[\s\u00A0]+/g, ' ')
  .trim();

// For matching words: lower case, no diacritics or tatweel, one spelling for alef / yaa / taa marbuta.
const normKey = v => normText(v).toLowerCase()
  .replace(/[\u064B-\u0652\u0640]/g, '')
  .replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
  .replace(/[_\-:.*()[\]]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const lookup = groups => {
  const map = new Map();
  for (const [value, words] of Object.entries(groups)) for (const w of words) map.set(normKey(w), value);
  return map;
};

const HEADERS = {
  course: ['course_code', 'course', 'code', 'course no', 'course number', 'subject code', 'المقرر', 'رمز المقرر', 'رقم المقرر', 'كود المقرر'],
  name: ['course_name', 'name', 'title', 'course title', 'اسم المقرر', 'عنوان المقرر'],
  section: ['section', 'sec', 'section no', 'section number', 'crn', 'group', 'الشعبة', 'شعبة', 'رقم الشعبة'],
  room: ['room', 'room_no', 'classroom', 'hall', 'location', 'القاعة', 'رقم القاعة', 'المكان'],
  day: ['day', 'days', 'weekday', 'اليوم', 'الأيام'],
  start: ['start', 'start_time', 'from', 'time from', 'begin', 'البداية', 'من', 'وقت البداية', 'بداية'],
  end: ['end', 'end_time', 'to', 'time to', 'finish', 'النهاية', 'إلى', 'وقت النهاية', 'نهاية'],
  time: ['time', 'times', 'الوقت', 'التوقيت'],
  instructor: ['instructor', 'teacher', 'lecturer', 'faculty', 'professor', 'doctor', 'المحاضر', 'المدرس', 'الدكتور', 'عضو هيئة التدريس', 'أستاذ المقرر'],
  activity: ['activity', 'type', 'class type', 'schedule type', 'component', 'النشاط', 'نوع النشاط', 'النوع'],
  group: ['sequence', 'seq', 'sequence no', 'cohort', 'التسلسل', 'تسلسل', 'المجموعة'],
};
const HEADER_WORDS = lookup(HEADERS);

const DAY_WORDS = lookup({
  0: ['sun', 'sunday', 'الأحد', 'أحد'],
  1: ['mon', 'monday', 'الاثنين', 'الإثنين', 'اثنين'],
  2: ['tue', 'tues', 'tuesday', 'الثلاثاء', 'ثلاثاء'],
  3: ['wed', 'wednesday', 'الأربعاء', 'أربعاء'],
  4: ['thu', 'thur', 'thurs', 'thursday', 'الخميس', 'خميس'],
  5: ['fri', 'friday', 'الجمعة', 'جمعة'],
  6: ['sat', 'saturday', 'السبت', 'سبت'],
});

const ACTIVITY_WORDS = lookup({
  theory: ['theory', 'theoretical', 'lecture', 'lec', 'lect', 'نظري', 'نظرى', 'محاضرة'],
  lab: ['lab', 'laboratory', 'practical', 'prac', 'عملي', 'عملى', 'معمل', 'مختبر', 'تطبيقي'],
});

const TITLES = new Set(['dr', 'prof', 'professor', 'د', 'ا', 'الدكتور', 'الدكتوره', 'دكتور', 'دكتوره', 'استاذ', 'الاستاذ', 'الاستاذه']);
// Instructor names compare without titles ("Dr.", "د.") or spelling variants.
export function nameKey(name) {
  const words = normKey(name).split(' ').filter(Boolean);
  while (words.length > 1 && TITLES.has(words[0])) words.shift();
  return words.join(' ');
}

// ---- Reading the file --------------------------------------------------------------------
function decodeText(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1256').decode(buf); // "CSV (comma delimited)" saved by Arabic Excel
  }
}

// rows[i] is record i + 1 (blank lines kept), so row numbers in the report match Excel.
export function parseCsv(text) {
  text = String(text).replace(/^\uFEFF/, '');
  const sample = text.slice(0, 8000).replace(/"[^"]*"/g, '');
  const delim = [',', ';', '\t'].map(d => [d, sample.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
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
  return rows.map(r => r.map(f => f.trim()));
}

export function toCsv(rows) {
  const cell = v => {
    const s = String(v ?? '');
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return rows.map(r => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

// input: a CSV string, { csv } or { file: base64, name } (an .xlsx workbook or a CSV in any common encoding).
export function readTable(input) {
  if (typeof input === 'string') input = { csv: input };
  if (input?.file != null) {
    const buf = Buffer.from(String(input.file), 'base64');
    if (isOldExcel(buf)) throw bad('xls_unsupported');
    if (isZip(buf)) return { format: 'xlsx', sheets: readXlsx(buf) };
    return { format: 'csv', sheets: [{ name: null, rows: parseCsv(decodeText(buf)) }] };
  }
  return { format: 'csv', sheets: [{ name: null, rows: parseCsv(String(input?.csv ?? '')) }] };
}

// The header can sit below title rows, and a merged "Time" header can have a second row with From / To.
function mapHeader(cells) {
  const col = {};
  cells.forEach((c, i) => {
    const key = HEADER_WORDS.get(normKey(c));
    if (key && !(key in col)) col[key] = i;
  });
  return col;
}

function locateHeader(rows) {
  let best = null;
  for (let i = 0; i < Math.min(rows.length, 30); i++) {
    const col = mapHeader(rows[i] || []);
    const score = Object.keys(col).length;
    if (score && (!best || score > best.score)) best = { index: i, col, score };
  }
  if (!best) return null;
  let dataStart = best.index + 1;
  const sub = (rows[dataStart] || []).map((c, i) => [HEADER_WORDS.get(normKey(c)), i, normKey(c)]).filter(x => x[2]);
  if (sub.length && sub.every(([key]) => key)) {
    for (const [key, i] of sub) best.col[key] = i;
    if ('start' in best.col && 'end' in best.col) delete best.col.time;
    dataStart++;
  }
  return { headerRow: best.index + 1, dataStart, col: best.col };
}

const missingColumns = col => {
  const missing = ['course', 'room', 'day'].filter(k => !(k in col));
  if (!('time' in col) && !('start' in col && 'end' in col)) missing.push('start', 'end');
  return missing;
};

// ---- Cell parsers ------------------------------------------------------------------------
// "8", "08:00", "0800", "1:30 PM", "1:30 م", "01:30 مساءً", Excel day fractions (0.5625). Without AM/PM,
// 1–6 o'clock is read as afternoon, since no lectures run at night.
export function parseTime(raw) {
  let s = normText(raw).toLowerCase().replace(/[\u064B-\u0652]/g, '').replace(/\s+/g, '');
  if (/^0?\.\d+$/.test(s)) {
    const m = Math.round(Number(s) * 1440);
    return m > 0 && m < 1440 ? { value: fromMin(m), assumedPm: false } : null;
  }
  s = s.replace(/a\.?m\.?$/, 'am').replace(/p\.?m\.?$/, 'pm')
    .replace(/(صباحا|صباح|ص\.)$/, 'ص').replace(/(مساءا|مساء|م\.)$/, 'م');
  const m = s.match(/^(\d{1,2})(?:[:.]?(\d{2}))?(am|pm|ص|م)?$/);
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

// "Sun/Tue", "Sun Tue Thu", "الأحد والثلاثاء", and university-system digits where 1 = Sunday ("2", "1 3", "135") → [0, 2]
export function parseDays(raw) {
  const tokens = normText(raw).toLowerCase().split(/[/,&،\s+\-|;]+/).filter(Boolean);
  if (!tokens.length) return null;
  const days = [];
  const add = d => { if (!days.includes(d)) days.push(d); };
  for (const token of tokens) {
    if (/^[1-7]+$/.test(token)) {
      for (const ch of token) add(Number(ch) - 1);
      continue;
    }
    let k = normKey(token);
    if (!DAY_WORDS.has(k) && k.startsWith('و')) k = k.slice(1);
    if (!DAY_WORDS.has(k)) return null;
    add(Number(DAY_WORDS.get(k)));
  }
  return days;
}

// "G91", "g-091", "F095 - قاعة دراسية" → "G091" / "F095"
export function normalizeRoom(raw) {
  const s = normText(raw).toUpperCase();
  const m = s.match(/^([A-Z])\s*[-_]?\s*(\d{1,4})(?=$|[^A-Z0-9])/);
  return m ? m[1] + m[2].padStart(3, '0') : s.replace(/[\s\-_]/g, '');
}

export function normalizeCourse(raw) {
  const s = normText(raw);
  const m = s.match(/^([A-Za-z]{2,5})\s*[-_]?\s*(\d{3,4})$/);
  return m ? `${m[1].toUpperCase()} ${m[2]}` : s.toUpperCase();
}

export const parseActivity = raw => ACTIVITY_WORDS.get(normKey(raw)) ?? null;

// "4376236 مشعل علي الشهري" or "Mishal Al-Shehri (4376236)" → staff number + name
function parseInstructor(raw) {
  const s = normText(raw);
  if (!s) return null;
  let m = s.match(/^(\d{3,})\s*[-–:]?\s*(.*)$/);
  if (m) return { staffNo: m[1], name: m[2] || m[1] };
  m = s.match(/^(.*?)\s*[([]\s*(\d{3,})\s*[)\]]$/);
  if (m) return { staffNo: m[2], name: m[1] };
  return { staffNo: null, name: s };
}

// A department or "to be announced" stands in for several people, so it is not checked for clashes.
const PLACEHOLDER = /(^|\s)(dept|department|staff|tba|tbd|unassigned|قسم|غير محدد|لم يحدد|يحدد لاحقا)(\s|$)/;
const instructorKey = name => {
  const k = nameKey(name);
  return k && !PLACEHOLDER.test(k) ? k : '';
};

function sameInstructor(a, b) {
  if (a.instructor_id && b.instructor_id) return a.instructor_id === b.instructor_id;
  if (a.staff_no && b.staff_no) return a.staff_no === b.staff_no;
  return !!a.instructor_key && a.instructor_key === b.instructor_key;
}

// The student group that attends a course's theory and lab together: the sequence when the file has one, else the section.
const groupOf = e => e.group_no || e.section;

const meeting = e => ({
  row: e.row ?? null, existing: !!e.existing, course: e.course_code, name: e.course_name || null,
  section: e.section, activity: e.activity, group: e.group_no || null, room: e.room_no,
  start: e.start_time, end: e.end_time, instructor: e.instructor_display || null,
});

// ---- Analysis ----------------------------------------------------------------------------
export function analyze(db, input, mode = 'replace') {
  if (!['replace', 'append'].includes(mode)) throw bad('invalid_mode');
  const table = readTable(input);
  const result = {
    mode, format: table.format, sheet: null, headerRow: 0, totalRows: 0, meetings: 0,
    errors: [], warnings: [], reservationClashes: [], valid: [],
    checks: {
      courses: { count: 0, items: [], applicable: false },
      rooms: { count: 0, items: [] },
      instructors: { count: 0, items: [], applicable: false },
    },
    accepted: false,
  };

  // Use the first sheet whose header has the required columns.
  let sheet = table.sheets[0];
  let header = null;
  for (const s of table.sheets) {
    const h = locateHeader(s.rows);
    if (h && !missingColumns(h.col).length) { sheet = s; header = h; break; }
    if (s === table.sheets[0]) header = h;
  }
  result.sheet = sheet.name;
  const rows = sheet.rows;
  if (!rows.some(r => r.some(c => normText(c)))) {
    result.errors.push({ row: 0, code: 'empty_file' });
    return result;
  }
  const missing = header ? missingColumns(header.col) : ['course', 'room', 'day', 'start', 'end'];
  if (missing.length) {
    result.errors.push({ row: header?.headerRow || 1, code: 'missing_columns', detail: missing.join(', ') });
    return result;
  }
  const { col, dataStart } = header;
  result.headerRow = header.headerRow;
  result.checks.instructors.applicable = 'instructor' in col;

  const rooms = new Map(db.prepare('SELECT id, room_no FROM classrooms').all().map(r => [r.room_no.toUpperCase(), r.id]));
  const courses = new Set(db.prepare('SELECT code FROM courses').all().map(c => c.code));
  const instructors = db.prepare("SELECT id, username, name FROM users WHERE role = 'instructor'").all();
  const findInstructor = (raw, name) => instructors.find(u => u.username.toLowerCase() === raw.toLowerCase()
    || nameKey(u.name) === nameKey(name)) || null;
  const get = (r, k) => (k in col ? normText(r[col[k]]) : '');

  const entries = [];
  const warnedCourses = new Set();
  let context = null; // the last row with a course: follow-on rows (second meeting of a section) inherit from it
  for (let i = dataStart; i < rows.length; i++) {
    const r = rows[i] || [];
    const row = i + 1;
    if (!r.some(c => normText(c))) continue;
    if (HEADER_WORDS.get(normKey(get(r, 'course'))) === 'course') continue; // header repeated on a new page

    const own = {
      name: get(r, 'name'), section: get(r, 'section'), instructor: get(r, 'instructor'),
      activity: get(r, 'activity'), group: get(r, 'group'),
    };
    let base;
    const courseRaw = get(r, 'course');
    if (courseRaw) {
      base = { course: normalizeCourse(courseRaw), ...own };
      context = base;
    } else if (context && (get(r, 'room') || get(r, 'day') || get(r, 'start') || get(r, 'time'))) {
      base = { ...context };
      for (const [k, v] of Object.entries(own)) if (v) base[k] = v;
    } else {
      result.totalRows++;
      result.errors.push({ row, code: 'missing_course' });
      continue;
    }
    result.totalRows++;

    const roomRaw = get(r, 'room');
    const roomNo = normalizeRoom(roomRaw);
    const classroomId = rooms.get(roomNo);
    if (!classroomId) { result.errors.push({ row, code: 'unknown_room', detail: roomRaw || '—' }); continue; }
    const days = parseDays(get(r, 'day'));
    if (!days) { result.errors.push({ row, code: 'bad_day', detail: get(r, 'day') || '—' }); continue; }

    let startRaw = get(r, 'start');
    let endRaw = get(r, 'end');
    if ((!startRaw || !endRaw) && 'time' in col) [startRaw = '', endRaw = ''] = get(r, 'time').split(/\s*(?:-|–|—|\bto\b|إلى|الى)\s*/);
    const start = parseTime(startRaw);
    const end = parseTime(endRaw);
    if (!start || !end) { result.errors.push({ row, code: 'bad_time', detail: `${startRaw || '—'} – ${endRaw || '—'}` }); continue; }
    if (start.value >= end.value) { result.errors.push({ row, code: 'time_order', detail: `${start.value} – ${end.value}` }); continue; }
    if (start.assumedPm || end.assumedPm) result.warnings.push({ row, code: 'assumed_pm', detail: `${start.value} – ${end.value}` });
    if (!courses.has(base.course) && !warnedCourses.has(base.course)) {
      warnedCourses.add(base.course);
      result.warnings.push({ row, code: 'unknown_course', detail: base.course });
    }

    const who = parseInstructor(base.instructor);
    const user = who ? findInstructor(base.instructor, who.name) : null;
    for (const d of days) {
      entries.push({
        row, course_code: base.course, course_name: base.name || null,
        section: (base.section || 'A').toUpperCase().slice(0, 12),
        activity: parseActivity(base.activity), group_no: base.group || null,
        classroom_id: classroomId, room_no: roomNo, day_of_week: d,
        start_time: start.value, end_time: end.value,
        instructor_id: user ? user.id : null, instructor_name: user ? null : who?.name || null,
        staff_no: who?.staffNo || null, instructor_key: who ? instructorKey(user ? user.name : who.name) : '',
        instructor_display: user ? user.name : who?.name || null,
      });
    }
  }
  result.meetings = entries.length;
  result.valid = entries;

  // In append mode the lectures already in the timetable take part in every check.
  const existing = mode === 'append'
    ? db.prepare(`SELECT s.classroom_id, s.course_code, s.section, s.activity, s.group_no, s.instructor_id, s.instructor_name,
                         s.day_of_week, s.start_time, s.end_time, cl.room_no, c.name AS course_name, u.name AS user_name
                  FROM schedules s JOIN classrooms cl ON cl.id = s.classroom_id
                  LEFT JOIN courses c ON c.code = s.course_code LEFT JOIN users u ON u.id = s.instructor_id`).all()
      .map(s => ({
        ...s, existing: true, staff_no: null,
        instructor_key: instructorKey(s.user_name || s.instructor_name || ''),
        instructor_display: s.user_name || s.instructor_name || null,
      }))
    : [];

  const { courses: courseCheck, rooms: roomCheck, instructors: instCheck } = result.checks;
  const add = (check, item) => {
    check.count++;
    if (check.items.length < MAX_LISTED) check.items.push(item);
  };
  const compare = (a, b) => {
    if (a.day_of_week !== b.day_of_week || !overlaps(a.start_time, a.end_time, b.start_time, b.end_time)) return;
    if (a.classroom_id === b.classroom_id) {
      add(roomCheck, { day: b.day_of_week, room: b.room_no, a: meeting(a), b: meeting(b) });
    }
    if (a.instructor_key && b.instructor_key && sameInstructor(a, b)) {
      add(instCheck, { day: b.day_of_week, instructor: b.instructor_display || a.instructor_display, a: meeting(a), b: meeting(b) });
    }
    if (a.course_code === b.course_code && a.activity && b.activity && a.activity !== b.activity && groupOf(a) === groupOf(b)) {
      const [theory, lab] = a.activity === 'theory' ? [a, b] : [b, a];
      add(courseCheck, { day: b.day_of_week, course: b.course_code, name: b.course_name || a.course_name || null, group: groupOf(b), theory: meeting(theory), lab: meeting(lab) });
    }
  };
  for (let j = 0; j < entries.length; j++) {
    for (const a of existing) compare(a, entries[j]);
    for (let i = 0; i < j; i++) compare(entries[i], entries[j]);
  }

  // The theory/lab condition applies when some course group has both a theory and a lab meeting.
  const kinds = new Map();
  for (const e of [...existing, ...entries]) {
    if (!e.activity) continue;
    const k = `${e.course_code}|${groupOf(e)}`;
    kinds.set(k, (kinds.get(k) || new Set()).add(e.activity));
  }
  courseCheck.applicable = [...kinds.values()].some(s => s.size === 2);
  courseCheck.groups = [...kinds.values()].filter(s => s.size === 2).length;

  result.accepted = entries.length > 0 && !courseCheck.count && !roomCheck.count && !instCheck.count;

  // Lecture times belong to the lectures: upcoming bookings (approved or pending) that fall in them are
  // listed here and cancelled, with a notification, when the timetable is applied.
  const now = nowTime();
  const upcoming = db.prepare(`
    SELECT r.id, r.classroom_id, r.date, r.start_time, r.end_time, r.status, r.user_id, u.name AS user_name, cl.room_no
    FROM reservations r JOIN users u ON u.id = r.user_id JOIN classrooms cl ON cl.id = r.classroom_id
    WHERE r.status IN ('approved', 'pending') AND (r.date > ? OR (r.date = ? AND r.end_time > ?))`).all(today(), today(), now);
  for (const r of upcoming) {
    const dow = dayOfWeek(r.date);
    const hit = entries.find(e => e.classroom_id === r.classroom_id && e.day_of_week === dow
      && overlaps(e.start_time, e.end_time, r.start_time, r.end_time));
    if (hit) {
      result.reservationClashes.push({
        reservation_id: r.id, user_id: r.user_id, user_name: r.user_name, room: r.room_no, status: r.status,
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
      instructors: new Set(valid.filter(e => e.instructor_key).map(e => e.instructor_id || e.staff_no || e.instructor_key)).size,
      linkedInstructors: new Set(valid.filter(e => e.instructor_id).map(e => e.instructor_id)).size,
      theory: valid.filter(e => e.activity === 'theory').length,
      lab: valid.filter(e => e.activity === 'lab').length,
    },
  };
}

// Imports only an accepted timetable: every acceptance condition must hold.
export function importTimetable(db, input, mode = 'replace') {
  const a = analyze(db, input, mode);
  if (!a.valid.length) throw bad('nothing_to_import', summarize(a));
  if (!a.accepted) throw bad('timetable_rejected', summarize(a));
  transaction(db, () => {
    if (mode === 'replace') db.exec('DELETE FROM schedules');
    const insert = db.prepare(`INSERT INTO schedules
      (classroom_id, course_code, section, activity, group_no, instructor_id, instructor_name, day_of_week, start_time, end_time)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const addCourse = db.prepare('INSERT OR IGNORE INTO courses (code, name) VALUES (?, ?)');
    for (const e of a.valid) {
      if (e.course_name) addCourse.run(e.course_code, e.course_name);
      insert.run(e.classroom_id, e.course_code, e.section, e.activity, e.group_no, e.instructor_id, e.instructor_name,
        e.day_of_week, e.start_time, e.end_time);
    }
    // The note "timetable:<course>" is shown to people as a sentence in their language.
    const cancel = db.prepare(`UPDATE reservations SET status = 'cancelled', admin_note = ?
      WHERE id = ? AND status IN ('approved', 'pending')`);
    for (const c of a.reservationClashes) {
      cancel.run(`timetable:${c.course}`, c.reservation_id);
      notify(db, c.user_id, 'timetable_clash', { room: c.room, date: c.date, start: c.start, end: c.end, course: c.course });
    }
  });
  return { imported: a.valid.length, ...summarize(a) };
}

export const importCsv = (db, csv, mode = 'replace') => importTimetable(db, { csv }, mode);

const ACTIVITY_OUT = { theory: 'Theory', lab: 'Lab' };

export function exportCsv(db) {
  const rows = db.prepare(`
    SELECT s.course_code, c.name AS course_name, s.section, s.activity, s.group_no, cl.room_no, s.day_of_week,
           s.start_time, s.end_time, COALESCE(u.name, s.instructor_name, '') AS instructor
    FROM schedules s
    JOIN classrooms cl ON cl.id = s.classroom_id
    LEFT JOIN courses c ON c.code = s.course_code
    LEFT JOIN users u ON u.id = s.instructor_id
    ORDER BY s.day_of_week, s.start_time, cl.room_no`).all();
  return toCsv([
    ['course_code', 'course_name', 'section', 'activity', 'sequence', 'room', 'day', 'start', 'end', 'instructor'],
    ...rows.map(r => [r.course_code, r.course_name, r.section, ACTIVITY_OUT[r.activity] || '', r.group_no || '',
      r.room_no, DAY_NAMES[r.day_of_week], r.start_time, r.end_time, r.instructor]),
  ]);
}
