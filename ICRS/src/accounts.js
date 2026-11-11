// Self sign-up for students and faculty with their university email, confirmed by a 4-digit code sent to
// that address (proof the address is real and theirs). The account is created only after the code is right.
//
// University email; the domain tells students from faculty:
//   student  202201760@stu.jazanu.edu.sa   9 digits before "@", the first four a year from 2017 to 2040
//   faculty  aalharbi@jazanu.edu.sa        letters (and digits) before "@"
//
// The same kind of code also lets people who forgot their password choose a new one.
import crypto from 'node:crypto';
import { HttpError, bad } from './http.js';
import { hashPassword, verifyPassword } from './auth.js';
import { sendMail, mailConfig } from './mail.js';

export const STUDENT_DOMAIN = 'stu.jazanu.edu.sa';
export const FACULTY_DOMAIN = 'jazanu.edu.sa';
const DOMAINS = { student: STUDENT_DOMAIN, faculty: FACULTY_DOMAIN }; // named in the error messages
const STUDENT_ID_DIGITS = 9;
const FIRST_YEAR = 2017;
const LAST_YEAR = 2040;
const CODE_MINUTES = 10; // a code works for 10 minutes
const MAX_ATTEMPTS = 5; // wrong tries per code, then a new code is needed
const RESEND_SECONDS = 60; // between two codes
const MAX_CODES_PER_HOUR = 5; // per email address
// Code emails of every kind (sign-up and password reset) are also capped per visitor address and per day,
// so nobody can use the site to flood inboxes and get the sending Gmail account suspended. The per-address
// cap is generous because a whole campus can share one public address; Gmail allows about 500 a day.
export const MAIL_LIMITS = { perAddressHour: 30, perDay: 300 };
// Wrong codes for one email in 24 hours (all its codes together). Without this, 5 codes an hour with 5 tries
// each would allow about 600 guesses a day at a 4-digit code; with it, the chance is about 1 in 1000.
const MAX_WRONG_CODES_PER_DAY = 10;
const DAY = 24 * 3600 * 1000;

function checkCodeFailures(db, email) {
  const now = Date.now();
  db.prepare('DELETE FROM code_failures WHERE at < ?').run(now - 2 * DAY);
  const { n, first } = db.prepare('SELECT COUNT(*) AS n, MIN(at) AS first FROM code_failures WHERE email = ? AND at > ?').get(email, now - DAY);
  if (n >= MAX_WRONG_CODES_PER_DAY) throw bad('code_locked_day', { hours: Math.max(1, Math.ceil((first + DAY - now) / 3600000)) });
}
const logCodeFailure = (db, email) => db.prepare('INSERT INTO code_failures (email, at) VALUES (?, ?)').run(email, Date.now());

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

export function checkPassword(password) {
  if (password.length < 8 || password.length > 128 || !/\p{L}/u.test(password) || !/\d/.test(password)) {
    throw bad('weak_new_password');
  }
}

const codeHash = (email, code) => crypto.createHash('sha256').update(`${email}:${code}`).digest('hex');
const sameHash = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const emailTaken = (db, email) => !!db.prepare('SELECT 1 FROM users WHERE lower(email) = ? OR lower(username) = ?').get(email, email);

// Throws when this visitor address asked for too many code emails this hour, or the site sent too many today.
function checkMailBudget(db, ip) {
  const now = Date.now();
  db.prepare('DELETE FROM mail_log WHERE at < ?').run(now - 48 * 3600 * 1000);
  const recent = db.prepare('SELECT COUNT(*) AS n, MIN(at) AS first FROM mail_log WHERE ip = ? AND at > ?').get(ip, now - 3600 * 1000);
  if (recent.n >= MAIL_LIMITS.perAddressHour) {
    throw new HttpError(429, 'too_many_codes_ip', { minutes: Math.max(1, Math.ceil((recent.first + 3600 * 1000 - now) / 60000)) });
  }
  const today = db.prepare('SELECT COUNT(*) AS n FROM mail_log WHERE delivered = 1 AND at > ?').get(now - 24 * 3600 * 1000).n;
  if (today >= MAIL_LIMITS.perDay) throw new HttpError(429, 'mail_daily_limit');
}
const logMail = (db, ip, kind, delivered) =>
  db.prepare('INSERT INTO mail_log (ip, kind, delivered, at) VALUES (?, ?, ?, ?)').run(ip, kind, delivered ? 1 : 0, Date.now());

