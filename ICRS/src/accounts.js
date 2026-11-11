// Self sign-up for students and faculty with their university email, confirmed by a 4-digit code sent to
// that address (proof the address is real and theirs). The account is created only after the code is right.
//
// University email; the domain tells students from faculty:
//   student  202201760@stu.jazanu.edu.sa   9 digits before "@", the first four a year from 2017 to 2040
//   faculty  aalharbi@jazanu.edu.sa        letters (and digits) before "@"
import crypto from 'node:crypto';
import { HttpError, bad } from './http.js';
import { hashPassword } from './auth.js';
import { sendMail } from './mail.js';

export const STUDENT_DOMAIN = 'stu.jazanu.edu.sa';
export const FACULTY_DOMAIN = 'jazanu.edu.sa';
const DOMAINS = { student: STUDENT_DOMAIN, faculty: FACULTY_DOMAIN }; // named in the error messages
const STUDENT_ID_DIGITS = 9;
const FIRST_YEAR = 2017;
const LAST_YEAR = 2040;
const CODE_MINUTES = 10; // a code works for 10 minutes
const MAX_ATTEMPTS = 5; // wrong tries per code, then a new code is needed
const RESEND_SECONDS = 60; // between two codes
const MAX_CODES_PER_HOUR = 5;

const asciiDigits = s => String(s ?? '').replace(/[\u0660-\u0669\u06F0-\u06F9]/g, d => String(d.charCodeAt(0) & 0xf));

// → { email, role } or throws with the reason the address is not a valid university email.
export function classifyEmail(raw) {
  const email = asciiDigits(raw).trim().toLowerCase();
  const m = email.match(/^([^@\s]+)@([^@\s]+)$/);
  if (!m) throw bad('email_format');
  const [, local, domain] = m;
  if (domain === STUDENT_DOMAIN) {
    if (!/^\d+$/.test(local)) throw bad('student_needs_number', DOMAINS);
    if (local.length !== STUDENT_ID_DIGITS) throw bad('student_id_length', { digits: STUDENT_ID_DIGITS });
    const year = Number(local.slice(0, 4));
    if (year < FIRST_YEAR || year > LAST_YEAR) throw bad('student_id_year', { from: FIRST_YEAR, to: LAST_YEAR });
    return { email, role: 'student' };
  }
  if (domain === FACULTY_DOMAIN) {
    if (/^\d+$/.test(local)) throw bad('faculty_needs_name', DOMAINS);
    if (!/^[a-z0-9._-]+$/.test(local) || !/[a-z]/.test(local)) throw bad('email_local');
    return { email, role: 'instructor' };
  }
  throw bad('email_domain', DOMAINS);
}

function cleanName(raw) {
  const name = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (name.length < 3 || name.length > 80 || !/\p{L}/u.test(name)) throw bad('invalid_name');
  return name;
}

function checkPassword(password) {
  if (password.length < 8 || password.length > 128 || !/\p{L}/u.test(password) || !/\d/.test(password)) {
    throw bad('weak_new_password');
  }
}

const codeHash = (email, code) => crypto.createHash('sha256').update(`${email}:${code}`).digest('hex');
const sameHash = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const emailTaken = (db, email) => !!db.prepare('SELECT 1 FROM users WHERE lower(email) = ? OR lower(username) = ?').get(email, email);

