// Presentation layer: a single-page app (hash routing) over the ICRS JSON API.
import { t, lang, setLang, applyLang, fmtDate, fmtDay, roomName } from './i18n.js';
import {
  $, $$, esc, te, icon, toast, openModal, confirmDialog, promptDialog, statusChip, resChip, option,
  loading, emptyState, toMin, fromMin, todayStr, nowHM, addDays, dow, tr, initPickers,
} from './ui.js';
import { initTheme, themeButton } from './theme.js';

const app = document.getElementById('app');
const state = { user: null, unread: 0, pending: 0, meta: null, timers: [] };
const roomsFilter = { building: '', type: '', q: '' };

// ---- API ---------------------------------------------------------------------------------
async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const isJson = (res.headers.get('content-type') || '').includes('json');
  const data = isJson ? await res.json() : await res.text();
  if (!res.ok) {
    const err = new Error(data?.error || res.statusText);
    err.status = res.status;
    err.data = isJson ? data : {};
    if (res.status === 401 && path !== '/login' && path !== '/me') {
      state.user = null;
      route();
    }
    throw err;
  }
  return data;
}

function errText(err) {
  const code = err?.data?.error;
  if (code) {
    const msg = t(`err.${code}`, err.data);
    if (msg !== `err.${code}`) return msg;
  }
  return t('err.generic');
}

const errorBox = err => `<div class="alert error">${icon('alert')} ${esc(typeof err === 'string' ? err : errText(err))}</div>`;

// ---- Formatting --------------------------------------------------------------------------
const typeName = type => t(`type.${type}`);
const firstName = name => name.replace(/^Dr\.\s*/, '').split(' ')[0];
const initials = name => name.replace(/^Dr\.\s*/, '').split(/\s+/).slice(0, 2).map(w => w[0] || '').join('').toUpperCase();
const noteText = note => (note?.startsWith('timetable:') ? t('res.timetableNote', { course: note.slice(10) }) : note || '');
const isUpcoming = r => r.date > todayStr() || (r.date === todayStr() && r.end_time > nowHM());
const untilText = date => (date ? t('common.untilDate', { date: fmtDay(date) }) : t('common.untilFurther'));

function greetingKey() {
  const h = new Date().getHours();
  return h < 12 ? 'dash.morning' : h < 17 ? 'dash.afternoon' : 'dash.evening';
}

function conflictText(c) {
  if (c.type === 'maintenance') {
    return t('conflict.maintenance', { note: c.note || '—', until: untilText(c.until) });
  }
  if (c.type === 'lecture') {
    return t('conflict.lecture', { course: c.course_code, section: c.section, instructor: c.instructor || '—', time: tr(c.start, c.end) });
  }
  return t(c.status === 'pending' ? 'conflict.pending' : 'conflict.reservation', { user: c.user_name, time: tr(c.start, c.end) });
}

function occupantText(r) {
  const o = r.occupant;
  if (!o) return '';
  if (o.type === 'maintenance') return t('occ.faulty', { note: o.note || '—' });
  if (o.type === 'lecture') return t('occ.lecture', { course: o.course_code, instructor: o.instructor || '—', time: tr(o.start, o.end) });
  return t(o.status === 'pending' ? 'occ.pending' : 'occ.reservation', { user: o.user_name, time: tr(o.start, o.end) });
}

function notifText({ kind, data }) {
  let s = t(`notif.${kind}`, { ...data, date: data.date ? fmtDay(data.date) : '', time: data.start ? tr(data.start, data.end) : '' });
  if (data.note) s += ` — ${t('notif.note', { note: data.note })}`;
  return s;
}

const NOTIF_ICON = {
  request_new: 'inbox', request_approved: 'check', request_rejected: 'x', room_maintenance: 'tool',
  timetable_clash: 'calendar', cancelled_by_admin: 'x',
};

// Next quarter hour today, or tomorrow morning when the day is nearly over.
// Students book at least two hours ahead (the server enforces it; the forms start there already).
const STUDENT_NOTICE_MIN = 120;
const noticeMinutes = () => (state.user?.role === 'student' ? STUDENT_NOTICE_MIN : 0);

function defaultWindow() {
  const now = new Date();
  let date = todayStr();
  let m = Math.max(Math.ceil((now.getHours() * 60 + now.getMinutes() + noticeMinutes()) / 15) * 15, 8 * 60);
  if (m + 60 > 21 * 60) {
    date = addDays(date, 1);
    m = 8 * 60;
  }
  return { date, start: fromMin(m), end: fromMin(m + 60) };
}

// The earliest moment a student may book (mirrors the server): now + 2 h rounded up to five minutes,
// inside booking hours.
function studentEarliest() {
  let date = todayStr();
  let m = Math.ceil((toMin(nowHM()) + STUDENT_NOTICE_MIN) / 5) * 5;
  if (m >= 24 * 60) {
    date = addDays(date, 1);
    m -= 24 * 60;
  }
  if (m >= 22 * 60) {
    date = addDays(date, 1);
    m = 0;
  }
  return { date, start: fromMin(Math.max(m, 7 * 60)) };
}

// Moves a window so it starts at `to` ({ date, start }) with the same length; null when it no longer fits the day.
function shiftWindow(w, to) {
  const len = toMin(w.end) - toMin(w.start);
  const end = toMin(to.start) + len;
  return end <= 22 * 60 ? { ...w, date: to.date, start: to.start, end: fromMin(end) } : null;
}

// ---- Router ------------------------------------------------------------------------------
const ROUTES = [
  ['/dashboard', viewDashboard],
  ['/search', viewSearch],
  ['/rooms', viewRooms],
  ['/rooms/:id', viewRoom],
  ['/my', viewMyReservations],
  ['/admin/requests', viewAdminRequests, ['admin']],
  ['/admin/rooms', viewAdminRooms, ['admin']],
  ['/admin/users', viewAdminUsers, ['admin']],
  ['/admin/timetable', viewAdminTimetable, ['admin']],
];

function parseHash() {
  const [path, qs] = (location.hash.slice(1) || '/dashboard').split('?');
  return { path, query: Object.fromEntries(new URLSearchParams(qs || '')) };
}

function matchPath(pattern, path) {
  const keys = [];
  const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)'))}$`);
  const m = path.match(re);
  return m ? Object.fromEntries(keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])) : null;
}

async function route() {
  state.timers.forEach(clearInterval);
  state.timers = [];
  if (!state.user) return viewLogin();
  const { path, query } = parseHash();
  for (const [pattern, view, roles] of ROUTES) {
    const params = matchPath(pattern, path);
    if (!params || (roles && !roles.includes(state.user.role))) continue;
    renderShell(pattern);
    const el = $('#view');
    el.innerHTML = loading();
    try {
      await view(el, params, query);
    } catch (err) {
      if (err.status !== 401) el.innerHTML = errorBox(err);
    }
    return;
  }
  location.hash = '#/dashboard';
}

const reload = () => route();

// ---- Sign in / sign up -------------------------------------------------------------------
// University email (the server checks the same rules); the domain tells students from faculty:
//   students  202000000@stu.jazanu.edu.sa  9 digits, the first four a year from 2017 to 2040
//   faculty   aalharbi@jazanu.edu.sa       letters (and digits)
const STUDENT_DOMAIN = 'stu.jazanu.edu.sa';
const FACULTY_DOMAIN = 'jazanu.edu.sa';
const EMAIL_VARS = { student: STUDENT_DOMAIN, faculty: FACULTY_DOMAIN, from: 2017, to: 2040 };
const toAscii = s => String(s ?? '').replace(/[\u0660-\u0669\u06F0-\u06F9]/g, d => String(d.charCodeAt(0) & 0xf));

// Shown under the email field before anything is typed.
const emailHelp = () => `<span class="muted block">${te('signup.helpStudent')} <bdi dir="ltr">202000000@${STUDENT_DOMAIN}</bdi></span>
  <span class="muted block">${te('signup.helpFaculty')} <bdi dir="ltr">name@${FACULTY_DOMAIN}</bdi></span>`;

function emailKind(raw) {
  const email = toAscii(raw).trim().toLowerCase();
  if (!email) return null;
  const m = email.match(/^([^@\s]+)@([^@\s]+)$/);
  if (!m) return { error: 'email_format' };
  const [, local, domain] = m;
  if (domain === STUDENT_DOMAIN) {
    if (!/^\d+$/.test(local)) return { error: 'student_needs_number' };
    if (local.length !== 9) return { error: 'student_id_length' };
    const year = Number(local.slice(0, 4));
    return year < 2017 || year > 2040 ? { error: 'student_id_year' } : { role: 'student' };
  }
  if (domain === FACULTY_DOMAIN) {
    if (/^\d+$/.test(local)) return { error: 'faculty_needs_name' };
    return /^[a-z0-9._-]+$/.test(local) && /[a-z]/.test(local) ? { role: 'instructor' } : { error: 'email_local' };
  }
  return { error: 'email_domain' };
}

let signup = null; // the sign-up waiting for its code: { email, role, name, delivery, resendAt, minutes }
let reset = null; // the password reset waiting for its code: { email, delivery, from, resendAt, minutes }

const codeBoxesHtml = () => `<div class="code-boxes" dir="ltr">${[0, 1, 2, 3].map(i => `<input class="code-box" inputmode="numeric" maxlength="1" aria-label="${te('verify.digit', { n: i + 1 })}" ${i === 0 ? 'autocomplete="one-time-code"' : ''}>`).join('')}</div>`;

// Four one-digit boxes for an emailed code: typing moves along, Backspace goes back, a pasted or
// auto-filled code spreads over the boxes, and onFull runs once all four are filled. Returns the code.
function wireCodeBoxes(boxes, onFull) {
  const code = () => boxes.map(b => b.value).join('');
  const fill = digits => {
    [...digits].slice(0, 4).forEach((d, i) => { boxes[i].value = d; });
    boxes[Math.min(digits.length, 3)].focus();
    if (code().length === 4) onFull();
  };
  boxes.forEach((b, i) => {
    b.addEventListener('input', () => {
      const digits = toAscii(b.value).replace(/\D/g, '');
      if (digits.length > 1) return fill(code().slice(0, i) + digits); // typed fast or pasted into one box
      b.value = digits;
      if (digits && i < 3) boxes[i + 1].focus();
      if (code().length === 4) onFull();
    });
    b.addEventListener('keydown', e => {
      if (e.key === 'Backspace' && !b.value && i > 0) boxes[i - 1].focus();
    });
    b.addEventListener('paste', e => {
      e.preventDefault();
      fill(toAscii(e.clipboardData.getData('text')).replace(/\D/g, ''));
    });
  });
  return code;
}

// "Resend" waits a minute between codes; at() gives the moment it may be pressed again.
function resendCountdown(button, at) {
  const tick = () => {
    if (!button.isConnected) return;
    const left = Math.ceil((at() - Date.now()) / 1000);
    button.disabled = left > 0;
    button.textContent = left > 0 ? t('verify.resendIn', { n: left }) : t('verify.resend');
    if (left > 0) setTimeout(tick, 1000);
  };
  return tick;
}

// Room codes (G188, F134, S304 ...) drifting down behind the sign-in card, sign-in page only.
// Three depths: small ones are fainter and slower, so the field reads as calm background texture.
// Each code fades out before the bottom of the page; CSS keeps them still for reduced motion.
function codeRain() {
  // The sign-in column is about half the screen on desktop and the full width on a phone.
  const width = innerWidth > 960 ? innerWidth * 0.476 : innerWidth;
  const count = Math.max(9, Math.min(30, Math.round(width / 38)));
  // Speeds are in pixels per second, so the pace feels the same on short and tall screens.
  const depths = [
    { size: [11, 13], alpha: 0.45, speed: 24 },
    { size: [15, 18], alpha: 0.7, speed: 32 },
    { size: [21, 26], alpha: 1, speed: 42 },
  ];
  const travel = Math.max(innerHeight, 640) * 0.96;
  const pick = ([a, b]) => a + Math.random() * (b - a);
  const code = () => 'GFS'[Math.floor(Math.random() * 3)] + String(1 + Math.floor(Math.random() * 320)).padStart(3, '0');
  let html = '';
  for (let i = 0; i < count; i++) {
    const d = depths[i % 3];
    const secs = travel / (d.speed * pick([0.88, 1.12]));
    // Spread across the width in even lanes with a little jitter, so they never bunch up.
    const x = (i + 0.15 + Math.random() * 0.7) / count;
    html += `<span style="--x:${x.toFixed(3)};--s:${pick(d.size).toFixed(1)}px;--o:${d.alpha};--t:${secs.toFixed(1)}s;--wait:${(-Math.random() * secs).toFixed(1)}s;--y:${(Math.random() * 62).toFixed(1)}%">${code()}</span>`;
  }
  return `<div class="code-rain" aria-hidden="true">${html}</div>`;
}

function viewLogin(mode = 'login') {
  document.title = `ICRS · ${t({ login: 'login.title', forgot: 'forgot.title', reset: 'reset.title' }[mode] || 'signup.title')}`;
  app.innerHTML = `
  <div class="login">
    <section class="login-side">
      <div class="login-brand"><img src="img/icrs-mark.png" alt=""><span>ICRS</span></div>
      <div class="login-hero">
        <h1>${te('app.name')}</h1>
        <p>${te('login.tagline')}</p>
        <ul class="login-points">
          <li>${icon('grid')}<span>${te('login.point1')}</span></li>
          <li>${icon('star')}<span>${te('login.point2')}</span></li>
          <li>${icon('check')}<span>${te('login.point3')}</span></li>
        </ul>
      </div>
      <small>${te('app.college')}</small>
    </section>
    <section class="login-main">
      ${codeRain()}
      <div class="login-top"><button class="btn ghost sm" id="lang-btn">${icon('globe')}<span>${te('lang.switch')}</span></button>${themeButton()}</div>
      <div class="auth-slot" id="auth-slot"></div>
    </section>
  </div>`;
  $('#lang-btn').addEventListener('click', () => {
    setLang(lang() === 'ar' ? 'en' : 'ar');
    viewLogin(mode);
  });
  const slot = $('#auth-slot');
  slot.addEventListener('click', e => {
    const go = e.target.closest('[data-go]');
    if (!go) return;
    e.preventDefault();
    viewLogin(go.dataset.go);
  });
  if (mode === 'verify' && signup) drawVerify(slot);
  else if (mode === 'reset' && reset) drawReset(slot);
  else if (mode === 'forgot' || mode === 'reset') drawForgot(slot);
  else if (mode === 'register' || mode === 'verify') drawRegister(slot);
  else drawSignIn(slot);
}

async function enterApp(user) {
  await loadSession(user);
  if (!location.hash || location.hash === '#/') location.hash = '#/dashboard';
  else route();
}

function drawSignIn(slot) {
  slot.innerHTML = `
    <form class="login-card" id="login-form" novalidate>
      <h2>${te('login.title')}</h2>
      <p class="muted">${te('login.subtitle')}</p>
      <label class="field"><span>${te('login.username')}</span><input name="username" autocomplete="username" required dir="ltr" placeholder="202000000@${STUDENT_DOMAIN}"></label>
      <label class="field"><span>${te('login.password')}</span><input name="password" type="password" autocomplete="current-password" required dir="ltr"></label>
      <a href="#" class="forgot-link" data-go="forgot">${te('login.forgot')}</a>
      <div class="alert error" id="login-error" hidden></div>
      <button class="btn primary block" type="submit">${te('login.submit')}</button>
      <p class="auth-switch">${te('login.noAccount')} <a href="#" data-go="register">${te('login.toSignup')}</a></p>
    </form>`;
  const form = $('#login-form', slot);
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const box = $('#login-error', slot);
    box.hidden = true;
    try {
      const { user } = await api('/login', { method: 'POST', body: { username: toAscii(form.username.value), password: form.password.value } });
      await enterApp(user);
    } catch (err) {
      // After a couple of wrong passwords, say how many tries are left before signing in is paused.
      const d = err.data || {};
      box.textContent = d.error === 'bad_credentials' && d.left > 0 && d.left <= 3 ? t('err.bad_credentials_left', d) : errText(err);
      box.hidden = false;
    }
  });
  form.username.focus();
}

