// Fills a new database with the college's real rooms (ROOM OF G CLASS.pdf), the BS-CS study
// plan courses (BS-CS-Curriculam Plan-160 Credits.pdf), demo accounts, a generated weekly
// timetable and a few reservations so every screen has something to show.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, transaction } from './db.js';
import { hashPassword, verifyPassword } from './auth.js';
import { notify, notifyAdmins } from './notify.js';
import { today, addDays, dayOfWeek, toMin, fromMin, WEEKEND } from './time.js';
import * as timetable from './timetable.js';
import * as avail from './availability.js';

const ROOM_NAMES_EN = {
  'قاعة دراسية': 'Classroom',
  'معمل تخرج': 'Graduation Projects Lab',
  'معمل الباحثين': 'Researchers Lab',
  'معمل الانترنت': 'Internet Lab',
  'معمل البرمجة': 'Programming Lab',
  'معمل تطبيقات الحاسب': 'Computer Applications Lab',
  'معمل التقنيات الشبكية': 'Network Technologies Lab',
  'معمل تطوير التطبيقات': 'Application Development Lab',
  'معمل قواعد البيانات الشبكية': 'Network Databases Lab',
  'معمل هندسة البرامج': 'Software Engineering Lab',
  'معمل قواعد البيانات الموزعة': 'Distributed Databases Lab',
  'معمل النظم المفتوحة': 'Open Systems Lab',
  'معمل الحلول الإلكترونية': 'E-Solutions Lab',
  'معمل صوتيات ولغات': 'Audio & Languages Lab',
  'معمل الوسائط المتعددة والرسم': 'Multimedia & Graphics Lab',
  'معمل الذكاء الاصطناعي': 'Artificial Intelligence Lab',
  'معمل الاتصالات الحاسوبية': 'Computer Communications Lab',
  'معمل التصميم المنطقي': 'Logic Design Lab',
  'معمل هندسة الحاسب': 'Computer Engineering Lab',
  'معمل المعالجات والمتحكمات الرقمية': 'Microprocessors & Microcontrollers Lab',
  'معمل الدوائر المنطقية': 'Logic Circuits Lab',
  'معمل التحكم الرقمي': 'Digital Control Lab',
  'معمل نظم التشغيل الشبكي': 'Network Operating Systems Lab',
  'معمل هندسة الشبكات النسيجية': 'Fabric Networks Engineering Lab',
  'معمل حاسب آلي مشترك': 'Shared Computer Lab',
  'معمل البرمجيات الشبكية': 'Network Software Lab',
  'معمل اللغات والبرمجة': 'Languages & Programming Lab',
  'معمل نظم الزمن الحقيقي للشبكات': 'Real-Time Network Systems Lab',
};

// The room list has no seat counts, so these are placeholders the administrator can edit.
const CAPACITY_OPTIONS = { classroom: [30, 35, 40, 45, 50, 60], lab: [20, 25, 30], grad_lab: [16, 20], research_lab: [8, 10, 12] };

const roomType = name =>
  name === 'قاعة دراسية' ? 'classroom'
  : name.includes('تخرج') ? 'grad_lab'
  : name.includes('باحثين') ? 'research_lab'
  : 'lab';