async function sendCode(db, signup) {
  const now = Date.now();
  const hourAgo = now - 3600 * 1000;
  const sends = signup.first_sent_at && signup.first_sent_at > hourAgo ? signup.sends : 0;
  if (signup.sent_at && now - signup.sent_at < RESEND_SECONDS * 1000) {
    throw bad('code_wait', { seconds: Math.ceil((RESEND_SECONDS * 1000 - (now - signup.sent_at)) / 1000) });
  }
  if (sends >= MAX_CODES_PER_HOUR) throw bad('too_many_codes');
  const code = String(crypto.randomInt(0, 10000)).padStart(4, '0');
  db.prepare(`UPDATE signups SET code_hash = ?, expires_at = ?, attempts = 0, sent_at = ?, sends = ?,
    first_sent_at = CASE WHEN ? = 0 THEN ? ELSE first_sent_at END WHERE email = ?`)
    .run(codeHash(signup.email, code), now + CODE_MINUTES * 60 * 1000, now, sends + 1, sends, now, signup.email);
  try {
    const { delivery, from } = await sendMail({
      to: signup.email,
      subject: `رمز التحقق: ${code} · ICRS verification code`,
      text: [
        `مرحباً ${signup.name}،`,
        `رمز التحقق لإنشاء حسابك في نظام حجز القاعات الذكي (جامعة جازان) هو: ${code}`,
        `الرمز صالح لمدة ${CODE_MINUTES} دقائق. إذا لم تطلب إنشاء حساب فتجاهل هذه الرسالة.`,
        '',
        `Hello ${signup.name},`,
        `Your verification code for the Intelligent Classroom Reservation System (Jazan University) is: ${code}`,
        `It is valid for ${CODE_MINUTES} minutes. If you did not ask to create an account, ignore this message.`,
      ].join('\n'),
    });
    return { email: signup.email, role: signup.role, minutes: CODE_MINUTES, resendSeconds: RESEND_SECONDS, delivery, from };
  } catch (err) {
    console.error('Verification email failed:', err.message);
    db.prepare('UPDATE signups SET sent_at = 0 WHERE email = ?').run(signup.email); // let them retry at once
    throw new HttpError(502, 'mail_failed');
  }
}

// Step 1: check the details and send a code. Nothing is created yet.
export async function startSignup(db, body) {
  const { email, role } = classifyEmail(body.email);
  const name = cleanName(body.name);
  const password = String(body.password ?? '');
  checkPassword(password);
  if (emailTaken(db, email)) throw new HttpError(409, 'email_taken');
  db.prepare('DELETE FROM signups WHERE expires_at < ?').run(Date.now() - 24 * 3600 * 1000);
  const before = db.prepare('SELECT * FROM signups WHERE email = ?').get(email);
  db.prepare(`INSERT INTO signups (email, name, role, password_hash, code_hash, expires_at) VALUES (?, ?, ?, ?, '', 0)
    ON CONFLICT(email) DO UPDATE SET name = excluded.name, role = excluded.role, password_hash = excluded.password_hash`)
    .run(email, name, role, hashPassword(password));
  return sendCode(db, { ...(before || {}), ...db.prepare('SELECT * FROM signups WHERE email = ?').get(email) });
}

export async function resendCode(db, body) {
  const signup = db.prepare('SELECT * FROM signups WHERE email = ?').get(asciiDigits(body.email).trim().toLowerCase());
  if (!signup) throw bad('signup_not_found');
  return sendCode(db, signup);
}

// Step 2: the right code creates the account (returned so the caller can sign the person in).
export function verifySignup(db, body) {
  const email = asciiDigits(body.email).trim().toLowerCase();
  const code = asciiDigits(body.code).replace(/\s/g, '');
  const signup = db.prepare('SELECT * FROM signups WHERE email = ?').get(email);
  if (!signup || !signup.code_hash) throw bad('signup_not_found');
  if (Date.now() > signup.expires_at) throw bad('code_expired');
  if (signup.attempts >= MAX_ATTEMPTS) throw bad('code_attempts');
  if (!/^\d{4}$/.test(code) || !sameHash(codeHash(email, code), signup.code_hash)) {
    db.prepare('UPDATE signups SET attempts = attempts + 1 WHERE email = ?').run(email);
    const left = MAX_ATTEMPTS - signup.attempts - 1;
    throw bad(left > 0 ? 'code_wrong' : 'code_attempts', { left });
  }
  if (emailTaken(db, email)) throw new HttpError(409, 'email_taken');
  const { lastInsertRowid } = db.prepare('INSERT INTO users (username, name, role, email, password_hash) VALUES (?, ?, ?, ?, ?)')
    .run(email, signup.name, signup.role, email, signup.password_hash);
  db.prepare('DELETE FROM signups WHERE email = ?').run(email);
  return db.prepare('SELECT * FROM users WHERE id = ?').get(Number(lastInsertRowid));
}