// Makes a new code for a row of `table` (signups or password_resets) and emails it, within all the limits.
// deliver = false (a reset for an email with no account) goes through the same steps but sends nothing.
async function sendCode(db, { table, row, ip, kind, message, deliver = true }) {
  const now = Date.now();
  const hourAgo = now - 3600 * 1000;
  const sends = row.first_sent_at && row.first_sent_at > hourAgo ? row.sends : 0;
  if (row.sent_at && now - row.sent_at < RESEND_SECONDS * 1000) {
    throw bad('code_wait', { seconds: Math.ceil((RESEND_SECONDS * 1000 - (now - row.sent_at)) / 1000) });
  }
  if (sends >= MAX_CODES_PER_HOUR) throw bad('too_many_codes');
  checkCodeFailures(db, row.email); // no new codes while this email is locked for the day
  checkMailBudget(db, ip);
  const code = String(crypto.randomInt(0, 10000)).padStart(4, '0');
  db.prepare(`UPDATE ${table} SET code_hash = ?, expires_at = ?, attempts = 0, sent_at = ?, sends = ?,
    first_sent_at = CASE WHEN ? = 0 THEN ? ELSE first_sent_at END WHERE email = ?`)
    .run(deliver ? codeHash(row.email, code) : '', now + CODE_MINUTES * 60 * 1000, now, sends + 1, sends, now, row.email);
  const answer = { email: row.email, minutes: CODE_MINUTES, resendSeconds: RESEND_SECONDS };
  if (!deliver) {
    logMail(db, ip, kind, false);
    const cfg = mailConfig();
    return { ...answer, delivery: cfg.enabled ? 'email' : 'console', from: cfg.from };
  }
  try {
    const { delivery, from } = await sendMail({ to: row.email, ...message(code) });
    logMail(db, ip, kind, true);
    return { ...answer, delivery, from };
  } catch (err) {
    console.error('Code email failed:', err.message);
    logMail(db, ip, kind, false);
    db.prepare(`UPDATE ${table} SET sent_at = 0 WHERE email = ?`).run(row.email); // let them retry at once
    throw new HttpError(502, 'mail_failed');
  }
}

const signupMessage = name => code => ({
  subject: `رمز التحقق: ${code} · ICRS verification code`,
  text: [
    `مرحباً ${name}،`,
    `رمز التحقق لإنشاء حسابك في نظام حجز القاعات الذكي (جامعة جازان) هو: ${code}`,
    `الرمز صالح لمدة ${CODE_MINUTES} دقائق. إذا لم تطلب إنشاء حساب فتجاهل هذه الرسالة.`,
    '',
    `Hello ${name},`,
    `Your verification code for the Intelligent Classroom Reservation System (Jazan University) is: ${code}`,
    `It is valid for ${CODE_MINUTES} minutes. If you did not ask to create an account, ignore this message.`,
  ].join('\n'),
});

const sendSignupCode = async (db, signup, ip) => ({
  ...(await sendCode(db, { table: 'signups', row: signup, ip, kind: 'signup', message: signupMessage(signup.name) })),
  role: signup.role,
});

// Step 1: check the details and send a code. Nothing is created yet.
export async function startSignup(db, body, { ip = 'unknown' } = {}) {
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
  return sendSignupCode(db, { ...(before || {}), ...db.prepare('SELECT * FROM signups WHERE email = ?').get(email) }, ip);
}

export async function resendCode(db, body, { ip = 'unknown' } = {}) {
  const signup = db.prepare('SELECT * FROM signups WHERE email = ?').get(asciiDigits(body.email).trim().toLowerCase());
  if (!signup) throw bad('signup_not_found');
  return sendSignupCode(db, signup, ip);
}

// Step 2: the right code creates the account (returned so the caller can sign the person in).
export function verifySignup(db, body) {
  const email = asciiDigits(body.email).trim().toLowerCase();
  const code = asciiDigits(body.code).replace(/\s/g, '');
  const signup = db.prepare('SELECT * FROM signups WHERE email = ?').get(email);
  if (!signup || !signup.code_hash) throw bad('signup_not_found');
  if (Date.now() > signup.expires_at) throw bad('code_expired');
  if (signup.attempts >= MAX_ATTEMPTS) throw bad('code_attempts');
  checkCodeFailures(db, email);
  if (!/^\d{4}$/.test(code) || !sameHash(codeHash(email, code), signup.code_hash)) {
    db.prepare('UPDATE signups SET attempts = attempts + 1 WHERE email = ?').run(email);
    logCodeFailure(db, email);
    const left = MAX_ATTEMPTS - signup.attempts - 1;
    throw bad(left > 0 ? 'code_wrong' : 'code_attempts', { left });
  }
  if (emailTaken(db, email)) throw new HttpError(409, 'email_taken');
  const { lastInsertRowid } = db.prepare('INSERT INTO users (username, name, role, email, password_hash) VALUES (?, ?, ?, ?, ?)')
    .run(email, signup.name, signup.role, email, signup.password_hash);
  db.prepare('DELETE FROM signups WHERE email = ?').run(email);
  return db.prepare('SELECT * FROM users WHERE id = ?').get(Number(lastInsertRowid));
}