function drawForgot(slot) {
  slot.innerHTML = `
    <form class="login-card" id="forgot-form" novalidate>
      <span class="verify-icon">${icon('key')}</span>
      <h2>${te('forgot.title')}</h2>
      <p class="muted">${te('forgot.subtitle')}</p>
      <label class="field"><span>${te('signup.email')}</span><input name="email" type="email" inputmode="email" autocomplete="email" required dir="ltr" placeholder="202000000@${STUDENT_DOMAIN}" value="${esc(reset?.email || '')}"></label>
      <div class="alert error" id="forgot-error" hidden></div>
      <button class="btn primary block" type="submit">${icon('mail')}${te('forgot.submit')}</button>
      <p class="auth-switch"><a href="#" data-go="login">${te('forgot.back')}</a></p>
    </form>`;
  const form = $('#forgot-form', slot);
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const box = $('#forgot-error', slot);
    box.hidden = true;
    const email = toAscii(form.email.value).trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      box.textContent = t('err.email_format', EMAIL_VARS);
      box.hidden = false;
      return;
    }
    const btn = form.querySelector('[type=submit]');
    btn.disabled = true;
    try {
      const res = await api('/password/forgot', { method: 'POST', body: { email } });
      reset = { ...res, resendAt: Date.now() + res.resendSeconds * 1000 };
      viewLogin('reset');
    } catch (err) {
      btn.disabled = false;
      box.textContent = errText(err);
      box.hidden = false;
    }
  });
  form.email.focus();
}

function drawReset(slot) {
  slot.innerHTML = `
    <form class="login-card" id="reset-form" novalidate>
      <span class="verify-icon">${icon('key')}</span>
      <h2>${te('reset.title')}</h2>
      <p class="muted">${te('reset.sentTo')}</p>
      <div class="verify-to"><bdi dir="ltr">${esc(reset.email)}</bdi></div>
      ${reset.delivery === 'console'
        ? `<div class="alert warn">${icon('info')}<span>${te('verify.consoleMode')}</span></div>`
        : `<p class="muted">${te('verify.checkInbox', { from: reset.from || '' })}</p>`}
      ${codeBoxesHtml()}
      <label class="field"><span>${te('reset.newPassword')}</span><input name="password" type="password" autocomplete="new-password" required dir="ltr">
        <small class="muted">${te('signup.passwordHelp')}</small></label>
      <label class="field"><span>${te('signup.confirm')}</span><input name="confirm" type="password" autocomplete="new-password" required dir="ltr"></label>
      <div class="alert error" id="reset-error" hidden></div>
      <button class="btn primary block" type="submit">${icon('check')}${te('reset.submit')}</button>
      <div class="verify-links">
        <button type="button" class="btn ghost sm" id="resend"></button>
        <a href="#" data-go="forgot">${te('verify.changeEmail')}</a>
      </div>
      <p class="muted small">${te('verify.validFor', { n: reset.minutes })}</p>
    </form>`;
  const form = $('#reset-form', slot);
  const boxes = $$('.code-box', form);
  const errBox = $('#reset-error', form);
  const fail = msg => {
    errBox.textContent = msg;
    errBox.hidden = false;
  };
  const code = wireCodeBoxes(boxes, () => form.password.focus());
  const resend = $('#resend', form);
  const tick = resendCountdown(resend, () => reset?.resendAt ?? 0);
  tick();
  resend.addEventListener('click', async () => {
    errBox.hidden = true;
    try {
      const res = await api('/password/forgot', { method: 'POST', body: { email: reset.email } });
      reset = { ...reset, ...res, resendAt: Date.now() + res.resendSeconds * 1000 };
      boxes.forEach(b => { b.value = ''; });
      boxes[0].focus();
      toast(t('verify.resent'));
      tick();
    } catch (err) {
      fail(errText(err));
    }
  });

  let busy = false;
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (busy) return;
    errBox.hidden = true;
    if (code().length !== 4) return fail(t('verify.enterCode'));
    if (form.password.value !== form.confirm.value) return fail(t('err.password_mismatch'));
    busy = true;
    try {
      const { user } = await api('/password/reset', { method: 'POST', body: { email: reset.email, code: code(), password: form.password.value } });
      reset = null;
      toast(t('reset.done', { name: user.name }));
      await enterApp(user);
    } catch (err) {
      busy = false;
      fail(errText(err));
      if (/^code_/.test(err.data?.error || '')) {
        boxes.forEach(b => { b.value = ''; });
        boxes[0].focus();
      }
    }
  });
  boxes[0].focus();
}

function drawRegister(slot) {
  slot.innerHTML = `
    <form class="login-card" id="signup-form" novalidate>
      <h2>${te('signup.title')}</h2>
      <p class="muted">${te('signup.subtitle')}</p>
      <label class="field"><span>${te('signup.email')}</span><input name="email" type="email" inputmode="email" autocomplete="email" required dir="ltr" placeholder="202000000@${STUDENT_DOMAIN}" value="${esc(signup?.email || '')}"></label>
      <div class="email-kind" id="email-kind" aria-live="polite">${emailHelp()}</div>
      <label class="field"><span>${te('signup.name')}</span><input name="name" autocomplete="name" required maxlength="80" value="${esc(signup?.name || '')}"></label>
      <label class="field"><span>${te('login.password')}</span><input name="password" type="password" autocomplete="new-password" required dir="ltr">
        <small class="muted">${te('signup.passwordHelp')}</small></label>
      <label class="field"><span>${te('signup.confirm')}</span><input name="confirm" type="password" autocomplete="new-password" required dir="ltr"></label>
      <div class="alert error" id="signup-error" hidden></div>
      <button class="btn primary block" type="submit">${icon('spark')}${te('signup.submit')}</button>
      <p class="auth-switch">${te('signup.haveAccount')} <a href="#" data-go="login">${te('login.title')}</a></p>
    </form>`;
  const form = $('#signup-form', slot);
  const kindBox = $('#email-kind', slot);
  const showKind = () => {
    const k = emailKind(form.email.value);
    kindBox.innerHTML = !k ? emailHelp()
      : k.error ? `<span class="kind bad">${icon('alert')}${te(`err.${k.error}`, EMAIL_VARS)}</span>`
        : `<span class="kind ok">${icon(k.role === 'student' ? 'users' : 'user')}${te(k.role === 'student' ? 'signup.isStudent' : 'signup.isFaculty')}</span>`;
  };
  form.email.addEventListener('input', showKind);
  if (form.email.value) showKind();
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const box = $('#signup-error', slot);
    box.hidden = true;
    const fail = msg => {
      box.textContent = msg;
      box.hidden = false;
    };
    const k = emailKind(form.email.value);
    if (!k || k.error) return fail(t(`err.${k ? k.error : 'email_format'}`, EMAIL_VARS));
    if (form.password.value !== form.confirm.value) return fail(t('err.password_mismatch'));
    const btn = form.querySelector('[type=submit]');
    btn.disabled = true;
    try {
      const res = await api('/register/start', { method: 'POST', body: { email: toAscii(form.email.value), name: form.name.value, password: form.password.value } });
      signup = { ...res, name: form.name.value.trim(), resendAt: Date.now() + res.resendSeconds * 1000 };
      viewLogin('verify');
    } catch (err) {
      btn.disabled = false;
      fail(errText(err));
    }
  });
  (form.email.value ? form.name : form.email).focus();
}

function drawVerify(slot) {
  slot.innerHTML = `
    <form class="login-card" id="verify-form" novalidate>
      <span class="verify-icon">${icon('mail')}</span>
      <h2>${te('verify.title')}</h2>
      <p class="muted">${te('verify.sentTo')}</p>
      <div class="verify-to"><bdi dir="ltr">${esc(signup.email)}</bdi></div>
      <p class="muted">${signup.delivery === 'email' ? `${te('verify.checkInbox', { from: signup.from || '' })} ` : ''}${te(signup.role === 'student' ? 'verify.forStudent' : 'verify.forFaculty')}</p>
      ${signup.delivery === 'console' ? `<div class="alert warn">${icon('info')}<span>${te('verify.consoleMode')}</span></div>` : ''}
      ${codeBoxesHtml()}
      <div class="alert error" id="verify-error" hidden></div>
      <button class="btn primary block" type="submit">${icon('check')}${te('verify.submit')}</button>
      <div class="verify-links">
        <button type="button" class="btn ghost sm" id="resend"></button>
        <a href="#" data-go="register">${te('verify.changeEmail')}</a>
      </div>
      <p class="muted small">${te('verify.validFor', { n: signup.minutes })}</p>
    </form>`;
  const form = $('#verify-form', slot);
  const boxes = $$('.code-box', form);
  const errBox = $('#verify-error', form);
  const code = wireCodeBoxes(boxes, () => form.requestSubmit());

  // "Resend" waits a minute between codes.
  const resend = $('#resend', form);
  const tick = resendCountdown(resend, () => signup?.resendAt ?? 0);
  tick();
  resend.addEventListener('click', async () => {
    errBox.hidden = true;
    try {
      const res = await api('/register/resend', { method: 'POST', body: { email: signup.email } });
      signup = { ...signup, ...res, resendAt: Date.now() + res.resendSeconds * 1000 };
      boxes.forEach(b => { b.value = ''; });
      boxes[0].focus();
      toast(t('verify.resent'));
      tick();
    } catch (err) {
      errBox.textContent = errText(err);
      errBox.hidden = false;
    }
  });

  let busy = false;
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (busy) return;
    errBox.hidden = true;
    if (code().length !== 4) {
      errBox.textContent = t('verify.enterCode');
      errBox.hidden = false;
      return;
    }
    busy = true;
    try {
      const { user } = await api('/register/verify', { method: 'POST', body: { email: signup.email, code: code() } });
      signup = null;
      toast(t('verify.welcome', { name: user.name }));
      await enterApp(user);
    } catch (err) {
      busy = false;
      errBox.textContent = errText(err);
      errBox.hidden = false;
      boxes.forEach(b => { b.value = ''; });
      boxes[0].focus();
    }
  });
  boxes[0].focus();
}

async function loadSession(user) {
  const me = await api('/me');
  state.meta = await api('/meta');
  state.user = user || me.user;
  state.unread = me.unread;
  state.pending = me.pending;
}

// ---- Layout ------------------------------------------------------------------------------
const NAV = [
  { path: '/dashboard', icon: 'home', label: 'nav.dashboard' },
  { path: '/search', icon: 'search', label: 'nav.search' },
  { path: '/rooms', icon: 'grid', label: 'nav.rooms' },
  { path: '/my', icon: 'calendar', label: 'nav.my' },
  { section: 'nav.admin', roles: ['admin'] },
  { path: '/admin/requests', icon: 'inbox', label: 'nav.requests', roles: ['admin'], badge: () => state.pending },
  { path: '/admin/rooms', icon: 'layers', label: 'nav.manageRooms', roles: ['admin'] },
  { path: '/admin/users', icon: 'users', label: 'nav.users', roles: ['admin'] },
  { path: '/admin/timetable', icon: 'upload', label: 'nav.timetable', roles: ['admin'] },
];

function renderShell(pattern) {
  const u = state.user;
  const active = pattern.startsWith('/rooms') ? '/rooms' : pattern;
  const item = NAV.find(n => n.path === active);
  document.title = `ICRS · ${item ? t(item.label) : t('app.name')}`;
  const nav = NAV.filter(n => !n.roles || n.roles.includes(u.role)).map(n => {
    if (n.section) return `<div class="nav-section">${te(n.section)}</div>`;
    const badge = n.badge?.();
    return `<a href="#${n.path}" class="nav-item${active === n.path ? ' active' : ''}">${icon(n.icon)}<span>${te(n.label)}</span>${badge ? `<span class="nav-badge" data-badge="${n.path}">${badge}</span>` : ''}</a>`;
  }).join('');

  app.innerHTML = `
  <div class="layout">
    <aside class="sidebar" id="sidebar">
      <a class="brand" href="#/dashboard"><img src="img/icrs-mark.png" alt=""><div><b>ICRS</b><small>${te('app.short')}</small></div></a>
      <nav>${nav}</nav>
      <div class="sidebar-foot">${te('app.university')}<br>${te('app.group')}</div>
    </aside>
    <div class="scrim" id="scrim"></div>
    <div class="main">
      <header class="topbar">
        <button class="icon-btn menu-btn" id="menu-btn" aria-label="${te('common.menu')}">${icon('menu')}</button>
        <div class="clock" id="clock"></div>
        <div class="top-actions">
          <button class="btn ghost sm" id="lang-btn">${icon('globe')}<span>${te('lang.switch')}</span></button>
          ${themeButton()}
          <div class="bell-wrap">
            <button class="icon-btn" id="bell" aria-label="${te('notif.title')}">${icon('bell')}${state.unread ? `<span class="bell-count">${state.unread}</span>` : ''}</button>
            <div class="dropdown" id="notif-panel" hidden></div>
          </div>
          <button type="button" class="user-chip" id="account-btn" title="${te('account.open')}" aria-label="${te('account.open')}"><span class="avatar">${esc(initials(u.name))}</span><span class="user-meta"><b>${esc(u.name)}</b><small>${te(`role.${u.role}`)}</small></span></button>
          <button class="icon-btn" id="logout" title="${te('common.logout')}" aria-label="${te('common.logout')}">${icon('logout', 'rtl-flip')}</button>
        </div>
      </header>
      <main class="content" id="view"></main>
    </div>
  </div>`;

  const sidebar = $('#sidebar');
  $('#menu-btn').addEventListener('click', () => sidebar.classList.toggle('open'));
  $('#scrim').addEventListener('click', () => sidebar.classList.remove('open'));
  $('#lang-btn').addEventListener('click', () => {
    setLang(lang() === 'ar' ? 'en' : 'ar');
    route();
  });
  $('#bell').addEventListener('click', toggleNotifications);
  $('#account-btn').addEventListener('click', accountModal);
  $('#logout').addEventListener('click', async () => {
    await api('/logout', { method: 'POST' }).catch(() => {});
    state.user = null;
    history.replaceState(null, '', location.pathname);
    viewLogin();
  });
  updateClock();
}

// "My account": who is signed in, and changing the password (the current one is needed). Other devices
// signed in to the account are signed out by the server; this one stays signed in.
function accountModal() {
  const u = state.user;
  openModal({
    title: t('account.title'),
    body: `<div class="account-card"><span class="avatar lg">${esc(initials(u.name))}</span>
        <div><b>${esc(u.name)}</b><small class="muted">${te(`role.${u.role}`)}</small><bdi dir="ltr" class="muted">${esc(u.email || u.username)}</bdi></div></div>
      ${u.email || u.role !== 'admin' ? '' : `<p class="hint">${icon('info')}<span>${te('account.noEmail')}</span></p>`}
      <form class="form" id="password-form">
        <h4 class="form-title">${icon('key')}${te('account.changePassword')}</h4>
        <label class="field"><span>${te('account.current')}</span><input name="current" type="password" autocomplete="current-password" required dir="ltr"></label>
        <label class="field"><span>${te('account.newPassword')}</span><input name="password" type="password" autocomplete="new-password" required dir="ltr">
          <small class="muted">${te('signup.passwordHelp')}</small></label>
        <label class="field"><span>${te('signup.confirm')}</span><input name="confirm" type="password" autocomplete="new-password" required dir="ltr"></label>
        <div class="form-msg"></div>
        <div class="form-actions"><button type="button" class="btn ghost" data-close>${te('common.cancel')}</button><button class="btn primary" type="submit">${te('account.changePassword')}</button></div>
      </form>`,
    onMount(modal, close) {
      const form = $('#password-form', modal);
      form.addEventListener('submit', async e => {
        e.preventDefault();
        const msg = $('.form-msg', form);
        msg.innerHTML = '';
        if (form.password.value !== form.confirm.value) {
          msg.innerHTML = errorBox(t('err.password_mismatch'));
          return;
        }
        try {
          const res = await api('/me/password', { method: 'POST', body: { current: form.current.value, password: form.password.value } });
          close();
          toast(res.signedOut ? t('account.changedOthers', { n: res.signedOut }) : t('account.changed'));
        } catch (err) {
          msg.innerHTML = errorBox(err);
        }
      });
    },
  });
}