function hash(s) {
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(list, rand) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

// The administrator signs in with this username. Only the scrypt hash of the password is kept here,
// never the password itself.
export const ADMIN = {
  username: 'hmdmyr-ICRS-ad@s',
  name: 'System Administrator',
  passwordHash: 'scrypt$bdf9028cec14c86c00c9cfbf865ac297$6aa169aa5030bccaeb87ae251b69615e257943413b025300752a56664c93a54b',
};

const INSTRUCTORS = [
  ['instructor', 'Dr. Ahmed Al-Harbi'],
  ['dr.khalid', 'Dr. Khalid Al-Zahrani'],
  ['dr.fahad', 'Dr. Fahad Al-Shehri'],
  ['dr.omar', 'Dr. Omar Hakami'],
  ['dr.yasser', 'Dr. Yasser Madkhali'],
  ['dr.majed', 'Dr. Majed Al-Otaibi'],
  ['dr.nasser', 'Dr. Nasser Al-Faifi'],
  ['dr.ibrahim', 'Dr. Ibrahim Mobarki'],
  ['dr.hassan', 'Dr. Hassan Al-Malki'],
  ['dr.saeed', 'Dr. Saeed Al-Ghamdi'],
  ['dr.ali', 'Dr. Ali Sharahili'],
  ['dr.turki', 'Dr. Turki Al-Dosari'],
];

const STUDENTS = [
  { username: 'student', name: 'Mohammed Al-Qahtani', level: 9, section: 'A', electives: ['COMP 543'] },
  { username: 'student2', name: 'Abdulrahman Hakami', level: 5, section: 'B', electives: [] },
];

const DEMO_PASSWORD = '123456';

// One elective per track level is offered this term, plus two "Selected Topics" courses.
const ELECTIVES_OFFERED = ['COMP 442', 'COMP 473', 'COMP 543', 'COMP 574', 'COMP 562', 'COMP 575', 'COMP 545', 'COMP 527'];

const TEACHES = {
  instructor: ['COMP 371', 'COMP 472', 'COMP 582', 'COMP 583', 'COMP 574', 'COMP 575', 'COMP 473'],
  'dr.khalid': ['COMP 111', 'COMP 112', 'COMP 213', 'COMP 214'],
  'dr.fahad': ['ITEC 211', 'ITEC 212', 'COMP 453', 'COMP 454'],
  'dr.omar': ['COMP 231', 'COMP 332', 'COMP 333', 'COMP 434'],
  'dr.yasser': ['ITEC 251', 'COMP 556', 'COMP 555', 'COMP 452'],
  'dr.majed': ['COMP 321', 'COMP 322', 'COMP 324', 'COMP 535'],
  'dr.nasser': ['COMP 323', 'COMP 525', 'COMP 527', 'COMP 591'],
  'dr.ibrahim': ['COMP 441', 'COMP 442', 'COMP 543', 'COMP 562', 'COMP 545'],
  'dr.hassan': ['COMP 315', 'ITEC 321', 'COMP 417', 'COMP 592'],
  'dr.saeed': ['COMP 316', 'COMP 461', 'COMP 451', 'COMP 593'],
};

// Courses whose last weekly meeting happens in a matching lab.
const LAB_FOR = {
  'COMP 111': 'تطبيقات الحاسب', 'COMP 112': 'البرمجة', 'COMP 213': 'البرمجة', 'COMP 214': 'البرمجة',
  'COMP 321': 'البرمجة', 'ITEC 211': 'قواعد البيانات', 'ITEC 212': 'قواعد البيانات',
  'COMP 231': 'التصميم المنطقي', 'ITEC 251': 'التقنيات الشبكية', 'COMP 315': 'الانترنت',
  'COMP 332': 'هندسة الحاسب', 'COMP 333': 'نظم التشغيل', 'COMP 371': 'هندسة البرامج',
  'COMP 472': 'هندسة البرامج', 'COMP 441': 'الذكاء الاصطناعي', 'COMP 442': 'الذكاء الاصطناعي',
  'COMP 461': 'الوسائط المتعددة', 'COMP 417': 'تطوير التطبيقات', 'COMP 555': 'تطوير التطبيقات',
  'COMP 556': 'الاتصالات الحاسوبية', 'COMP 453': 'الحلول الإلكترونية', 'COMP 454': 'الحلول الإلكترونية',
  'ITEC 321': 'تطبيقات الحاسب', 'COMP 434': 'النظم المفتوحة', 'COMP 452': 'النظم المفتوحة',
};

const OTHER_DEPARTMENTS = {
  ENG: 'English Language Dept.', MATH: 'Mathematics Dept.', PHYS: 'Physics Dept.',
  ARB: 'Arabic Language Dept.', SLM: 'Islamic Studies Dept.',
};

const SLOTS = [['08:00', '09:40'], ['10:00', '11:40'], ['12:00', '13:40'], ['14:00', '15:40']];
const DAY_PATTERNS = {
  1: [[0], [1], [2], [3], [4]],
  2: [[0, 2], [1, 3], [2, 4], [0, 3], [1, 4]],
  3: [[0, 2, 4], [0, 1, 3], [1, 2, 4]],
};

// Greedy timetable: each level/section group, room and instructor holds one lecture per slot.
function generateTimetable(rooms, courses) {
  const rand = rng(2026);
  const offered = courses
    .filter(c => (c.kind === 'core' && c.code !== 'COMP 481') || ELECTIVES_OFFERED.includes(c.code))
    .sort((a, b) => a.level - b.level || a.code.localeCompare(b.code));
  const classrooms = rooms.filter(r => r.type === 'classroom');
  const labs = rooms.filter(r => r.type === 'lab');
  const gradLabs = rooms.filter(r => r.type === 'grad_lab');
  const csInstructors = INSTRUCTORS.map(([username, name]) => ({ username, name }));
  const taken = new Set();
  const free = (key, d, s) => !taken.has(`${key}|${d}|${s}`);

  const firstFree = (pool, d, s) => {
    const offset = Math.floor(rand() * pool.length);
    for (let i = 0; i < pool.length; i++) {
      const room = pool[(offset + i) % pool.length];
      if (free(room.room_no, d, s)) return room;
    }
    return null;
  };
  const roomFor = (course, isLast, d, s) => {
    if (course.code.startsWith('COMP 58')) return firstFree(gradLabs, d, s);
    const keyword = LAB_FOR[course.code];
    if (isLast && keyword) {
      return firstFree(labs.filter(r => r.name_ar.includes(keyword)), d, s) || firstFree(labs, d, s) || firstFree(classrooms, d, s);
    }
    return firstFree(classrooms, d, s);
  };
  const instructorsFor = (code, section) => {
    const owner = Object.keys(TEACHES).find(u => TEACHES[u].includes(code));
    const rest = csInstructors.filter(u => u.username !== owner);
    const rotated = rest.slice(hash(code + section) % rest.length).concat(rest.slice(0, hash(code + section) % rest.length));
    const preferred = csInstructors.find(u => u.username === owner);
    return section === 'A' && preferred ? [preferred, ...rotated] : [...rotated, ...(preferred ? [preferred] : [])];
  };

  const rows = [];
  for (const course of offered) {
    const sections = course.level <= 4 ? ['A', 'B', 'C'] : course.level <= 6 ? ['A', 'B'] : ['A'];
    const meetings = course.code.startsWith('COMP 58') ? 1 : course.credits >= 6 ? 3 : course.credits >= 3 ? 2 : 1;
    const external = OTHER_DEPARTMENTS[course.code.split(' ')[0]];
    for (const section of sections) {
      const group = `L${course.level}${section}`;
      const options = [];
      for (const pattern of DAY_PATTERNS[meetings]) for (let s = 0; s < SLOTS.length; s++) options.push([pattern, s]);
      let placed = false;
      for (const [pattern, s] of shuffle(options, rand)) {
        if (!pattern.every(d => free(group, d, s))) continue;
        const teacher = external
          ? { name: external }
          : instructorsFor(course.code, section).find(u => pattern.every(d => free(u.username, d, s)));
        if (!teacher) continue;
        const picks = pattern.map((d, i) => ({ d, room: roomFor(course, i === pattern.length - 1, d, s) }));
        if (picks.some(p => !p.room)) continue;
        for (const { d, room } of picks) {
          taken.add(`${group}|${d}|${s}`);
          taken.add(`${room.room_no}|${d}|${s}`);
          if (teacher.username) taken.add(`${teacher.username}|${d}|${s}`);
          rows.push([course.code, course.name, section, room.room_no, timetable.DAY_NAMES[d], SLOTS[s][0], SLOTS[s][1], teacher.name]);
        }
        placed = true;
        break;
      }
      if (!placed) console.warn(`[seed] could not place ${course.code} section ${section}`);
    }
  }
  return timetable.toCsv([['course_code', 'course_name', 'section', 'room', 'day', 'start', 'end', 'instructor'], ...rows]);
}

function nextWorkdays(from, count, step = 1) {
  const out = [];
  for (let d = addDays(from, step); out.length < count; d = addDays(d, step)) {
    if (!WEEKEND.includes(dayOfWeek(d))) out.push(d);
  }
  return out;
}

function seedReservations(db) {
  const t = today();
  const next = nextWorkdays(t, 4);
  const past = nextWorkdays(t, 3, -1);
  const adminId = db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
  const userBy = u => db.prepare('SELECT * FROM users WHERE username = ?').get(u);
  const roomBy = no => db.prepare('SELECT * FROM classrooms WHERE room_no = ?').get(no);
  const insert = db.prepare(`INSERT INTO reservations
    (user_id, classroom_id, date, start_time, end_time, purpose, attendees, status, admin_note, decided_by, decided_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  const plan = [
    ['student', 'F085', next[0], '13:00', 60, 'Graduation project team meeting', 6, 'approved'],
    ['student', 'F134', past[1], '16:00', 90, 'Cryptography study group', 8, 'approved'],
    ['student', 'F152', past[0], '14:00', 60, 'Exam revision session', 15, 'rejected', 'Room reserved for a make-up exam'],
    ['student2', 'G091', next[0], '16:00', 60, 'Web Programming project discussion', 5, 'pending'],
    ['student2', 'G099', past[2], '12:00', 90, 'HCI usability testing session', 4, 'approved'],
    ['instructor', 'F152', next[0], '16:00', 100, 'Extra lecture - Software Engineering', 40, 'approved'],
    ['instructor', 'F111', next[1], '10:00', 60, 'Graduation project supervision', 8, 'approved'],
    ['instructor', 'S301', past[1], '16:00', 100, 'Make-up lecture - Software Project Management', 35, 'approved'],
    ['dr.khalid', 'F106', next[2], '16:00', 120, 'Programming workshop', 25, 'approved'],
    ['dr.ibrahim', 'G167', next[3], '14:00', 100, 'Machine learning lab session', 20, 'approved'],
  ];
  for (const [username, roomNo, date, from, minutes, purpose, attendees, status, note = null] of plan) {
    const user = userBy(username);
    const room = roomBy(roomNo);
    const slot = avail.freeSlots(room, avail.loadDay(db, date), from, avail.BOOK_END)
      .find(f => toMin(f.end) - toMin(f.start) >= minutes);
    if (!slot) continue;
    const end = fromMin(toMin(slot.start) + minutes);
    const decidedByAdmin = user.role === 'student' && status !== 'pending';
    insert.run(user.id, room.id, date, slot.start, end, purpose, attendees, status, note,
      decidedByAdmin ? adminId : null, decidedByAdmin ? `${t} 09:00:00` : null);
    const info = { room: roomNo, date, start: slot.start, end, note };
    if (status === 'pending') notifyAdmins(db, 'request_new', { user: user.name, ...info });
    if (decidedByAdmin) notify(db, user.id, status === 'approved' ? 'request_approved' : 'request_rejected', info);
  }
}

export function seed(db, { log = console.log, writeSample = true } = {}) {
  const roomsData = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'rooms.json'), 'utf8'));
  const coursesData = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'courses.json'), 'utf8'));
  const t = today();

  transaction(db, () => {
    const addRoom = db.prepare(`INSERT INTO classrooms (room_no, building, name_ar, name_en, type, capacity)
      VALUES (?, ?, ?, ?, ?, ?)`);
    for (const { room, name } of roomsData) {
      const type = roomType(name);
      const options = CAPACITY_OPTIONS[type];
      addRoom.run(room, room[0], name, ROOM_NAMES_EN[name] || name, type, options[hash(room) % options.length]);
    }
    const addCourse = db.prepare('INSERT INTO courses (code, name, level, credits, kind, track) VALUES (?, ?, ?, ?, ?, ?)');
    for (const c of coursesData) addCourse.run(c.code, c.name, c.level, c.credits, c.kind, c.track || null);

    const addUser = db.prepare('INSERT INTO users (username, name, role, email, password_hash) VALUES (?, ?, ?, ?, ?)');
    addUser.run(ADMIN.username, ADMIN.name, 'admin', null, ADMIN.passwordHash);
    const demoHash = hashPassword(DEMO_PASSWORD);
    for (const [username, name] of INSTRUCTORS) addUser.run(username, name, 'instructor', `${username}@icrs.local`, demoHash);
    for (const s of STUDENTS) addUser.run(s.username, s.name, 'student', `${s.username}@icrs.local`, demoHash);
  });

  const rooms = db.prepare('SELECT * FROM classrooms').all();
  const csv = generateTimetable(rooms, coursesData);
  if (writeSample) fs.writeFileSync(path.join(ROOT, 'data', 'sample-timetable.csv'), '﻿' + csv);
  const imported = timetable.importCsv(db, csv, 'replace');

  transaction(db, () => {
    const maint = db.prepare('UPDATE classrooms SET maintenance = 1, maintenance_note = ?, maintenance_until = ? WHERE room_no = ?');
    maint.run('Projector replacement', addDays(t, 7), 'G180');
    maint.run('Air-conditioning repair', null, 'F116');
    maint.run('Network cabling', addDays(t, 3), 'S293');

    const enroll = db.prepare('INSERT INTO enrollments (user_id, course_code, section) VALUES (?, ?, ?)');
    for (const s of STUDENTS) {
      const id = db.prepare('SELECT id FROM users WHERE username = ?').get(s.username).id;
      const codes = coursesData.filter(c => c.level === s.level && c.kind === 'core').map(c => c.code).concat(s.electives);
      for (const code of codes) enroll.run(id, code, s.section);
    }
    seedReservations(db);
  });

  log(`[seed] ${rooms.length} rooms, ${coursesData.length} courses, ${INSTRUCTORS.length + STUDENTS.length + 1} users, ${imported.imported} weekly lectures`);
}

// Databases created before had a demo administrator "admin" / "admin123". It becomes the account above (the
// same user, so its decisions and notifications stay) and its open sessions end. Returns true when it changed.
// The demo accounts share a public password (123456). When the site is reachable from outside, nobody may sign
// in with it: accounts that still have it are locked (their data stays). An administrator can give one a new
// password from Users, and it works again. Returns how many accounts were locked.
export function lockDefaultPasswords(db) {
  const users = db.prepare("SELECT id, password_hash FROM users WHERE role != 'admin'").all()
    .filter(u => verifyPassword(DEMO_PASSWORD, u.password_hash));
  const lock = db.prepare("UPDATE users SET password_hash = 'locked' WHERE id = ?");
  const endSessions = db.prepare('DELETE FROM sessions WHERE user_id = ?');
  for (const u of users) {
    lock.run(u.id);
    endSessions.run(u.id);
  }
  return users.length;
}

export function ensureAdminAccount(db) {
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(ADMIN.username)) return false;
  const old = db.prepare("SELECT id FROM users WHERE role = 'admin' AND username = 'admin'").get();
  if (old) {
    db.prepare('UPDATE users SET username = ?, name = ?, email = NULL, password_hash = ? WHERE id = ?')
      .run(ADMIN.username, ADMIN.name, ADMIN.passwordHash, old.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(old.id);
  } else {
    db.prepare("INSERT INTO users (username, name, role, email, password_hash) VALUES (?, ?, 'admin', NULL, ?)")
      .run(ADMIN.username, ADMIN.name, ADMIN.passwordHash);
  }
  return true;
}