// ---- Forgot password ------------------------------------------------------------------------
// The code goes to the account's email, so only the owner of that inbox can choose a new password.
// Accounts that registered with their university email have it as both username and email.
const accountByEmail = (db, email) => db.prepare(`SELECT * FROM users WHERE lower(email) = ? OR lower(username) = ?
  ORDER BY lower(email) = ? DESC LIMIT 1`).get(email, email, email);

const resetMessage = name => code => ({
  subject: `رمز استعادة كلمة المرور: ${code} · ICRS password reset code`,
  text: [
    `مرحباً ${name}،`,
    `طلبتَ تغيير كلمة المرور لحسابك في نظام حجز القاعات الذكي (جامعة جازان). الرمز هو: ${code}`,
    `الرمز صالح لمدة ${CODE_MINUTES} دقائق. إذا لم تطلب ذلك فتجاهل هذه الرسالة، وتبقى كلمة مرورك كما هي.`,
    '',
    `Hello ${name},`,
    `You asked to change the password of your account on the Intelligent Classroom Reservation System (Jazan University). Your code is: ${code}`,
    `It is valid for ${CODE_MINUTES} minutes. If you did not ask for this, ignore this message: your password stays the same.`,
  ].join('\n'),
});

// Step 1: a code to the account's email. The answer looks the same whether or not an account has that
// email (and the same waits and limits apply), so the form cannot be used to find out who has an account.
export async function startReset(db, body, { ip = 'unknown' } = {}) {
  const email = asciiDigits(body.email).trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw bad('email_format');
  const user = accountByEmail(db, email);
  const usable = !!user && user.password_hash !== 'locked'; // locked demo accounts stay locked
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  db.prepare('DELETE FROM password_resets WHERE expires_at < ? AND sent_at < ?').run(dayAgo, dayAgo);
  db.prepare(`INSERT INTO password_resets (email, user_id) VALUES (?, ?)
    ON CONFLICT(email) DO UPDATE SET user_id = excluded.user_id`).run(email, usable ? user.id : null);
  const row = db.prepare('SELECT * FROM password_resets WHERE email = ?').get(email);
  return sendCode(db, { table: 'password_resets', row, ip, kind: 'reset', message: resetMessage(user?.name || ''), deliver: usable });
}

// Step 2: the right code and a new password. Every device signed in to the account is signed out; the
// caller signs this one in. Returns the account.
export function finishReset(db, body) {
  const email = asciiDigits(body.email).trim().toLowerCase();
  const code = asciiDigits(body.code).replace(/\s/g, '');
  const password = String(body.password ?? '');
  const row = db.prepare('SELECT * FROM password_resets WHERE email = ?').get(email);
  if (!row || !row.sent_at) throw bad('reset_not_found');
  if (Date.now() > row.expires_at) throw bad('code_expired');
  if (row.attempts >= MAX_ATTEMPTS) throw bad('code_attempts');
  checkPassword(password); // before the code, so a weak password does not use up a try
  checkCodeFailures(db, email);
  if (!/^\d{4}$/.test(code) || !row.code_hash || !sameHash(codeHash(email, code), row.code_hash)) {
    db.prepare('UPDATE password_resets SET attempts = attempts + 1 WHERE email = ?').run(email);
    logCodeFailure(db, email);
    const left = MAX_ATTEMPTS - row.attempts - 1;
    throw bad(left > 0 ? 'code_wrong' : 'code_attempts', { left });
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  if (!user) throw bad('reset_not_found');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
  db.prepare('DELETE FROM password_resets WHERE email = ?').run(email);
  return user;
}

// ---- Change password (signed in) --------------------------------------------------------------
// Needs the current password. Other devices signed in to the account are signed out; this one stays.
export function changePassword(db, user, body, keepToken) {
  const current = String(body.current ?? '');
  const password = String(body.password ?? '');
  const { password_hash: stored } = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id);
  if (!verifyPassword(current, stored)) throw bad('wrong_current_password');
  checkPassword(password);
  if (password === current) throw bad('same_password');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), user.id);
  const { changes } = db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(user.id, keepToken || '');
  return { ok: true, signedOut: Number(changes) };
}