function updateClock() {
  const el = $('#clock');
  if (el) el.innerHTML = `${icon('calendar')}<span>${esc(fmtDate(todayStr()))}</span><b dir="ltr">${nowHM()}</b>`;
}

function setPending(n) {
  state.pending = n;
  const badge = $('[data-badge="/admin/requests"]');
  if (badge && n) badge.textContent = n;
  else if (badge) badge.remove();
  else if (n) $('a[href="#/admin/requests"]')?.insertAdjacentHTML('beforeend', `<span class="nav-badge" data-badge="/admin/requests">${n}</span>`);
}

async function toggleNotifications() {
  const panel = $('#notif-panel');
  if (!panel.hidden) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  panel.innerHTML = `<div class="dropdown-h">${te('notif.title')}</div>${loading()}`;
  const { items } = await api('/notifications');
  panel.innerHTML = `<div class="dropdown-h">${te('notif.title')}</div>${items.length
    ? items.map(n => `<div class="notif${n.is_read ? '' : ' unread'}">${icon(NOTIF_ICON[n.kind] || 'bell')}<div><p>${esc(notifText(n))}</p><small>${esc(fmtDay(n.created_at.slice(0, 10)))} · <span dir="ltr">${esc(n.created_at.slice(11, 16))}</span></small></div></div>`).join('')
    : `<div class="empty sm">${te('notif.empty')}</div>`}`;
  if (state.unread) {
    await api('/notifications/read', { method: 'POST' });
    state.unread = 0;
    $('.bell-count')?.remove();
  }
}

// ---- Shared pieces -----------------------------------------------------------------------
function kpi(iconName, value, label, cls = '', href = '') {
  const tag = href ? 'a' : 'div';
  return `<${tag} class="kpi ${cls}"${href ? ` href="${href}"` : ''}><span class="kpi-icon">${icon(iconName)}</span><div><b>${value}</b><span>${esc(label)}</span></div></${tag}>`;
}

function statusKpis(c) {
  return `<div class="kpis">
    ${kpi('check', c.available, t('kpi.available'), 'ok', '#/rooms')}
    ${kpi('clock', c.busy, t('kpi.busy'), 'busy', '#/rooms')}
    ${kpi('inbox', c.pending, t('kpi.pending'), 'pending', '#/rooms')}
    ${kpi('tool', c.faulty, t('kpi.faulty'), 'faulty', '#/rooms')}
  </div>`;
}

function lectureRow(l, now) {
  const phase = now ? (now >= l.end_time ? 'done' : now >= l.start_time ? 'now' : '') : '';
  const who = state.user.role === 'student' ? l.instructor : `${t('common.section')} ${l.section}`;
  return `<div class="agenda-row ${phase}">
    <div class="agenda-time" dir="ltr"><b>${esc(l.start_time)}</b><small>${esc(l.end_time)}</small></div>
    <div class="agenda-body"><b>${esc(l.course_code)}</b><span>${esc(l.course_name || '')}</span><small>${esc(who || '')}</small></div>
    ${phase === 'now' ? `<span class="chip s-busy">${te('dash.now')}</span>` : ''}
    <a class="room-pill" href="#/rooms/${l.classroom_id}">${icon('pin')}${esc(l.room_no)}</a>
  </div>`;
}

function reservationRow(r) {
  return `<div class="agenda-row">
    <div class="agenda-time"><b>${esc(fmtDay(r.date))}</b><small>${esc(tr(r.start_time, r.end_time))}</small></div>
    <div class="agenda-body"><b>${esc(r.purpose)}</b><span>${esc(r.room_no)} · ${esc(lang() === 'ar' ? r.name_ar : r.name_en)}</span></div>
    ${resChip(r.status)}
  </div>`;
}

function roomCard(r, ctx, best = false) {
  const free = !r.status || r.status === 'available';
  return `<article class="room-card${best ? ' best' : ''}${free ? '' : ' unavailable'}">
    <div class="rc-top">
      <div><b class="rc-no">${esc(r.room_no)}</b><span class="rc-name">${esc(roomName(r))}</span></div>
      ${free ? (r.score != null ? `<span class="score" title="${te('search.score')}">${r.score}</span>` : '') : statusChip(r.status)}
    </div>
    <div class="rc-meta"><span>${icon('users')}${te('room.seats', { n: r.capacity })}</span><span>${esc(typeName(r.type))}</span><span>${te('building.short', { b: r.building })}</span></div>
    ${r.reasons?.length ? `<div class="reasons">${r.reasons.map(x => `<span class="reason">${te(`reason.${x}`)}</span>`).join('')}</div>` : ''}
    ${!free ? `<p class="rc-occ">${esc(occupantText(r))}</p>` : ''}
    <div class="rc-actions">
      <a class="btn ghost sm" href="#/rooms/${r.id}?date=${ctx.date}">${te('room.dayView')}</a>
      ${free ? (r.mine
        ? `<span class="chip r-${r.mine.status}" title="${te('search.mineWhen', { date: fmtDay(r.mine.date), time: tr(r.mine.start, r.mine.end) })}">${te(r.mine.status === 'pending' ? 'search.minePending' : 'search.mineApproved')}</span>`
        : r.full ? `<span class="chip">${te('search.limitChip')}</span>`
        : `<button type="button" class="btn primary sm" data-reserve="${r.id}">${te('reserve.button')}</button>`) : ''}
    </div>
  </article>`;
}

function conflictBox(data) {
  const alts = data.alternatives || { times: [], rooms: [] };
  return `<div class="alert error"><div><b>${te('conflict.title')}</b><ul>${data.conflicts.map(c => `<li>${esc(conflictText(c))}</li>`).join('')}</ul></div></div>
    ${alts.times.length ? `<div class="alt"><span>${te('conflict.otherTimes')}</span><div class="alt-list">${alts.times.map((a, i) => `<button type="button" class="btn sm" data-alt-time="${i}">${esc(fmtDay(a.date))} · ${esc(tr(a.start, a.end))}</button>`).join('')}</div></div>` : ''}
    ${alts.rooms.length ? `<div class="alt"><span>${te('conflict.otherRooms')}</span><div class="alt-list">${alts.rooms.map((r, i) => `<button type="button" class="btn sm" data-alt-room="${i}">${esc(r.room_no)} · ${esc(roomName(r))} · ${te('room.seats', { n: r.capacity })}</button>`).join('')}</div></div>` : ''}`;
}

// Reserve Classroom (with Check Booking Conflict and suggested alternatives).
// The earliest start for a window that has already begun today (now, rounded up to five minutes), or null.
function startedWindowFrom(date, start, end) {
  const now = nowHM();
  if (date !== todayStr() || start >= now || end <= now) return null;
  const from = fromMin(Math.ceil(toMin(now) / 5) * 5);
  return from < end ? from : null;
}

function openReserve(room, init, onDone) {
  const isStudent = state.user.role === 'student';
  let movedFrom = null;
  let noticeMoved = null;
  if (isStudent) {
    // Students: a time less than two hours away moves to the earliest allowed time, keeping its length.
    const earliest = studentEarliest();
    if (`${init.date} ${init.start}` < `${earliest.date} ${earliest.start}`) {
      const moved = shiftWindow(init, earliest);
      if (moved) {
        init = { ...init, ...moved };
        noticeMoved = moved;
      }
    }
  } else {
    // Instructors: a time that has already started (a slot freed by a rejected request, say) is booked from now on.
    movedFrom = startedWindowFrom(init.date, init.start, init.end);
    if (movedFrom) init = { ...init, start: movedFrom };
  }
  openModal({
    title: t('reserve.title', { room: room.room_no }),
    body: `
      <div class="reserve-room">${icon('door')}<div><b>${esc(room.room_no)} · ${esc(roomName(room))}</b><span>${te('room.seats', { n: room.capacity })} · ${esc(typeName(room.type))} · ${te('building.short', { b: room.building })}</span></div></div>
      <form id="reserve-form" class="form">
        <label class="field"><span>${te('field.date')}</span><input type="date" name="date" value="${esc(init.date)}" min="${todayStr()}" required></label>
        <div class="field-row">
          <label class="field"><span>${te('field.from')}</span><input type="time" name="start" value="${esc(init.start)}" required></label>
          <label class="field"><span>${te('field.to')}</span><input type="time" name="end" value="${esc(init.end)}" required></label>
        </div>
        <label class="field"><span>${te('field.attendees')}</span><input type="number" name="attendees" min="1" max="${room.capacity}" value="${esc(init.attendees ?? '')}" placeholder="${te('field.attendeesHint')}"></label>
        <label class="field"><span>${te('field.purpose')}</span><textarea name="purpose" rows="2" maxlength="200" required placeholder="${te('field.purposeHint')}">${esc(init.purpose ?? '')}</textarea></label>
        ${isStudent ? `<p class="hint">${icon('info')}<span>${te('reserve.studentNote')}</span></p>` : ''}
        ${movedFrom ? `<p class="hint">${icon('clock')}<span>${te('reserve.startedNote', { from: movedFrom })}</span></p>` : ''}
        ${noticeMoved ? `<p class="hint">${icon('clock')}<span>${te('reserve.noticeMoved', { when: `${fmtDay(noticeMoved.date)} ${tr(noticeMoved.start, noticeMoved.end)}` })}</span></p>` : ''}
        <div id="reserve-conflict"></div>
        <div class="form-actions">
          <button type="button" class="btn ghost" data-close>${te('common.cancel')}</button>
          <button class="btn primary" type="submit">${te(isStudent ? 'reserve.request' : 'reserve.confirm')}</button>
        </div>
      </form>`,
    onMount(modal, close) {
      const form = $('#reserve-form', modal);
      form.addEventListener('submit', async e => {
        e.preventDefault();
        const fd = Object.fromEntries(new FormData(form));
        const btn = form.querySelector('[type=submit]');
        const box = $('#reserve-conflict', form);
        btn.disabled = true;
        box.innerHTML = '';
        try {
          const res = await api('/reservations', { method: 'POST', body: { classroom_id: room.id, ...fd } });
          close();
          toast(t(res.status === 'approved' ? 'reserve.done' : 'reserve.sent', { room: room.room_no }));
          onDone?.();
        } catch (err) {
          btn.disabled = false;
          if (err.data?.error === 'already_started') {
            form.start.value = err.data.from;
            box.innerHTML = `<p class="hint">${icon('clock')}<span>${te('reserve.startedAdjusted', { from: err.data.from })}</span></p>`;
            return;
          }
          if (err.data?.error === 'too_soon') {
            // Less than two hours away: offer the earliest allowed time with the same length.
            const moved = shiftWindow(fd, { date: err.data.date, start: err.data.from });
            if (moved) {
              form.date.value = moved.date;
              form.start.value = moved.start;
              form.end.value = moved.end;
            }
            box.innerHTML = `<p class="hint">${icon('clock')}<span>${te(moved ? 'reserve.noticeAdjusted' : 'err.too_soon', {
              when: moved ? `${fmtDay(moved.date)} ${tr(moved.start, moved.end)}` : '', hours: err.data.hours, from: err.data.from,
            })}</span></p>`;
            return;
          }
          if (err.data?.error !== 'conflict') {
            box.innerHTML = errorBox(err);
            return;
          }
          box.innerHTML = conflictBox(err.data);
          const alts = err.data.alternatives;
          $$('[data-alt-time]', box).forEach(b => b.addEventListener('click', () => {
            const a = alts.times[Number(b.dataset.altTime)];
            form.date.value = a.date;
            form.start.value = a.start;
            form.end.value = a.end;
            box.innerHTML = '';
          }));
          $$('[data-alt-room]', box).forEach(b => b.addEventListener('click', () => {
            close();
            openReserve(alts.rooms[Number(b.dataset.altRoom)], fd, onDone);
          }));
        }
      });
    },
  });
}

// ---- Dashboard ---------------------------------------------------------------------------
async function viewDashboard(el) {
  if (state.user.role === 'admin') return viewAdminDashboard(el);
  const [dash, sched] = await Promise.all([api('/dashboard'), api('/my/schedule')]);
  const now = nowHM();
  const todays = sched.lectures.filter(l => l.day_of_week === dash.dow);
  let nextLine = '';
  if (!todays.length && sched.lectures.length) {
    const ranked = sched.lectures.map(l => ({ l, offset: (l.day_of_week - dash.dow + 7) % 7 || 7 }))
      .sort((a, b) => a.offset - b.offset || a.l.start_time.localeCompare(b.l.start_time));
    const { l } = ranked[0];
    nextLine = `<p class="muted">${te('dash.nextLecture', { day: t(`day.${l.day_of_week}`), time: l.start_time, course: l.course_code, room: l.room_no })}</p>`;
  }

  el.innerHTML = `
    <div class="page-head">
      <div><h1>${te(greetingKey(), { name: firstName(state.user.name) })}</h1><p class="muted">${esc(fmtDate(dash.date))}</p></div>
      <a class="btn primary" href="#/search">${icon('search')}${te('dash.findNow')}</a>
    </div>
    <h2 class="section-title">${te('dash.campusNow')}</h2>
    ${statusKpis(dash.counts)}
    <div class="grid-2">
      <section class="card">
        <div class="card-h"><h2>${te('dash.todayLectures')}</h2></div>
        ${todays.length ? `<div class="agenda">${todays.map(l => lectureRow(l, now)).join('')}</div>` : emptyState('clock', te(sched.lectures.length ? 'dash.noLecturesToday' : 'dash.noLectures'), nextLine)}
      </section>
      <section class="card">
        <div class="card-h"><h2>${te('dash.upcoming')}</h2><a class="link" href="#/my">${te('common.viewAll')}</a></div>
        ${dash.upcoming.length ? `<div class="agenda">${dash.upcoming.map(reservationRow).join('')}</div>` : emptyState('calendar', te('dash.noUpcoming'), `<a class="btn sm" href="#/search">${te('dash.bookRoom')}</a>`)}
      </section>
    </div>`;
}

// ---- Search ------------------------------------------------------------------------------
// Smart search, two ways: by time (which rooms are free then, ranked) or by room (its three nearest free times).
const SEARCH_DURATIONS = [30, 60, 90, 120, 180];
const durationText = m => t(`dur.${m}`);
const dayLabel = date => (date === todayStr() ? `${t('common.today')} · ${fmtDay(date)}`
  : date === addDays(todayStr(), 1) ? `${t('common.tomorrow')} · ${fmtDay(date)}` : fmtDate(date));

// The room code field's own suggestion list, styled like the rest of the site in light and dark
// mode (the browser's built-in list ignored both). Rooms are grouped by floor with their name and
// seats. Typing filters by code or name; arrow keys move, Enter picks, Escape closes.
function roomCombo(input, menu, roomsPromise) {
  const norm = s => String(s ?? '').toLowerCase().replace(/\s+/g, '');
  const floors = state.meta?.buildings || [];
  const floorRank = b => (floors.includes(b) ? floors.indexOf(b) : floors.length);
  let rooms = [];
  let shown = [];
  let active = -1;

  const setActive = (i, scroll = true) => {
    const old = menu.querySelector('.combo-opt.active');
    if (old) old.classList.remove('active');
    active = i;
    const opt = i >= 0 ? menu.querySelector(`#room-opt-${i}`) : null;
    if (!opt) { input.removeAttribute('aria-activedescendant'); return; }
    opt.classList.add('active');
    input.setAttribute('aria-activedescendant', opt.id);
    if (scroll) opt.scrollIntoView({ block: 'nearest' });
  };

  const draw = () => {
    const q = norm(input.value);
    const exact = rooms.find(r => norm(r.room_no) === q);
    // A complete code (picked or typed) shows the whole list with it marked; anything else filters.
    shown = !q || exact ? rooms : rooms.filter(r => norm(r.room_no).includes(q) || norm(roomName(r)).includes(q));
    let html = '';
    let floor = null;
    shown.forEach((r, i) => {
      if (r.building !== floor) {
        floor = r.building;
        html += `<div class="combo-group" role="presentation">${te('building.short', { b: floor })}</div>`;
      }
      const picked = r === exact;
      html += `<div class="combo-opt${picked ? ' picked' : ''}" role="option" id="room-opt-${i}" data-i="${i}" aria-selected="${picked}">
        <b dir="ltr">${esc(r.room_no)}</b><span>${esc(roomName(r))}</span><small>${icon('users')}${r.capacity}</small>${picked ? icon('check', 'combo-check') : '<i></i>'}</div>`;
    });
    menu.innerHTML = html || `<div class="combo-empty">${icon('search')}<span>${te('search.roomNoMatch')}</span></div>`;
    return exact ? shown.indexOf(exact) : (q && shown.length ? 0 : -1);
  };

  const isOpen = () => !menu.hidden;
  const show = () => {
    if (!rooms.length) return;
    const start = draw();
    menu.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    menu.scrollTop = 0;
    setActive(start);
  };
  const hide = () => {
    menu.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    active = -1;
  };
  const pick = i => {
    const r = shown[i];
    if (!r) return;
    input.value = r.room_no;
    hide();
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };

  input.addEventListener('focus', show);
  input.addEventListener('click', () => { if (!isOpen()) show(); });
  input.addEventListener('input', show);
  input.addEventListener('blur', hide);
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen()) { show(); return; }
      const last = shown.length - 1;
      if (last < 0) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive(active < 0 ? (step > 0 ? 0 : last) : Math.min(last, Math.max(0, active + step)));
    } else if (e.key === 'Enter' && isOpen() && active >= 0) {
      e.preventDefault(); // pick the room; a second Enter then runs the search
      pick(active);
    } else if (e.key === 'Escape' && isOpen()) {
      e.preventDefault();
      hide();
    }
  });
  // Keep the focus in the field while choosing with the mouse or a finger.
  menu.addEventListener('pointerdown', e => e.preventDefault());
  menu.addEventListener('click', e => {
    const opt = e.target.closest('.combo-opt');
    if (opt) pick(Number(opt.dataset.i));
  });
  menu.addEventListener('pointermove', e => {
    const opt = e.target.closest('.combo-opt');
    if (opt && Number(opt.dataset.i) !== active) setActive(Number(opt.dataset.i), false);
  });

  roomsPromise.then(list => {
    rooms = [...list].sort((a, b) => floorRank(a.building) - floorRank(b.building)
      || String(a.building).localeCompare(String(b.building))
      || String(a.room_no).localeCompare(String(b.room_no), 'en', { numeric: true }));
    if (document.activeElement === input) show();
  });
}

async function viewSearch(el, _params, query) {
  const def = defaultWindow();
  const mode = query.mode === 'room' ? 'room' : 'time';
  const q = {
    date: query.date || def.date, start: query.start || def.start, end: query.end || def.end,
    attendees: query.attendees || '', type: query.type || '', building: query.building || '',
    room: query.room || '', duration: SEARCH_DURATIONS.includes(Number(query.duration)) ? Number(query.duration) : 60,
  };
  const roomList = api('/rooms/status').then(d => d.rooms).catch(() => []); // suggestions for the room code
  el.innerHTML = `
    <div class="page-head"><div><h1>${te('search.title')}</h1><p class="muted">${te('search.subtitle')}</p></div></div>
    <div class="search-layout">
      <form class="card search-form" id="search-form" novalidate>
        <div class="seg search-mode" role="tablist">
          <button type="button" role="tab" data-mode="time" class="${mode === 'time' ? 'on' : ''}">${icon('clock')}${te('search.byTime')}</button>
          <button type="button" role="tab" data-mode="room" class="${mode === 'room' ? 'on' : ''}">${icon('door')}${te('search.byRoom')}</button>
        </div>
        <fieldset class="search-fields" data-for="time" ${mode === 'time' ? '' : 'hidden disabled'}>
          <label class="field"><span>${te('field.date')}</span><input type="date" name="date" value="${esc(q.date)}" required></label>
          <div class="field-row">
            <label class="field"><span>${te('field.from')}</span><input type="time" name="start" value="${esc(q.start)}" required></label>
            <label class="field"><span>${te('field.to')}</span><input type="time" name="end" value="${esc(q.end)}" required></label>
          </div>
          <label class="field"><span>${te('field.attendees')}</span><input type="number" name="attendees" min="1" max="500" value="${esc(q.attendees)}" placeholder="${te('field.attendeesHint')}"></label>
          <label class="field"><span>${te('field.type')}</span><select name="type">${option('', t('common.any'), q.type)}${state.meta.types.map(x => option(x, typeName(x), q.type)).join('')}</select></label>
          <label class="field"><span>${te('field.building')}</span><select name="building">${option('', t('common.any'), q.building)}${state.meta.buildings.map(b => option(b, t('building.short', { b }), q.building)).join('')}</select></label>
        </fieldset>
        <fieldset class="search-fields" data-for="room" ${mode === 'room' ? '' : 'hidden disabled'}>
          <input type="hidden" name="mode" value="room">
          <p class="search-ask">${icon('door')}<span>${te('search.roomAsk')}</span></p>
          <div class="field"><span id="room-code-label">${te('search.roomCode')}</span>
            <div class="combo">
              <input name="room" value="${esc(q.room)}" placeholder="${te('search.roomPh')}" autocomplete="off" spellcheck="false" required
                role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="room-menu" aria-labelledby="room-code-label">
              ${icon('chev-down', 'combo-arrow')}
              <div class="combo-menu" id="room-menu" role="listbox" aria-labelledby="room-code-label" hidden></div>
            </div>
          </div>
          <label class="field"><span>${te('search.duration')}</span><select name="duration">${SEARCH_DURATIONS.map(m => option(m, durationText(m), q.duration)).join('')}</select></label>
        </fieldset>
        <button class="btn primary block" type="submit">${icon('spark')}${te('search.submit')}</button>
        ${state.user.role === 'student' ? `<p class="hint">${icon('info')}<span>${te('search.studentNote')}</span></p>` : ''}
      </form>
      <div id="results"></div>
    </div>`;

  const form = $('#search-form', el);
  const box = $('#results', el);
  let current = mode;
  const params = () => new URLSearchParams(Object.entries(Object.fromEntries(new FormData(form))).filter(([, v]) => v !== ''));

  roomCombo(form.room, $('#room-menu', el), roomList);

  // Only the active way of searching takes part in the form (a disabled fieldset is skipped).
  const setMode = m => {
    current = m;
    $$('.search-mode button', form).forEach(b => b.classList.toggle('on', b.dataset.mode === m));
    $$('.search-fields', form).forEach(f => {
      const on = f.dataset.for === m;
      f.hidden = !on;
      f.disabled = !on;
    });
  };
  $$('.search-mode button', form).forEach(b => b.addEventListener('click', () => {
    if (b.dataset.mode === current) return;
    setMode(b.dataset.mode);
    if (current === 'room') {
      box.innerHTML = roomIntro();
      form.room.focus();
    } else form.requestSubmit();
  }));

  form.addEventListener('submit', e => {
    e.preventDefault();
    if (current === 'room' && !form.room.value.trim()) {
      form.room.focus();
      box.innerHTML = roomIntro();
      return;
    }
    const target = `#/search?${params()}`;
    if (location.hash === target) run();
    else location.hash = target;
  });

  const run = () => (current === 'room' ? runRoomSearch() : runSearch());
  const roomIntro = () => `<div class="card empty">${icon('door')}<p>${te('search.roomIntro')}</p></div>`;

  async function runSearch() {
    const fd = Object.fromEntries(new FormData(form));
    box.innerHTML = loading();
    let data;
    try {
      data = await api(`/search?${params()}`);
    } catch (err) {
      box.innerHTML = errorBox(err);
      return;
    }
    const ctx = { date: fd.date, start: fd.start, end: fd.end, attendees: fd.attendees || '' };
    if (data.tooSoon) {
      // Students book at least two hours ahead: offer the same length of time from the earliest allowed start.
      const moved = shiftWindow(fd, data.tooSoon);
      box.innerHTML = `<div class="card empty">${icon('clock')}<p>${te('search.tooSoon', { hours: data.tooSoon.hours })}</p>
        <span class="muted">${te('search.tooSoonFrom', { when: `${dayLabel(data.tooSoon.date)} ${data.tooSoon.start}` })}</span>
        ${moved ? `<button type="button" class="btn primary sm" id="use-earliest">${icon('spark')}${te('search.tooSoonUse', { time: tr(moved.start, moved.end) })}</button>` : ''}</div>`;
      $('#use-earliest', box)?.addEventListener('click', () => {
        form.date.value = moved.date;
        form.start.value = moved.start;
        form.end.value = moved.end;
        form.requestSubmit();
      });
      return;
    }
    // Rooms the student already has an open request or booking for cannot be requested again yet.
    const mine = new Map((data.mine || []).map(m => [m.classroom_id, m]));
    for (const r of [...data.available, ...data.unavailable]) if (mine.has(r.id)) r.mine = mine.get(r.id);
    // At most two open bookings per student: at the limit, nothing more can be requested for now.
    const full = !!data.limit && data.limit.used >= data.limit.max;
    if (full) for (const r of [...data.available, ...data.unavailable]) r.full = true;
    const byId = new Map([...data.available, ...data.unavailable].map(r => [r.id, r]));
    const best = data.available.slice(0, 3);
    const rest = data.available.slice(3);
    box.innerHTML = `
      <div class="results-head">
        <div><h2>${te('search.found', { n: data.available.length })}</h2><p class="muted">${esc(fmtDate(fd.date))} · ${esc(tr(fd.start, fd.end))}</p></div>
        ${data.unavailable.length ? `<label class="switch"><input type="checkbox" id="show-busy"><span>${te('search.showBusy', { n: data.unavailable.length })}</span></label>` : ''}
      </div>
      ${full ? `<div class="alert warn">${icon('info')}<span>${te('search.limitReached', { max: data.limit.max })}</span></div>` : ''}
      ${startedWindowFrom(fd.date, fd.start, fd.end) ? `<p class="hint">${icon('clock')}<span>${te('search.startedNote', { from: startedWindowFrom(fd.date, fd.start, fd.end) })}</span></p>` : ''}
      ${data.tooSmall ? `<p class="hint">${icon('info')}<span>${te('search.tooSmall', { n: data.tooSmall })}</span></p>` : ''}
      ${data.available.length ? '' : `<div class="empty">${icon('search')}<p>${te('search.none')}</p>${data.alternatives.length
        ? `<span class="muted">${te('search.tryTimes')}</span><div class="alt-list">${data.alternatives.map((a, i) => `<button type="button" class="btn sm" data-near="${i}">${esc(tr(a.start, a.end))} · ${te('search.altRooms', { n: a.count })}</button>`).join('')}</div>`
        : ''}</div>`}
      ${best.length ? `<h3 class="section-title"><span class="live-dot"></span>${te('search.best')}</h3><div class="room-cards">${best.map(r => roomCard(r, ctx, true)).join('')}</div>` : ''}
      ${rest.length ? `<h3 class="section-title">${te('search.others')}</h3><div class="room-cards">${rest.map(r => roomCard(r, ctx)).join('')}</div>` : ''}
      <div id="busy-list" hidden><h3 class="section-title">${te('search.unavailable')}</h3><div class="room-cards">${data.unavailable.map(r => roomCard(r, ctx)).join('')}</div></div>`;

    $('#show-busy', box)?.addEventListener('change', e => {
      $('#busy-list', box).hidden = !e.target.checked;
    });
    $$('[data-reserve]', box).forEach(b => b.addEventListener('click', () => openReserve(byId.get(Number(b.dataset.reserve)), ctx, runSearch)));
    $$('[data-near]', box).forEach(b => b.addEventListener('click', () => {
      const a = data.alternatives[Number(b.dataset.near)];
      form.start.value = a.start;
      form.end.value = a.end;
      form.requestSubmit();
    }));
  }

  async function runRoomSearch() {
    const fd = Object.fromEntries(new FormData(form));
    if (!String(fd.room || '').trim()) {
      box.innerHTML = roomIntro();
      return;
    }
    box.innerHTML = loading();
    let data;
    try {
      data = await api(`/search/room?${new URLSearchParams({ room: fd.room.trim(), duration: fd.duration })}`);
    } catch (err) {
      box.innerHTML = errorBox(err);
      return;
    }
    const r = data.room;
    form.room.value = r.room_no;
    const full = !data.mine && !!data.limit && data.limit.used >= data.limit.max;
    box.innerHTML = `
      <div class="results-head">
        <div><h2>${te('search.roomFound', { n: data.times.length, room: r.room_no })}</h2>
          <p class="muted">${esc(roomName(r))} · ${te('room.seats', { n: r.capacity })} · ${esc(typeName(r.type))} · ${te('search.forDuration', { d: durationText(data.duration) })}</p></div>
        <a class="btn ghost sm" href="#/rooms/${r.id}">${icon('calendar')}${te('search.roomSchedule')}</a>
      </div>
      ${data.maintenance ? `<div class="alert warn">${icon('tool')}<span>${te(data.maintenance.until ? 'search.roomFaultyUntil' : 'search.roomFaulty', { date: data.maintenance.until ? fmtDay(data.maintenance.until) : '' })}</span></div>` : ''}
      ${data.mine ? `<div class="alert warn">${icon('info')}<span>${te(data.mine.status === 'pending' ? 'search.roomMinePending' : 'search.roomMineApproved', { room: r.room_no, date: fmtDay(data.mine.date), time: tr(data.mine.start, data.mine.end) })}</span></div>` : ''}
      ${full ? `<div class="alert warn">${icon('info')}<span>${te('search.limitReached', { max: data.limit.max })}</span></div>` : ''}
      ${data.noticeHours ? `<p class="hint">${icon('clock')}<span>${te('search.noticeHint', { hours: data.noticeHours })}</span></p>` : ''}
      ${data.times.length ? `<div class="slot-cards">${data.times.map((s, i) => `
        <article class="slot-card${i === 0 ? ' first' : ''}">
          <div class="slot-top"><span class="slot-rank">${i + 1}</span>${i === 0 ? `<span class="reason">${te('search.soonest')}</span>` : ''}</div>
          <b class="slot-time">${esc(tr(s.start, s.end))}</b>
          <span class="slot-day">${esc(dayLabel(s.date))}</span>
          <small class="muted">${te('search.freeUntil', { time: s.freeUntil })}</small>
          <button type="button" class="btn primary sm" data-slot="${i}" ${data.mine || full ? 'disabled' : ''}>${icon('calendar')}${te('reserve.button')}</button>
        </article>`).join('')}</div>`
        : `<div class="card empty">${icon('calendar')}<p>${te('search.roomNone')}</p></div>`}`;
    $$('[data-slot]', box).forEach(b => b.addEventListener('click', () => {
      const s = data.times[Number(b.dataset.slot)];
      openReserve(r, { date: s.date, start: s.start, end: s.end, attendees: '' }, runRoomSearch);
    }));
  }

  run();
}

// ---- Live room status --------------------------------------------------------------------
function tile(r, date) {
  const o = r.occupant;
  let line = t('status.available');
  if (r.status === 'faulty') line = t('status.faulty');
  else if (o?.type === 'lecture') line = `${o.course_code} · ${t('common.until', { time: o.end })}`;
  else if (o) line = `${t(r.status === 'pending' ? 'status.pending' : 'occ.reserved')} · ${t('common.until', { time: o.end })}`;
  return `<a class="tile s-${r.status}" href="#/rooms/${r.id}?date=${date}" title="${esc(occupantText(r) || roomName(r))}">
    <div class="tile-top"><b>${esc(r.room_no)}</b><i class="dot"></i></div>
    <div class="tile-name">${esc(roomName(r))}</div>
    <div class="tile-meta">${icon('users')}${r.capacity} · ${esc(typeName(r.type))}</div>
    <div class="tile-status">${esc(line)}</div>
  </a>`;
}

async function viewRooms(el, _params, query) {
  const live = !query.date && !query.time;
  const date = query.date || todayStr();
  const time = query.time || nowHM();
  el.innerHTML = `
    <div class="page-head"><div><h1>${te('rooms.title')}</h1><p class="muted">${te('rooms.subtitle')}</p></div></div>
    <div class="toolbar card">
      <label class="field inline"><span>${te('field.date')}</span><input type="date" id="r-date" value="${esc(date)}"></label>
      <label class="field inline"><span>${te('field.time')}</span><input type="time" id="r-time" value="${esc(time)}"></label>
      <button type="button" class="btn sm${live ? ' primary' : ''}" id="r-now">${live ? '<span class="live-dot"></span>' : icon('clock')}${te('rooms.now')}</button>
      <div class="seg" id="r-building">${['', ...state.meta.buildings].map(b => `<button type="button" data-b="${b}" class="${roomsFilter.building === b ? 'on' : ''}">${b ? esc(b) : te('common.all')}</button>`).join('')}</div>
      <select id="r-type">${option('', t('rooms.allTypes'), roomsFilter.type)}${state.meta.types.map(x => option(x, typeName(x), roomsFilter.type)).join('')}</select>
      <input type="search" id="r-q" placeholder="${te('rooms.searchPh')}" value="${esc(roomsFilter.q)}">
    </div>
    <div class="legend" id="legend"></div>
    <div id="room-groups"></div>`;

  let data = await api(`/rooms/status?date=${date}&time=${time}`);
  const draw = () => {
    const q = roomsFilter.q.trim().toLowerCase();
    const rooms = data.rooms.filter(r => (!roomsFilter.building || r.building === roomsFilter.building)
      && (!roomsFilter.type || r.type === roomsFilter.type)
      && (!q || r.room_no.toLowerCase().includes(q) || r.name_ar.includes(q) || r.name_en.toLowerCase().includes(q)));
    const count = s => rooms.filter(r => r.status === s).length;
    $('#legend', el).innerHTML = ['available', 'busy', 'pending', 'faulty']
      .map(s => `<span class="legend-item s-${s}"><i class="dot"></i>${te(`status.${s}`)} <b>${count(s)}</b></span>`).join('')
      + `<span class="legend-note">${live ? `<span class="live-dot"></span>${te('rooms.liveNote')}` : esc(`${fmtDay(data.date)} · ${data.time}`)}</span>`;
    const groups = [...new Set([...state.meta.buildings, ...rooms.map(r => r.building)])].filter(b => rooms.some(r => r.building === b));
    $('#room-groups', el).innerHTML = groups.length
      ? groups.map(b => {
        const list = rooms.filter(r => r.building === b);
        return `<section class="room-group"><h2>${te('building.title', { b })} <span class="muted">· ${te('rooms.count', { n: list.length })}</span></h2>
          <div class="tiles">${list.map(r => tile(r, data.date)).join('')}</div></section>`;
      }).join('')
      : emptyState('search', te('rooms.noMatch'));
  };
  draw();

  const go = () => {
    location.hash = `#/rooms?date=${$('#r-date', el).value || todayStr()}&time=${$('#r-time', el).value || nowHM()}`;
  };
  $('#r-date', el).addEventListener('change', go);
  $('#r-time', el).addEventListener('change', go);
  $('#r-now', el).addEventListener('click', () => {
    if (live) reload();
    else location.hash = '#/rooms';
  });
  $$('#r-building button', el).forEach(b => b.addEventListener('click', () => {
    roomsFilter.building = b.dataset.b;
    $$('#r-building button', el).forEach(x => x.classList.toggle('on', x === b));
    draw();
  }));
  $('#r-type', el).addEventListener('change', e => {
    roomsFilter.type = e.target.value;
    draw();
  });
  $('#r-q', el).addEventListener('input', e => {
    roomsFilter.q = e.target.value;
    draw();
  });
  if (live) {
    state.timers.push(setInterval(async () => {
      data = await api('/rooms/status');
      draw();
    }, 60000));
  }
}

// ---- Room detail -------------------------------------------------------------------------
function timeline(d) {
  const { start, end } = state.meta.viewHours;
  const s0 = toMin(start);
  const span = toMin(end) - s0;
  const place = (a, b) => {
    const from = Math.max(toMin(a), s0);
    const to = Math.min(toMin(b), s0 + span);
    return to > from ? `inset-inline-start:${((from - s0) / span) * 100}%;width:${((to - from) / span) * 100}%` : null;
  };
  let blocks = [];
  if (d.faulty) {
    blocks.push(`<div class="tl-block faulty" style="inset-inline-start:0;width:100%"><span>${te('status.faulty')}</span></div>`);
  } else {
    for (const f of d.free) {
      const style = place(f.start, f.end);
      if (style) blocks.push(`<button type="button" class="tl-block free" style="${style}" data-slot="${f.start}|${f.end}" title="${te('room.freeSlot', { time: tr(f.start, f.end) })}"></button>`);
    }
    for (const l of d.lectures) {
      const style = place(l.start_time, l.end_time);
      if (style) blocks.push(`<div class="tl-block lecture" style="${style}" title="${esc(`${l.course_code} · ${l.instructor || ''}`)}"><span>${esc(l.course_code)}</span></div>`);
    }
    for (const r of d.reservations) {
      const style = place(r.start_time, r.end_time);
      if (style) blocks.push(`<div class="tl-block res ${r.status}" style="${style}" title="${esc(r.purpose)}"><span>${esc(r.purpose)}</span></div>`);
    }
  }
  const hours = [];
  for (let m = s0; m <= s0 + span; m += 120) hours.push(m);
  const nowM = toMin(nowHM());
  const marker = d.date === todayStr() && nowM >= s0 && nowM <= s0 + span
    ? `<i class="tl-now" style="inset-inline-start:${((nowM - s0) / span) * 100}%"></i>` : '';
  return `<div class="timeline" dir="ltr">
      <div class="tl-track">${blocks.join('')}${marker}</div>
      <div class="tl-hours">${hours.map(m => `<span style="left:${((m - s0) / span) * 100}%">${fromMin(m)}</span>`).join('')}</div>
    </div>
    <div class="tl-legend">
      <span><i class="sw lecture"></i>${te('tl.lecture')}</span><span><i class="sw res"></i>${te('tl.reservation')}</span>
      <span><i class="sw pending"></i>${te('tl.pending')}</span><span><i class="sw free"></i>${te('tl.free')}</span>
    </div>`;
}

function agenda(d) {
  const now = nowHM();
  const bookable = f => d.date > todayStr() || (d.date === todayStr() && f.end > now);
  const items = [
    ...d.lectures.map(l => ({
      start: l.start_time,
      html: `<div class="agenda-row"><div class="agenda-time" dir="ltr"><b>${esc(l.start_time)}</b><small>${esc(l.end_time)}</small></div>
        <div class="agenda-body"><b>${esc(l.course_code)} · ${te('common.section')} ${esc(l.section)}</b><span>${esc(l.course_name || '')}</span><small>${esc(l.instructor || '')}</small></div>
        <span class="chip s-busy">${te('tl.lecture')}</span></div>`,
    })),
    ...d.reservations.map(r => ({
      start: r.start_time,
      html: `<div class="agenda-row"><div class="agenda-time" dir="ltr"><b>${esc(r.start_time)}</b><small>${esc(r.end_time)}</small></div>
        <div class="agenda-body"><b>${esc(r.purpose)}</b><small>${te('room.reservedBy', { user: r.user_name, role: t(`role.${r.user_role}`) })}</small></div>
        ${resChip(r.status)}</div>`,
    })),
    ...d.free.map(f => ({
      start: f.start,
      html: `<div class="agenda-row free"><div class="agenda-time" dir="ltr"><b>${esc(f.start)}</b><small>${esc(f.end)}</small></div>
        <div class="agenda-body"><b>${te('tl.free')}</b></div>
        ${bookable(f) ? `<button type="button" class="btn sm" data-slot="${f.start}|${f.end}">${te('reserve.button')}</button>` : ''}</div>`,
    })),
  ].sort((a, b) => a.start.localeCompare(b.start));
  return items.length ? `<div class="agenda">${items.map(i => i.html).join('')}</div>` : '';
}

function slotWindow(date, start, end) {
  let s = toMin(start);
  if (date === todayStr()) s = Math.max(s, Math.ceil(toMin(nowHM()) / 15) * 15);
  const e = Math.min(s + 60, toMin(end));
  return { date, start: fromMin(s), end: fromMin(Math.max(e, s + 15)) };
}

async function viewRoom(el, params, query) {
  const date = query.date || todayStr();
  const d = await api(`/rooms/${params.id}?date=${date}`);
  const r = d.room;
  el.innerHTML = `
    <a class="back" href="#/rooms">${icon('chev-left', 'rtl-flip')}${te('rooms.back')}</a>
    <section class="card room-head">
      <div class="rh-main">
        <div class="rh-no">${esc(r.room_no)}</div>
        <div>
          <h1>${esc(roomName(r))}</h1>
          <div class="rh-meta">
            <span class="chip">${te('building.short', { b: r.building })}</span><span class="chip">${esc(typeName(r.type))}</span>
            <span class="chip">${icon('users')}${te('room.seats', { n: r.capacity })}</span>
            <span class="muted">${esc(lang() === 'ar' ? r.name_en : r.name_ar)}</span>
          </div>
        </div>
      </div>
      <div class="rh-side"><span class="muted">${te('room.nowLabel')}</span>${statusChip(d.now.status)}
        ${d.faulty ? '' : `<button type="button" class="btn primary" id="book-btn">${icon('calendar')}${te('reserve.button')}</button>`}</div>
    </section>
    ${d.faulty ? `<div class="alert warn">${icon('tool')}<span>${te('room.maintenanceBanner', { note: r.maintenance_note || '—', until: untilText(r.maintenance_until) })}</span></div>` : ''}
    <section class="card">
      <div class="card-h">
        <h2>${te('room.dayTitle')} <span class="muted">· ${esc(fmtDate(date))}</span></h2>
        <div class="date-nav">
          <button type="button" class="icon-btn" data-day="-1" aria-label="${te('common.prev')}">${icon('chev-left', 'rtl-flip')}</button>
          <input type="date" id="day-input" value="${esc(date)}">
          <button type="button" class="icon-btn" data-day="1" aria-label="${te('common.next')}">${icon('chev-right', 'rtl-flip')}</button>
        </div>
      </div>
      ${timeline(d)}
      ${agenda(d)}
    </section>
    <section class="card">
      <div class="card-h"><h2>${te('room.weekTitle')}</h2><span class="muted">${te('room.weekCount', { n: d.weekly.length })}</span></div>
      <div class="week compact">${[0, 1, 2, 3, 4].map(day => {
        const list = d.weekly.filter(l => l.day_of_week === day);
        return `<section class="week-col"><h3>${te(`day.${day}`)}</h3>${list.length
          ? list.map(l => `<div class="lec"><span class="lec-time">${esc(tr(l.start_time, l.end_time))}</span><b>${esc(l.course_code)} · ${esc(l.section)}</b><small>${esc(l.instructor || '')}</small></div>`).join('')
          : `<div class="empty sm">${te('schedule.free')}</div>`}</section>`;
      }).join('')}</div>
    </section>`;

  const goDate = value => {
    location.hash = `#/rooms/${r.id}?date=${value}`;
  };
  $('#day-input', el).addEventListener('change', e => e.target.value && goDate(e.target.value));
  $$('[data-day]', el).forEach(b => b.addEventListener('click', () => goDate(addDays(date, Number(b.dataset.day)))));
  const refresh = () => reload();
  $$('[data-slot]', el).forEach(b => b.addEventListener('click', () => {
    const [s, e] = b.dataset.slot.split('|');
    if (date < todayStr() || (date === todayStr() && e <= nowHM())) return;
    openReserve(r, slotWindow(date, s, e), refresh);
  }));
  $('#book-btn', el)?.addEventListener('click', () => {
    const now = nowHM();
    const slot = d.free.find(f => (date > todayStr() || f.end > now) && toMin(f.end) - Math.max(toMin(f.start), date === todayStr() ? toMin(now) : 0) >= 30);
    openReserve(r, slot && date >= todayStr() ? slotWindow(date, slot.start, slot.end) : defaultWindow(), refresh);
  });
}

// ---- My reservations ---------------------------------------------------------------------
async function viewMyReservations(el, _params, query) {
  const tab = ['upcoming', 'past', 'all'].includes(query.tab) ? query.tab : 'upcoming';
  const { reservations } = await api('/my/reservations');
  const active = r => ['pending', 'approved'].includes(r.status);
  let list = reservations.filter(r => (tab === 'all' ? true : tab === 'upcoming' ? isUpcoming(r) && active(r) : !(isUpcoming(r) && active(r))));
  if (tab === 'upcoming') list = list.reverse();
  el.innerHTML = `
    <div class="page-head">
      <div><h1>${te('my.title')}</h1><p class="muted">${te('my.subtitle')}</p></div>
      <a class="btn primary" href="#/search">${icon('plus')}${te('dash.bookRoom')}</a>
    </div>
    <div class="tabs">${['upcoming', 'past', 'all'].map(x => `<a href="#/my?tab=${x}" class="${tab === x ? 'on' : ''}">${te(`my.tab.${x}`)}</a>`).join('')}</div>
    <section class="card flush">
      ${list.length ? `<div class="table-wrap"><table class="table">
        <thead><tr><th>${te('col.date')}</th><th>${te('col.time')}</th><th>${te('col.room')}</th><th>${te('col.purpose')}</th><th>${te('col.status')}</th><th>${te('col.note')}</th><th></th></tr></thead>
        <tbody>${list.map(r => `<tr>
          <td>${esc(fmtDay(r.date))}</td><td>${esc(tr(r.start_time, r.end_time))}</td>
          <td><a class="room-pill" href="#/rooms/${r.classroom_id}?date=${r.date}">${esc(r.room_no)}</a></td>
          <td>${esc(r.purpose)}${r.attendees ? `<small class="muted block">${te('room.people', { n: r.attendees })}</small>` : ''}</td>
          <td>${resChip(r.status)}</td><td class="muted">${esc(noteText(r.admin_note))}</td>
          <td class="actions">${isUpcoming(r) && active(r) ? `<button type="button" class="btn ghost sm danger-text" data-cancel="${r.id}">${te('common.cancelBooking')}</button>` : ''}</td>
        </tr>`).join('')}</tbody></table></div>`
        : emptyState('calendar', te('my.empty'))}
    </section>`;
  $$('[data-cancel]', el).forEach(b => b.addEventListener('click', async () => {
    if (!(await confirmDialog(t('my.confirmCancel'), { okLabel: t('common.cancelBooking'), danger: true }))) return;
    try {
      await api(`/reservations/${b.dataset.cancel}/cancel`, { method: 'POST' });
      toast(t('my.cancelled'));
      reload();
    } catch (err) {
      toast(errText(err), 'error');
    }
  }));
}

// ---- Administration ----------------------------------------------------------------------
async function decideRequest(id, decision) {
  let note = null;
  if (decision === 'reject') {
    note = await promptDialog(t('requests.rejectTitle'), t('requests.rejectLabel'));
    if (note === null) return;
  }
  try {
    await api(`/admin/reservations/${id}/decision`, { method: 'POST', body: { decision, note } });
    toast(t(decision === 'approve' ? 'requests.approvedToast' : 'requests.rejectedToast'));
    reload();
  } catch (err) {
    toast(err.data?.error === 'conflict' ? t('err.conflict_approve', { what: err.data.conflicts.map(conflictText).join('; ') }) : errText(err), 'error');
  }
}

function conflictCell(r) {
  if (r.status !== 'pending') return '';
  return r.conflicts?.length
    ? `<span class="chip s-busy" title="${esc(r.conflicts.map(conflictText).join('\n'))}">${icon('alert')}${te('requests.conflict')}</span>`
    : `<span class="chip s-available">${icon('check')}${te('requests.noConflict')}</span>`;
}

function bar(label, pct, sub) {
  return `<div class="bar-row"><div class="bar-label"><span>${esc(label)}</span><b>${pct}%</b></div>
    <div class="bar"><i style="width:${Math.min(pct, 100)}%"></i></div><small class="muted">${esc(sub)}</small></div>`;
}

async function viewAdminDashboard(el) {
  const [s, pend] = await Promise.all([api('/admin/stats'), api('/admin/reservations?status=pending')]);
  setPending(pend.reservations.length);
  const pending = pend.reservations.slice(0, 5);
  el.innerHTML = `
    <div class="page-head">
      <div><h1>${te('admin.title')}</h1><p class="muted">${esc(fmtDate(todayStr()))}</p></div>
      <a class="btn primary" href="#/admin/timetable">${icon('upload')}${te('nav.timetable')}</a>
    </div>
    <div class="kpis six">
      ${kpi('door', s.totals.rooms, t('admin.kpiRooms'), '', '#/admin/rooms')}
      ${kpi('check', s.now.available, t('kpi.available'), 'ok', '#/rooms')}
      ${kpi('clock', s.now.busy, t('kpi.busy'), 'busy', '#/rooms')}
      ${kpi('inbox', pend.reservations.length, t('admin.kpiPending'), 'pending', '#/admin/requests')}
      ${kpi('tool', s.maintenance.length, t('kpi.faulty'), 'faulty', '#/admin/rooms')}
      ${kpi('calendar', s.totals.lectures, t('admin.kpiLectures'), '', '#/admin/timetable')}
    </div>
    <div class="grid-2">
      <section class="card">
        <div class="card-h"><h2>${te('admin.pendingTitle')}</h2><a class="link" href="#/admin/requests">${te('common.viewAll')}</a></div>
        ${pending.length ? `<div class="agenda">${pending.map(r => `<div class="agenda-row">
            <div class="agenda-time"><b>${esc(fmtDay(r.date))}</b><small>${esc(tr(r.start_time, r.end_time))}</small></div>
            <div class="agenda-body"><b>${esc(r.room_no)} · ${esc(r.purpose)}</b><small>${esc(r.user_name)} · ${te(`role.${r.user_role}`)}</small>${conflictCell(r)}</div>
            <div class="row-actions">
              <button type="button" class="btn sm primary" data-approve="${r.id}" ${r.conflicts?.length ? 'disabled' : ''}>${icon('check')}${te('requests.approve')}</button>
              <button type="button" class="btn sm ghost" data-reject="${r.id}">${te('requests.reject')}</button>
            </div></div>`).join('')}</div>`
          : emptyState('inbox', te('admin.noPending'))}
      </section>
      <section class="card">
        <div class="card-h"><h2>${te('admin.utilTitle')}</h2><span class="muted">${te('admin.utilSub')}</span></div>
        <div class="bars">${s.byBuilding.map(g => bar(t('building.title', { b: g.key }), g.pct, t('admin.utilRow', { rooms: g.rooms, hours: g.hours }))).join('')}</div>
        <div class="bars">${s.byType.map(g => bar(typeName(g.key), g.pct, t('admin.utilRow', { rooms: g.rooms, hours: g.hours }))).join('')}</div>
        <p class="insight">${icon('info')}<span>${te('admin.idleInsight', { n: s.totals.idleRooms })}</span></p>
      </section>
    </div>
    <div class="grid-2">
      <section class="card">
        <div class="card-h"><h2>${te('admin.topTitle')}</h2></div>
        <div class="agenda">${s.topRooms.map((r, i) => `<a class="agenda-row" href="#/rooms/${r.id}"><span class="rank">${i + 1}</span>
          <div class="agenda-body"><b>${esc(r.room_no)}</b><span>${esc(lang() === 'ar' ? r.name_ar : r.name_en)}</span></div>
          <span class="chip">${te('admin.hoursWeek', { n: r.hours })}</span></a>`).join('')}</div>
      </section>
      <section class="card">
        <div class="card-h"><h2>${te('admin.maintTitle')}</h2><a class="link" href="#/admin/rooms">${te('nav.manageRooms')}</a></div>
        ${s.maintenance.length ? `<div class="agenda">${s.maintenance.map(r => `<a class="agenda-row" href="#/rooms/${r.id}">${icon('tool')}
          <div class="agenda-body"><b>${esc(r.room_no)} · ${esc(roomName(r))}</b><small>${esc(r.maintenance_note || '—')}</small></div>
          <span class="chip s-faulty">${esc(untilText(r.maintenance_until))}</span></a>`).join('')}</div>`
          : emptyState('check', te('admin.noMaint'))}
      </section>
    </div>`;
  $$('[data-approve]', el).forEach(b => b.addEventListener('click', () => decideRequest(b.dataset.approve, 'approve')));
  $$('[data-reject]', el).forEach(b => b.addEventListener('click', () => decideRequest(b.dataset.reject, 'reject')));
}

async function viewAdminRequests(el, _params, query) {
  const tabs = ['pending', 'approved', 'rejected', 'cancelled', 'all', 'trash'];
  const tab = tabs.includes(query.tab) ? query.tab : 'pending';
  const inTrash = tab === 'trash';
  let reservations;
  let trashCount;
  let hours;
  if (inTrash) {
    const bin = await api('/admin/reservations/trash');
    reservations = bin.items;
    trashCount = bin.items.length;
    hours = bin.hours;
  } else {
    const data = await api(`/admin/reservations${tab === 'all' ? '' : `?status=${tab}`}`);
    reservations = data.reservations;
    trashCount = data.trashCount;
    hours = data.trashHours;
    if (tab === 'pending') setPending(reservations.length);
  }
  const deletable = inTrash ? [] : reservations.filter(r => r.deletable);
  const tabLabel = x => (x === 'all' ? te('my.tab.all') : x === 'trash' ? te('requests.tab.trash') : te(`rstatus.${x}`));
  const tabCount = x => (x === 'pending' && state.pending ? ` <span class="count">${state.pending}</span>`
    : x === 'trash' && trashCount ? ` <span class="count">${trashCount}</span>` : '');
  const clock = s => s.slice(11, 16); // 'YYYY-MM-DD HH:MM:SS' → 'HH:MM'
  const minutesLeft = s => Math.max(0, Math.round((new Date(s.replace(' ', 'T')) - Date.now()) / 60000));

  const requestRow = r => `<tr>
    <td><b>${esc(r.user_name)}</b><small class="muted block">${te(`role.${r.user_role}`)} · <span dir="ltr">${esc(r.username)}</span></small></td>
    <td><a class="room-pill" href="#/rooms/${r.classroom_id}?date=${r.date}">${esc(r.room_no)}</a><small class="muted block">${te('room.seats', { n: r.capacity })}</small></td>
    <td>${esc(fmtDay(r.date))}<small class="muted block">${esc(tr(r.start_time, r.end_time))}</small></td>
    <td>${esc(r.purpose)}${r.attendees ? `<small class="muted block">${te('room.people', { n: r.attendees })}</small>` : ''}${r.admin_note ? `<small class="muted block">“${esc(noteText(r.admin_note))}”</small>` : ''}</td>
    <td>${resChip(r.status)} ${conflictCell(r)}</td>
    <td class="actions">${r.status === 'pending' && !r.deletable ? `
      <button type="button" class="btn sm primary" data-approve="${r.id}" ${r.conflicts?.length ? 'disabled' : ''}>${icon('check')}${te('requests.approve')}</button>
      <button type="button" class="btn sm ghost" data-reject="${r.id}">${te('requests.reject')}</button>`
      : r.status === 'approved' && isUpcoming(r) ? `<button type="button" class="btn sm ghost danger-text" data-cancel="${r.id}">${te('common.cancelBooking')}</button>` : ''}
      ${r.deletable ? `<button type="button" class="icon-btn danger-text" data-delete="${r.id}" title="${te('requests.delete')}" aria-label="${te('requests.delete')}">${icon('trash')}</button>` : ''}</td>
  </tr>`;

  const trashRow = r => `<tr>
    <td><b>${esc(r.user_name)}</b><small class="muted block">${te(`role.${r.user_role}`)} · <span dir="ltr">${esc(r.username)}</span></small></td>
    <td><span class="room-pill">${esc(r.room_no)}</span></td>
    <td>${esc(fmtDay(r.date))}<small class="muted block">${esc(tr(r.start_time, r.end_time))}</small></td>
    <td>${esc(r.purpose)}</td>
    <td>${resChip(r.status)}</td>
    <td>${esc(fmtDay(r.deleted_at.slice(0, 10)))} · <span dir="ltr">${esc(clock(r.deleted_at))}</span>
      <small class="danger-text block">${te('requests.goneAt', { time: clock(r.expires_at) })} · ${te('requests.minutesLeft', { n: minutesLeft(r.expires_at) })}</small></td>
    <td class="actions">${r.gone
      ? `<small class="muted">${te(r.gone === 'user' ? 'requests.goneUser' : 'requests.goneRoom')}</small>`
      : `<button type="button" class="btn sm" data-restore-id="${r.id}">${icon('upload')}${te('requests.restore')}</button>`}</td>
  </tr>`;
  const restoredText = res => (res.skipped ? t('requests.restoredSkipped', res) : t('requests.restored', { n: res.restored }));

  const restoreButtons = `<button type="button" class="btn sm" data-restore="last">${te('requests.restoreLast')}</button>
    <button type="button" class="btn sm" data-restore="all">${te('requests.restoreAll')}</button>`;

  el.innerHTML = `
    <div class="page-head"><div><h1>${te('requests.title')}</h1><p class="muted">${te('requests.subtitle')}</p></div></div>
    <div class="tabs">${tabs.map(x => `<a href="#/admin/requests?tab=${x}" class="${tab === x ? 'on' : ''}">${x === 'trash' ? icon('trash') : ''}${tabLabel(x)}${tabCount(x)}</a>`).join('')}</div>
    ${!inTrash && trashCount ? `<div class="trash-bar">${icon('trash')}<span>${te('requests.trashBar', { n: trashCount, hours })}</span>
      <span class="trash-actions">${restoreButtons}<a class="btn sm ghost" href="#/admin/requests?tab=trash">${te('requests.viewTrash')}</a></span></div>` : ''}
    ${inTrash && reservations.length ? `<div class="trash-bar">${icon('clock')}<span>${te('requests.trashBar', { n: trashCount, hours })}</span><span class="trash-actions">${restoreButtons}</span></div>` : ''}
    ${deletable.length ? `<div class="req-tools">
      <button type="button" class="btn sm ghost danger-text" id="req-clean">${icon('trash')}${te(tab === 'all' ? 'requests.cleanAll' : 'requests.cleanTab', { n: deletable.length })}</button>
      <span class="muted small">${te('requests.cleanHint', { hours })}</span></div>` : ''}
    <section class="card flush">
      ${reservations.length ? `<div class="table-wrap"><table class="table">
        <thead><tr><th>${te('col.requester')}</th><th>${te('col.room')}</th><th>${te('col.when')}</th><th>${te('col.purpose')}</th><th>${te('col.status')}</th>${inTrash ? `<th>${te('col.deleted')}</th>` : ''}<th></th></tr></thead>
        <tbody>${reservations.map(inTrash ? trashRow : requestRow).join('')}</tbody></table></div>`
        : emptyState(inTrash ? 'trash' : 'inbox', te(inTrash ? 'requests.trashEmpty' : 'requests.empty', { hours }))}
    </section>`;

  const run = async (fn, message) => {
    try {
      const res = await fn();
      toast(message(res));
      reload();
    } catch (err) {
      toast(errText(err), 'error');
    }
  };
  $$('[data-approve]', el).forEach(b => b.addEventListener('click', () => decideRequest(b.dataset.approve, 'approve')));
  $$('[data-reject]', el).forEach(b => b.addEventListener('click', () => decideRequest(b.dataset.reject, 'reject')));
  $$('[data-cancel]', el).forEach(b => b.addEventListener('click', async () => {
    const r = reservations.find(x => String(x.id) === b.dataset.cancel);
    if (r && await cancelBookingAsAdmin(r)) reload();
  }));
  // One request: no question asked, since it can be restored for two hours.
  $$('[data-delete]', el).forEach(b => b.addEventListener('click', () => run(
    () => api(`/admin/reservations/${b.dataset.delete}`, { method: 'DELETE' }),
    res => t('requests.deleted', { hours: res.hours }),
  )));
  $('#req-clean', el)?.addEventListener('click', async () => {
    if (!(await confirmDialog(t('requests.cleanConfirm', { n: deletable.length, hours }), { okLabel: t('requests.cleanOk'), danger: true }))) return;
    run(() => api('/admin/reservations/cleanup', { method: 'POST', body: { status: tab } }), res => t('requests.cleaned', { n: res.deleted, hours: res.hours }));
  });
  $$('[data-restore]', el).forEach(b => b.addEventListener('click', () => run(
    () => api('/admin/reservations/restore', { method: 'POST', body: { [b.dataset.restore]: true } }),
    restoredText,
  )));
  $$('[data-restore-id]', el).forEach(b => b.addEventListener('click', () => run(
    () => api('/admin/reservations/restore', { method: 'POST', body: { id: Number(b.dataset.restoreId) } }),
    restoredText,
  )));
}

function roomModal(room) {
  openModal({
    title: room ? t('roomsAdmin.editTitle', { room: room.room_no }) : t('roomsAdmin.addTitle'),
    body: `<form class="form" id="room-form">
      <div class="field-row">
        <label class="field"><span>${te('field.roomNo')}</span><input name="room_no" value="${esc(room?.room_no || '')}" required pattern="[A-Za-z][0-9]{2,4}" placeholder="F200" dir="ltr"></label>
        <label class="field"><span>${te('field.capacity')}</span><input name="capacity" type="number" min="1" max="1000" value="${room?.capacity || 30}" required></label>
      </div>
      <label class="field"><span>${te('field.nameAr')}</span><input name="name_ar" dir="rtl" value="${esc(room?.name_ar || '')}"></label>
      <label class="field"><span>${te('field.nameEn')}</span><input name="name_en" dir="ltr" value="${esc(room?.name_en || '')}"></label>
      <label class="field"><span>${te('field.type')}</span><select name="type">${state.meta.types.map(x => option(x, typeName(x), room?.type || 'classroom')).join('')}</select></label>
      <div class="maint-box">
        <label class="check"><input type="checkbox" name="maintenance" ${room?.maintenance ? 'checked' : ''}><span>${icon('tool')}${te('field.maintenance')}</span></label>
        <div class="maint-fields" ${room?.maintenance ? '' : 'hidden'}>
          <label class="field"><span>${te('field.maintNote')}</span><input name="maintenance_note" value="${esc(room?.maintenance_note || '')}" maxlength="200"></label>
          <label class="field"><span>${te('field.maintUntil')}</span><input type="date" name="maintenance_until" value="${esc(room?.maintenance_until || '')}"></label>
        </div>
      </div>
      <div class="form-msg"></div>
      <div class="form-actions"><button type="button" class="btn ghost" data-close>${te('common.cancel')}</button><button class="btn primary" type="submit">${te('common.save')}</button></div>
    </form>`,
    onMount(modal, close) {
      const form = $('#room-form', modal);
      form.maintenance.addEventListener('change', () => {
        $('.maint-fields', form).hidden = !form.maintenance.checked;
      });
      form.addEventListener('submit', async e => {
        e.preventDefault();
        const body = { ...Object.fromEntries(new FormData(form)), maintenance: form.maintenance.checked };
        try {
          const res = await api(room ? `/admin/rooms/${room.id}` : '/admin/rooms', { method: room ? 'PUT' : 'POST', body });
          close();
          toast(res.affected ? t('roomsAdmin.savedAffected', { n: res.affected }) : t('common.saved'));
          reload();
        } catch (err) {
          $('.form-msg', form).innerHTML = errorBox(err);
        }
      });
    },
  });
}

async function viewAdminRooms(el) {
  const { rooms } = await api('/rooms/status');
  const f = { q: '', building: '', type: '' };
  el.innerHTML = `
    <div class="page-head">
      <div><h1>${te('roomsAdmin.title')}</h1><p class="muted">${te('roomsAdmin.subtitle', { n: rooms.length })}</p></div>
      <button type="button" class="btn primary" id="add-room">${icon('plus')}${te('roomsAdmin.add')}</button>
    </div>
    <div class="toolbar card">
      <input type="search" id="f-q" placeholder="${te('rooms.searchPh')}">
      <select id="f-building">${option('', t('common.allBuildings'), '')}${state.meta.buildings.map(b => option(b, t('building.short', { b }), '')).join('')}</select>
      <select id="f-type">${option('', t('rooms.allTypes'), '')}${state.meta.types.map(x => option(x, typeName(x), '')).join('')}</select>
    </div>
    <section class="card flush"><div class="table-wrap" id="rooms-table"></div></section>`;
  const draw = () => {
    const q = f.q.trim().toLowerCase();
    const list = rooms.filter(r => (!f.building || r.building === f.building) && (!f.type || r.type === f.type)
      && (!q || r.room_no.toLowerCase().includes(q) || r.name_ar.includes(q) || r.name_en.toLowerCase().includes(q)));
    $('#rooms-table', el).innerHTML = list.length ? `<table class="table">
      <thead><tr><th>${te('col.room')}</th><th>${te('col.name')}</th><th>${te('col.type')}</th><th>${te('col.capacity')}</th><th>${te('col.condition')}</th><th></th></tr></thead>
      <tbody>${list.map(r => `<tr>
        <td><a class="room-pill" href="#/rooms/${r.id}">${esc(r.room_no)}</a></td>
        <td>${esc(roomName(r))}<small class="muted block">${esc(lang() === 'ar' ? r.name_en : r.name_ar)}</small></td>
        <td>${esc(typeName(r.type))}</td><td>${r.capacity}</td>
        <td>${r.maintenance ? `<span class="chip s-faulty">${icon('tool')}${te('roomsAdmin.inMaint')}</span><small class="muted block">${esc(r.maintenance_note || '')}${r.maintenance_until ? ` · ${te('common.untilDate', { date: fmtDay(r.maintenance_until) })}` : ''}</small>` : `<span class="chip s-available">${te('roomsAdmin.active')}</span>`}</td>
        <td class="actions"><button type="button" class="icon-btn" data-edit="${r.id}" title="${te('common.edit')}">${icon('edit')}</button><button type="button" class="icon-btn danger-text" data-del="${r.id}" title="${te('common.delete')}">${icon('trash')}</button></td>
      </tr>`).join('')}</tbody></table>` : emptyState('search', te('rooms.noMatch'));
    $$('[data-edit]', el).forEach(b => b.addEventListener('click', () => roomModal(rooms.find(r => r.id === Number(b.dataset.edit)))));
    $$('[data-del]', el).forEach(b => b.addEventListener('click', async () => {
      const r = rooms.find(x => x.id === Number(b.dataset.del));
      if (!(await confirmDialog(t('roomsAdmin.confirmDelete', { room: r.room_no }), { okLabel: t('common.delete'), danger: true }))) return;
      try {
        await api(`/admin/rooms/${r.id}`, { method: 'DELETE' });
        toast(t('common.deleted'));
        reload();
      } catch (err) {
        toast(errText(err), 'error');
      }
    }));
  };
  draw();
  $('#add-room', el).addEventListener('click', () => roomModal(null));
  $('#f-q', el).addEventListener('input', e => { f.q = e.target.value; draw(); });
  $('#f-building', el).addEventListener('change', e => { f.building = e.target.value; draw(); });
  $('#f-type', el).addEventListener('change', e => { f.type = e.target.value; draw(); });
}

function userModal(user) {
  openModal({
    title: user ? t('users.editTitle', { name: user.name }) : t('users.addTitle'),
    body: `<form class="form" id="user-form">
      <label class="field"><span>${te('field.fullName')}</span><input name="name" value="${esc(user?.name || '')}" required maxlength="80"></label>
      <div class="field-row">
        <label class="field"><span>${te('field.username')}</span><input name="username" value="${esc(user?.username || '')}" required pattern="[A-Za-z0-9._@\\-]{3,100}" dir="ltr"></label>
        <label class="field"><span>${te('field.role')}</span><select name="role">${['student', 'instructor', 'admin'].map(r => option(r, t(`role.${r}`), user?.role || 'student')).join('')}</select></label>
      </div>
      <label class="field"><span>${te('field.email')}</span><input name="email" type="email" value="${esc(user?.email || '')}" dir="ltr"></label>
      <label class="field"><span>${te('field.password')}</span><input name="password" type="password" ${user ? `placeholder="${te('users.keepPassword')}"` : 'required'} minlength="6" autocomplete="new-password" dir="ltr"></label>
      <label class="field enroll" ${(user?.role || 'student') === 'student' ? '' : 'hidden'}><span>${te('field.enrollments')}</span><textarea name="enrollments" rows="2" dir="ltr" placeholder="COMP 582-A, COMP 555-A">${esc(user?.enrollments || '')}</textarea><small class="muted">${te('users.enrollHint')}</small></label>
      <div class="form-msg"></div>
      <div class="form-actions"><button type="button" class="btn ghost" data-close>${te('common.cancel')}</button><button class="btn primary" type="submit">${te('common.save')}</button></div>
    </form>`,
    onMount(modal, close) {
      const form = $('#user-form', modal);
      form.role.addEventListener('change', () => {
        $('.enroll', form).hidden = form.role.value !== 'student';
      });
      form.addEventListener('submit', async e => {
        e.preventDefault();
        const body = Object.fromEntries(new FormData(form));
        try {
          await api(user ? `/admin/users/${user.id}` : '/admin/users', { method: user ? 'PUT' : 'POST', body });
          close();
          toast(t('common.saved'));
          reload();
        } catch (err) {
          $('.form-msg', form).innerHTML = errorBox(err);
        }
      });
    },
  });
}

async function viewAdminUsers(el) {
  const { users } = await api('/admin/users');
  const f = { q: '', role: '' };
  el.innerHTML = `
    <div class="page-head">
      <div><h1>${te('users.title')}</h1><p class="muted">${te('users.subtitle', { n: users.length })}</p></div>
      <button type="button" class="btn primary" id="add-user">${icon('plus')}${te('users.add')}</button>
    </div>
    <div class="toolbar card">
      <input type="search" id="u-q" placeholder="${te('users.searchPh')}">
      <div class="seg" id="u-role">${['', 'student', 'instructor', 'admin'].map(r => `<button type="button" data-r="${r}" class="${r === '' ? 'on' : ''}">${te(r ? `role.${r}` : 'common.all')}</button>`).join('')}</div>
    </div>
    <section class="card flush"><div class="table-wrap" id="users-table"></div></section>`;
  const draw = () => {
    const q = f.q.trim().toLowerCase();
    const list = users.filter(u => (!f.role || u.role === f.role) && (!q || u.name.toLowerCase().includes(q) || u.username.toLowerCase().includes(q)));
    $('#users-table', el).innerHTML = list.length ? `<table class="table">
      <thead><tr><th>${te('col.name')}</th><th>${te('field.username')}</th><th>${te('field.role')}</th><th>${te('field.email')}</th><th>${te('col.courses')}</th><th></th></tr></thead>
      <tbody>${list.map(u => `<tr>
        <td><span class="avatar sm">${esc(initials(u.name))}</span> <b>${esc(u.name)}</b></td>
        <td><span dir="ltr">${esc(u.username)}</span></td><td><span class="chip role-${u.role}">${te(`role.${u.role}`)}</span></td>
        <td class="muted"><span dir="ltr">${esc(u.email || '')}</span></td><td class="muted small"><span dir="ltr">${esc(u.enrollments)}</span></td>
        <td class="actions"><button type="button" class="icon-btn" data-edit="${u.id}" title="${te('common.edit')}">${icon('edit')}</button>${u.id === state.user.id ? '' : `<button type="button" class="icon-btn danger-text" data-del="${u.id}" title="${te('common.delete')}">${icon('trash')}</button>`}</td>
      </tr>`).join('')}</tbody></table>` : emptyState('users', te('users.noMatch'));
    $$('[data-edit]', el).forEach(b => b.addEventListener('click', () => userModal(users.find(u => u.id === Number(b.dataset.edit)))));
    $$('[data-del]', el).forEach(b => b.addEventListener('click', async () => {
      const u = users.find(x => x.id === Number(b.dataset.del));
      if (!(await confirmDialog(t('users.confirmDelete', { name: u.name }), { okLabel: t('common.delete'), danger: true }))) return;
      try {
        await api(`/admin/users/${u.id}`, { method: 'DELETE' });
        toast(t('common.deleted'));
        reload();
      } catch (err) {
        toast(errText(err), 'error');
      }
    }));
  };
  draw();
  $('#add-user', el).addEventListener('click', () => userModal(null));
  $('#u-q', el).addEventListener('input', e => { f.q = e.target.value; draw(); });
  $$('#u-role button', el).forEach(b => b.addEventListener('click', () => {
    f.role = b.dataset.r;
    $$('#u-role button', el).forEach(x => x.classList.toggle('on', x === b));
    draw();
  }));
}

// Upload Timetable: analyse first (three acceptance conditions), show the report, then apply.
const MAX_UPLOAD = 8 * 1024 * 1024;
const actChip = a => (a ? `<span class="chip act-${a}">${te(`act.${a}`)}</span>` : '');

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// Analysis progress ring. The server answers in a fraction of a second, so the ring gives the analysis a steady
// 2–5 s run that grows with the size of the timetable, and only completes once the real result has arrived.
const RING_LEN = 2 * Math.PI * 54;
const RING_STAGES = [[0, 'tt.stage.read'], [15, 'tt.stage.courses'], [40, 'tt.stage.rooms'], [65, 'tt.stage.instructors'], [90, 'tt.stage.report']];
const clampMs = ms => Math.min(5000, Math.max(2000, Math.round(ms)));
const easeInOut = x => (1 - Math.cos(Math.PI * x)) / 2;

const progressRing = fileName => `
  <div class="tt-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="${te('tt.analyzing')}">
    <div class="ring-box">
      <svg class="ring" viewBox="0 0 128 128" aria-hidden="true">
        <defs><linearGradient id="ring-grad" gradientUnits="userSpaceOnUse" x1="10" y1="10" x2="118" y2="118">
          <stop offset="0" class="ring-a"/><stop offset="1" class="ring-b"/></linearGradient></defs>
        <circle class="ring-track" cx="64" cy="64" r="54"/>
        <circle class="ring-bar" cx="64" cy="64" r="54" stroke-dasharray="${RING_LEN}" stroke-dashoffset="${RING_LEN}"/>
      </svg>
      <div class="ring-value" dir="ltr"><b>0</b><span>%</span></div>
    </div>
    <div class="ring-text"><b>${te('tt.analyzing')}</b><span class="ring-stage">${te('tt.stage.read')}</span><small><bdi>${esc(fileName)}</bdi></small></div>
  </div>`;

// Runs the ring in `box` while `request` is pending; resolves with the request's result at 100 %.
function playProgress(box, request, estimateMs, durationFor) {
  const wrap = $('.tt-progress', box);
  const bar = $('.ring-bar', box);
  const num = $('.ring-value b', box);
  const stage = $('.ring-stage', box);
  return new Promise((resolve, reject) => {
    const start = performance.now();
    let duration = estimateMs;
    let outcome = null;
    let shown = 0;
    let stageKey = '';
    request.then(value => {
      outcome = { value };
      duration = Math.max(durationFor(value), performance.now() - start + 600);
    }, error => { outcome = { error }; });
    const frame = now => {
      if (outcome?.error) return reject(outcome.error);
      if (!wrap.isConnected) return; // the page was left
      let p = 100 * easeInOut(Math.min((now - start) / duration, 1));
      if (!outcome) p = Math.min(p, 92); // never finish before the real result is in
      shown = Math.max(shown, p);
      const pct = Math.floor(shown);
      bar.style.strokeDashoffset = RING_LEN * (1 - shown / 100);
      num.textContent = pct;
      wrap.setAttribute('aria-valuenow', pct);
      const key = pct >= 100 ? 'tt.stage.done' : RING_STAGES.filter(([from]) => pct >= from).pop()[1];
      if (key !== stageKey) {
        stageKey = key;
        stage.textContent = t(key);
      }
      if (outcome && pct >= 100) {
        wrap.classList.add('done');
        setTimeout(() => resolve(outcome.value), 450);
        return;
      }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
}

// One lecture inside a conflict: time, then only the facts that tell the two lectures apart.
function meetLine(m, show) {
  const parts = [];
  if (show.activity && m.activity) parts.push(actChip(m.activity));
  if (show.course) parts.push(`<b dir="ltr">${esc(m.course)}</b>${m.name ? ` <span>${esc(m.name)}</span>` : ''}`);
  parts.push(`<span>${te('tt.sectionN', { s: m.section })}</span>`);
  if (show.room) parts.push(`<span>${te('tt.roomN', { r: m.room })}</span>`);
  if (show.instructor && m.instructor) parts.push(`<span>${esc(m.instructor)}</span>`);
  const where = m.existing ? te('tt.inCurrent') : te('tt.rowN', { n: m.row });
  return `<li class="meet"><span class="meet-time">${esc(tr(m.start, m.end))}</span>${parts.join('')}<small class="muted">${where}</small></li>`;
}

const CHECKS = [
  {
    key: 'courses',
    head: c => `<b dir="ltr">${esc(c.course)}</b>${c.name ? ` ${esc(c.name)}` : ''} · ${te('tt.group', { g: c.group })} · ${te(`day.${c.day}`)}`,
    lines: c => meetLine(c.theory, { activity: true, room: true, instructor: true }) + meetLine(c.lab, { activity: true, room: true, instructor: true }),
    note: ch => (ch.applicable ? t('chk.courses.groups', { n: ch.groups }) : t('chk.courses.na')),
  },
  {
    key: 'rooms',
    head: c => `${te('tt.roomN', { r: c.room })} · ${te(`day.${c.day}`)}`,
    lines: c => meetLine(c.a, { course: true, activity: true, instructor: true }) + meetLine(c.b, { course: true, activity: true, instructor: true }),
    note: () => '',
  },
  {
    key: 'instructors',
    head: c => `${esc(c.instructor)} · ${te(`day.${c.day}`)}`,
    lines: c => meetLine(c.a, { course: true, activity: true, room: true }) + meetLine(c.b, { course: true, activity: true, room: true }),
    note: ch => (ch.applicable ? '' : t('chk.instructors.na')),
  },
];

function checksBlock(a) {
  return `<div class="conds">${CHECKS.map(def => {
    const ch = a.checks[def.key];
    const ok = ch.count === 0;
    const note = def.note(ch);
    const details = ok ? '' : `
      <div class="cond-details" id="chk-${def.key}" hidden>
        <ul class="conflicts">${ch.items.map(c => `<li class="conflict"><div class="conflict-h">${def.head(c)}</div><ul>${def.lines(c)}</ul></li>`).join('')}</ul>
        ${ch.count > ch.items.length ? `<p class="muted small">${te('chk.more', { shown: ch.items.length, n: ch.count })}</p>` : ''}
      </div>`;
    return `<div class="cond ${ok ? 'ok' : 'fail'}">
      <div class="cond-item">
        <span class="cond-mark">${icon(ok ? 'check' : 'x')}</span>
        <div class="cond-text"><b>${te(`chk.${def.key}.${ok ? 'ok' : 'fail'}`)}${ok ? '' : ` <span class="count">${ch.count}</span>`}</b>
          <small>${te(`chk.${def.key}.hint`)}${note ? ` ${esc(note)}` : ''}</small></div>
        ${ok ? '' : `<button type="button" class="btn sm" data-details="chk-${def.key}">${te('chk.show')}</button>`}
      </div>${details}
    </div>`;
  }).join('')}</div>`;
}

function analysisReport(a, fileName) {
  const MAX = 40;
  const list = (title, cls, items) => items.length ? `<details class="report ${cls}"><summary>${esc(title)} <span class="count">${items.length}</span></summary><ul>${items.slice(0, MAX).join('')}${items.length > MAX ? `<li class="muted">${te('tt.more', { n: items.length - MAX })}</li>` : ''}</ul></details>` : '';
  const row = n => `<b>${te('tt.row', { n })}</b> `;
  const conflicts = a.checks.courses.count + a.checks.rooms.count + a.checks.instructors.count;
  const facts = [
    `<bdi>${esc(fileName)}</bdi>` + (a.sheet ? ` (${te('tt.sheet', { name: a.sheet })})` : ''),
    te('tt.factRows', { n: a.totalRows }), te('tt.factMeetings', { n: a.meetings }),
    te('tt.factRooms', { n: a.stats.rooms }), te('tt.factCourses', { n: a.stats.courses }),
    te('tt.factInstructors', { n: a.stats.instructors }),
    ...(a.stats.theory || a.stats.lab ? [te('tt.split', { theory: a.stats.theory, lab: a.stats.lab })] : []),
  ];
  const verdict = !a.validCount
    ? `<div class="alert error">${icon('alert')}${te('tt.nothing')}</div>`
    : a.accepted
      ? `<div class="verdict ok">${icon('check')}<div><b>${te('tt.accepted')}</b><span>${te('tt.acceptedText')}</span></div></div>`
      : `<div class="verdict fail">${icon('x')}<div><b>${te('tt.rejected')}</b><span>${te('tt.rejectedText', { n: conflicts })}</span></div></div>`;
  return `
    ${verdict}
    <p class="muted small tt-facts">${facts.join(' · ')}</p>
    ${a.validCount ? checksBlock(a) : ''}
    ${list(t('tt.errors'), 'error', a.errors.map(e => `<li>${e.row ? row(e.row) : ''}${te(`tterr.${e.code}`, { detail: e.detail ?? '' })}</li>`))}
    ${list(t('tt.warnings'), 'warn', a.warnings.map(w => `<li>${row(w.row)}${te(`tterr.${w.code}`, { detail: w.detail ?? '' })}</li>`))}
    ${list(t('tt.resClashes'), 'warn', a.reservationClashes.map(c => `<li>${te('tt.resClashRow', { user: c.user_name, room: c.room, date: fmtDay(c.date), time: tr(c.start, c.end), course: c.course })}</li>`))}
    ${a.accepted
      ? `<div class="analysis-foot"><p>${te(a.mode === 'replace' ? 'tt.readyReplace' : 'tt.readyAppend', { n: a.validCount })}</p><button type="button" class="btn primary" id="do-import">${icon('check')}${te('tt.import')}</button></div>`
      : ''}`;
}

async function viewAdminTimetable(el) {
  el.innerHTML = `
    <div class="page-head"><div><h1>${te('tt.title')}</h1><p class="muted">${te('tt.subtitle')}</p></div></div>
    <section class="card">
      <div class="card-h"><h2>${te('tt.uploadTitle')}</h2>
        <div class="card-actions">
          <a class="btn ghost sm" href="timetable-template.csv" download>${icon('download')}${te('tt.template')}</a>
          <a class="btn ghost sm" href="/api/admin/timetable.csv">${icon('download')}${te('tt.export')}</a>
        </div>
      </div>
      <p class="muted">${te('tt.help')}</p>
      <div class="cols-hint">${t('tt.cols').split('|').map(c => `<code>${esc(c)}</code>`).join('')}</div>
      <div class="upload-row">
        <label class="file-drop" id="drop"><input type="file" id="tt-file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet">${icon('upload')}<span id="file-label">${te('tt.choose')}</span></label>
        <div class="mode">
          <label class="radio"><input type="radio" name="mode" value="replace" checked><span>${te('tt.replace')}</span></label>
          <label class="radio"><input type="radio" name="mode" value="append"><span>${te('tt.append')}</span></label>
        </div>
        <button type="button" class="btn primary" id="analyze" disabled>${icon('search')}${te('tt.analyze')}</button>
      </div>
      <div id="analysis"></div>
    </section>
    <section class="card">
      <div class="card-h"><h2>${te('tt.current')}</h2>
        <div class="card-actions"><span class="muted" id="tt-count"></span>
          <button type="button" class="btn sm ghost danger-text" id="tt-clear" hidden>${icon('trash')}${te('tt.clear')}</button></div>
      </div>
      <div class="toolbar-inline">
        <div class="seg" id="tt-kind">${['all', 'lectures', 'bookings'].map(k => `<button type="button" data-k="${k}" class="${k === 'all' ? 'on' : ''}">${te(`tt.kind.${k}`)} <span class="seg-n" data-n="${k}"></span></button>`).join('')}</div>
        <select id="tt-day">${option('', t('tt.allDays'), '')}${[0, 1, 2, 3, 4, 5, 6].map(d => option(d, t(`day.${d}`), '')).join('')}</select>
        <input type="search" id="tt-q" placeholder="${te('tt.filterPh')}">
      </div>
      <div class="table-wrap" id="tt-table">${loading()}</div>
    </section>`;

  let upload = null; // { file: base64, name }
  let fileSize = 0;
  let busy = false;
  const fileInput = $('#tt-file', el);
  const analyzeBtn = $('#analyze', el);
  const box = $('#analysis', el);
  const mode = () => $('input[name=mode]:checked', el).value;
  const readFile = file => {
    if (!file || busy) return;
    if (file.size > MAX_UPLOAD) {
      toast(t('err.too_large'), 'error');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      upload = { file: toBase64(reader.result), name: file.name };
      fileSize = file.size;
      $('#file-label', el).textContent = file.name;
      analyzeBtn.disabled = false;
      box.innerHTML = '';
    };
    reader.readAsArrayBuffer(file);
  };
  fileInput.addEventListener('change', () => readFile(fileInput.files[0]));
  const drop = $('#drop', el);
  drop.addEventListener('dragover', e => {
    e.preventDefault();
    drop.classList.add('over');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', e => {
    e.preventDefault();
    drop.classList.remove('over');
    readFile(e.dataTransfer.files[0]);
  });
  $$('input[name=mode]', el).forEach(r => r.addEventListener('change', () => {
    box.innerHTML = '';
  }));

  // "Show details" buttons open the list of conflicts under their condition.
  box.addEventListener('click', e => {
    const btn = e.target.closest('[data-details]');
    if (!btn) return;
    const panel = $(`#${btn.dataset.details}`, box);
    panel.hidden = !panel.hidden;
    btn.textContent = t(panel.hidden ? 'chk.show' : 'chk.hide');
  });

  const showReport = report => {
    box.innerHTML = analysisReport(report, upload.name);
    $('#do-import', box)?.addEventListener('click', async () => {
      if (mode() === 'replace' && !(await confirmDialog(t('tt.confirmReplace'), { okLabel: t('tt.import') }))) return;
      try {
        const res = await api('/admin/timetable/import', { method: 'POST', body: { ...upload, mode: mode() } });
        toast(t('tt.imported', { n: res.imported }));
        box.innerHTML = '';
        loadTable();
      } catch (err) {
        if (err?.data?.checks) showReport(err.data); // the timetable changed since the analysis
        toast(errText(err), 'error');
      }
    });
  };

  // While the analysis runs, the file, mode and button are locked and the progress ring plays.
  const lock = on => {
    busy = on;
    for (const c of [analyzeBtn, fileInput, ...$$('input[name=mode]', el)]) c.disabled = on;
  };
  analyzeBtn.addEventListener('click', async () => {
    lock(true);
    box.innerHTML = progressRing(upload.name);
    try {
      const request = api('/admin/timetable/analyze', { method: 'POST', body: { ...upload, mode: mode() } });
      // First guess from the file size; once the result is in, the run length follows the number of rows read.
      const report = await playProgress(box, request, clampMs(2000 + fileSize / 25), r => clampMs(2000 + r.totalRows * 6.5));
      showReport(report);
    } catch (err) {
      box.innerHTML = errorBox(err);
    } finally {
      lock(false);
    }
  });

  // The current timetable: weekly lectures and the upcoming bookings that hold rooms, in one table.
  let rows = [];
  let kind = 'all';
  const lectureRow = e => `<tr><td>${te(`day.${e.day_of_week}`)}</td><td>${esc(tr(e.start_time, e.end_time))}</td>
    <td><b>${esc(e.course_code)}</b><small class="muted block">${esc(e.course_name || '')}</small></td><td>${esc(e.section)} ${actChip(e.activity)}</td>
    <td><a class="room-pill" href="#/rooms/${e.classroom_id}">${esc(e.room_no)}</a></td><td>${esc(e.instructor || '')}</td><td></td></tr>`;
  const bookingRow = r => `<tr class="is-booking"><td>${te(`day.${dow(r.date)}`)}<small class="muted block">${esc(fmtDay(r.date))}</small></td>
    <td>${esc(tr(r.start_time, r.end_time))}</td>
    <td><span class="chip kind-booking">${icon('calendar')}${te('tt.booking')}</span> <b>${esc(r.purpose)}</b>${r.attendees ? `<small class="muted block">${te('room.people', { n: r.attendees })}</small>` : ''}</td>
    <td>${resChip(r.status)}</td>
    <td><a class="room-pill" href="#/rooms/${r.classroom_id}?date=${r.date}">${esc(r.room_no)}</a></td>
    <td>${esc(r.user_name)}<small class="muted block">${te(`role.${r.user_role}`)}</small></td>
    <td class="actions">${r.status === 'approved'
      ? `<button type="button" class="btn sm ghost danger-text" data-cancel-booking="${r.id}">${te('common.cancelBooking')}</button>`
      : `<a class="btn sm ghost" href="#/admin/requests">${te('tt.review')}</a>`}</td></tr>`;
  const drawTable = () => {
    const day = $('#tt-day', el).value;
    const q = $('#tt-q', el).value.trim().toLowerCase();
    const list = rows.filter(x => (kind === 'all' || x.kind === kind) && (day === '' || x.dow === Number(day))
      && (!q || x.text.some(v => String(v || '').toLowerCase().includes(q))));
    // A weekly view sorts by weekday; bookings alone read best by date.
    list.sort(kind === 'bookings'
      ? (a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start)
      : (a, b) => a.dow - b.dow || a.start.localeCompare(b.start) || (a.kind === b.kind ? 0 : a.kind === 'lectures' ? -1 : 1) || (a.date || '').localeCompare(b.date || ''));
    $('#tt-count', el).textContent = t('tt.count', { n: list.length, total: rows.length });
    $('#tt-table', el).innerHTML = list.length ? `<table class="table">
      <thead><tr><th>${te('col.day')}</th><th>${te('col.time')}</th><th>${te('tt.colWhat')}</th><th>${te('tt.colSection')}</th><th>${te('col.room')}</th><th>${te('tt.colWho')}</th><th></th></tr></thead>
      <tbody>${list.map(x => (x.kind === 'lectures' ? lectureRow(x.item) : bookingRow(x.item))).join('')}</tbody></table>`
      : emptyState('calendar', te('tt.empty'));
  };
  const loadTable = async () => {
    const data = await api('/admin/timetable');
    rows = [
      ...data.entries.map(e => ({ kind: 'lectures', dow: e.day_of_week, start: e.start_time, item: e, text: [e.course_code, e.course_name, e.room_no, e.instructor] })),
      ...data.reservations.map(r => ({ kind: 'bookings', dow: dow(r.date), date: r.date, start: r.start_time, item: r, text: [r.purpose, r.room_no, r.user_name] })),
    ];
    const counts = { all: rows.length, lectures: data.entries.length, bookings: data.reservations.length };
    $$('[data-n]', el).forEach(s => { s.textContent = counts[s.dataset.n]; });
    $('#tt-clear', el).hidden = !data.entries.length;
    drawTable();
  };
  // Delete the whole timetable: all rooms become free at the lecture times; bookings stay.
  $('#tt-clear', el).addEventListener('click', async () => {
    const n = rows.filter(x => x.kind === 'lectures').length;
    if (!(await confirmDialog(t('tt.clearConfirm', { n }), { okLabel: t('tt.clear'), danger: true }))) return;
    try {
      const res = await api('/admin/timetable', { method: 'DELETE' });
      toast(t('tt.cleared', { n: res.deleted }));
      loadTable();
    } catch (err) {
      toast(errText(err), 'error');
    }
  });
  $$('#tt-kind button', el).forEach(b => b.addEventListener('click', () => {
    kind = b.dataset.k;
    $$('#tt-kind button', el).forEach(x => x.classList.toggle('on', x === b));
    drawTable();
  }));
  $('#tt-day', el).addEventListener('change', drawTable);
  $('#tt-q', el).addEventListener('input', drawTable);
  // An approved booking can be cancelled (an emergency, say); the reason goes to its owner.
  $('#tt-table', el).addEventListener('click', async e => {
    const btn = e.target.closest('[data-cancel-booking]');
    if (!btn) return;
    const r = rows.find(x => x.kind === 'bookings' && String(x.item.id) === btn.dataset.cancelBooking)?.item;
    if (r && await cancelBookingAsAdmin(r)) loadTable();
  });
  loadTable();
}

// Administrator cancels someone's booking with an optional reason; resolves true when cancelled.
async function cancelBookingAsAdmin(r) {
  const reason = await promptDialog(
    t('cancel.title', { room: r.room_no, date: fmtDay(r.date), time: tr(r.start_time, r.end_time) }),
    t('cancel.reasonLabel'),
  );
  if (reason === null) return false;
  try {
    await api(`/reservations/${r.id}/cancel`, { method: 'POST', body: { note: reason } });
    toast(t('cancel.done'));
    return true;
  } catch (err) {
    toast(errText(err), 'error');
    return false;
  }
}

// ---- Boot --------------------------------------------------------------------------------
document.addEventListener('click', e => {
  const panel = $('#notif-panel');
  if (panel && !panel.hidden && !e.target.closest('.bell-wrap')) panel.hidden = true;
  if (e.target.closest('.nav-item')) $('#sidebar')?.classList.remove('open');
});
window.addEventListener('hashchange', route);
setInterval(updateClock, 15000);

(async function boot() {
  applyLang();
  initTheme();
  initPickers();
  try {
    await loadSession();
  } catch {
    state.user = null;
  }
  route();
})();
