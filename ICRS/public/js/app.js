// Presentation layer: a single-page app (hash routing) over the ICRS JSON API.
import { t, lang, setLang, applyLang, fmtDate, fmtDay, roomName } from './i18n.js';
import {
  $, $$, esc, te, icon, toast, openModal, confirmDialog, promptDialog, statusChip, resChip, option,
  loading, emptyState, toMin, fromMin, todayStr, nowHM, addDays, dow, tr,
} from './ui.js';

const app = document.getElementById('app');
const state = { user: null, unread: 0, pending: 0, meta: null, timers: [] };
const roomsFilter = { building: '', type: '', q: '' };

const DEMO = [
  { role: 'admin', user: 'admin', pass: 'admin123' },
  { role: 'instructor', user: 'instructor', pass: '123456' },
  { role: 'student', user: 'student', pass: '123456' },
];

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
function defaultWindow() {
  const now = new Date();
  let date = todayStr();
  let m = Math.max(Math.ceil((now.getHours() * 60 + now.getMinutes()) / 15) * 15, 8 * 60);
  if (m + 60 > 21 * 60) {
    date = addDays(date, 1);
    m = 8 * 60;
  }
  return { date, start: fromMin(m), end: fromMin(m + 60) };
}

// ---- Router ------------------------------------------------------------------------------
const ROUTES = [
  ['/dashboard', viewDashboard],
  ['/schedule', viewSchedule, ['student', 'instructor']],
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

// ---- Login -------------------------------------------------------------------------------
function viewLogin() {
  document.title = `ICRS · ${t('login.title')}`;
  app.innerHTML = `
  <div class="login">
    <section class="login-side">
      <div class="login-brand"><img src="img/logo.png" alt=""><span>${te('app.university')}</span></div>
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
      <div class="login-top"><button class="btn ghost sm" id="lang-btn">${icon('globe')}<span>${te('lang.switch')}</span></button></div>
      <form class="login-card" id="login-form" novalidate>
        <h2>${te('login.title')}</h2>
        <p class="muted">${te('login.subtitle')}</p>
        <label class="field"><span>${te('login.username')}</span><input name="username" autocomplete="username" required dir="ltr"></label>
        <label class="field"><span>${te('login.password')}</span><input name="password" type="password" autocomplete="current-password" required dir="ltr"></label>
        <div class="alert error" id="login-error" hidden></div>
        <button class="btn primary block" type="submit">${te('login.submit')}</button>
        <div class="demo">
          <div class="demo-title">${te('login.demo')}</div>
          <div class="demo-list">
            ${DEMO.map(d => `<button type="button" class="demo-btn" data-user="${d.user}" data-pass="${d.pass}">${icon(d.role === 'admin' ? 'tool' : d.role === 'instructor' ? 'user' : 'users')}<b>${te(`role.${d.role}`)}</b><span dir="ltr">${d.user} / ${d.pass}</span></button>`).join('')}
          </div>
        </div>
      </form>
    </section>
  </div>`;

  $('#lang-btn').addEventListener('click', () => {
    setLang(lang() === 'ar' ? 'en' : 'ar');
    viewLogin();
  });
  const form = $('#login-form');
  $$('.demo-btn').forEach(b => b.addEventListener('click', () => {
    form.username.value = b.dataset.user;
    form.password.value = b.dataset.pass;
    form.requestSubmit();
  }));
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const box = $('#login-error');
    box.hidden = true;
    try {
      const { user } = await api('/login', { method: 'POST', body: { username: form.username.value, password: form.password.value } });
      await loadSession(user);
      if (!location.hash || location.hash === '#/') location.hash = '#/dashboard';
      else route();
    } catch (err) {
      box.textContent = errText(err);
      box.hidden = false;
    }
  });
  form.username.focus();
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
  { path: '/schedule', icon: 'clock', label: 'nav.schedule', roles: ['student', 'instructor'] },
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
      <a class="brand" href="#/dashboard"><img src="img/logo.png" alt=""><div><b>ICRS</b><small>${te('app.short')}</small></div></a>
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
          <div class="bell-wrap">
            <button class="icon-btn" id="bell" aria-label="${te('notif.title')}">${icon('bell')}${state.unread ? `<span class="bell-count">${state.unread}</span>` : ''}</button>
            <div class="dropdown" id="notif-panel" hidden></div>
          </div>
          <div class="user-chip"><span class="avatar">${esc(initials(u.name))}</span><span class="user-meta"><b>${esc(u.name)}</b><small>${te(`role.${u.role}`)}</small></span></div>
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
  $('#logout').addEventListener('click', async () => {
    await api('/logout', { method: 'POST' }).catch(() => {});
    state.user = null;
    history.replaceState(null, '', location.pathname);
    viewLogin();
  });
  updateClock();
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
      ${free ? `<button type="button" class="btn primary sm" data-reserve="${r.id}">${te('reserve.button')}</button>` : ''}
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
function openReserve(room, init, onDone) {
  const isStudent = state.user.role === 'student';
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
        <div class="card-h"><h2>${te('dash.todayLectures')}</h2><a class="link" href="#/schedule">${te('dash.fullWeek')}</a></div>
        ${todays.length ? `<div class="agenda">${todays.map(l => lectureRow(l, now)).join('')}</div>` : emptyState('clock', te(sched.lectures.length ? 'dash.noLecturesToday' : 'dash.noLectures'), nextLine)}
      </section>
      <section class="card">
        <div class="card-h"><h2>${te('dash.upcoming')}</h2><a class="link" href="#/my">${te('common.viewAll')}</a></div>
        ${dash.upcoming.length ? `<div class="agenda">${dash.upcoming.map(reservationRow).join('')}</div>` : emptyState('calendar', te('dash.noUpcoming'), `<a class="btn sm" href="#/search">${te('dash.bookRoom')}</a>`)}
      </section>
    </div>`;
}

// ---- Weekly schedule ---------------------------------------------------------------------
async function viewSchedule(el) {
  const { lectures } = await api('/my/schedule');
  const today = dow(todayStr());
  const student = state.user.role === 'student';
  el.innerHTML = `
    <div class="page-head"><div><h1>${te('schedule.title')}</h1><p class="muted">${te(student ? 'schedule.subStudent' : 'schedule.subInstructor', { n: lectures.length })}</p></div></div>
    <div class="week">${[0, 1, 2, 3, 4].map(d => {
      const list = lectures.filter(l => l.day_of_week === d);
      return `<section class="week-col${d === today ? ' today' : ''}">
        <h3>${te(`day.${d}`)}${d === today ? `<span class="chip">${te('common.today')}</span>` : ''}</h3>
        ${list.length ? list.map(l => `<a class="lec" href="#/rooms/${l.classroom_id}">
          <span class="lec-time">${esc(tr(l.start_time, l.end_time))}</span>
          <b>${esc(l.course_code)}</b><span>${esc(l.course_name || '')}</span>
          <small>${icon('pin')}${esc(l.room_no)} · ${esc(student ? l.instructor || '' : `${t('common.section')} ${l.section}`)}</small>
        </a>`).join('') : `<div class="empty sm">${te('schedule.free')}</div>`}
      </section>`;
    }).join('')}</div>`;
}

// ---- Search ------------------------------------------------------------------------------
async function viewSearch(el, _params, query) {
  const def = defaultWindow();
  const q = {
    date: query.date || def.date, start: query.start || def.start, end: query.end || def.end,
    attendees: query.attendees || '', type: query.type || '', building: query.building || '',
  };
  el.innerHTML = `
    <div class="page-head"><div><h1>${te('search.title')}</h1><p class="muted">${te('search.subtitle')}</p></div></div>
    <div class="search-layout">
      <form class="card search-form" id="search-form">
        <label class="field"><span>${te('field.date')}</span><input type="date" name="date" value="${esc(q.date)}" required></label>
        <div class="field-row">
          <label class="field"><span>${te('field.from')}</span><input type="time" name="start" value="${esc(q.start)}" required></label>
          <label class="field"><span>${te('field.to')}</span><input type="time" name="end" value="${esc(q.end)}" required></label>
        </div>
        <label class="field"><span>${te('field.attendees')}</span><input type="number" name="attendees" min="1" max="500" value="${esc(q.attendees)}" placeholder="${te('field.attendeesHint')}"></label>
        <label class="field"><span>${te('field.type')}</span><select name="type">${option('', t('common.any'), q.type)}${state.meta.types.map(x => option(x, typeName(x), q.type)).join('')}</select></label>
        <label class="field"><span>${te('field.building')}</span><select name="building">${option('', t('common.any'), q.building)}${state.meta.buildings.map(b => option(b, t('building.short', { b }), q.building)).join('')}</select></label>
        <button class="btn primary block" type="submit">${icon('search')}${te('search.submit')}</button>
        ${state.user.role === 'student' ? `<p class="hint">${icon('info')}<span>${te('search.studentNote')}</span></p>` : ''}
      </form>
      <div id="results"></div>
    </div>`;

  const form = $('#search-form', el);
  const params = () => new URLSearchParams(Object.entries(Object.fromEntries(new FormData(form))).filter(([, v]) => v !== ''));
  form.addEventListener('submit', e => {
    e.preventDefault();
    const target = `#/search?${params()}`;
    if (location.hash === target) runSearch();
    else location.hash = target;
  });

  async function runSearch() {
    const fd = Object.fromEntries(new FormData(form));
    const box = $('#results', el);
    box.innerHTML = loading();
    let data;
    try {
      data = await api(`/search?${params()}`);
    } catch (err) {
      box.innerHTML = errorBox(err);
      return;
    }
    const ctx = { date: fd.date, start: fd.start, end: fd.end, attendees: fd.attendees || '' };
    const byId = new Map([...data.available, ...data.unavailable].map(r => [r.id, r]));
    const best = data.available.slice(0, 3);
    const rest = data.available.slice(3);
    box.innerHTML = `
      <div class="results-head">
        <div><h2>${te('search.found', { n: data.available.length })}</h2><p class="muted">${esc(fmtDate(fd.date))} · ${esc(tr(fd.start, fd.end))}</p></div>
        ${data.unavailable.length ? `<label class="switch"><input type="checkbox" id="show-busy"><span>${te('search.showBusy', { n: data.unavailable.length })}</span></label>` : ''}
      </div>
      ${data.tooSmall ? `<p class="hint">${icon('info')}<span>${te('search.tooSmall', { n: data.tooSmall })}</span></p>` : ''}
      ${data.available.length ? '' : `<div class="empty">${icon('search')}<p>${te('search.none')}</p>${data.alternatives.length
        ? `<span class="muted">${te('search.tryTimes')}</span><div class="alt-list">${data.alternatives.map((a, i) => `<button type="button" class="btn sm" data-near="${i}">${esc(tr(a.start, a.end))} · ${te('search.altRooms', { n: a.count })}</button>`).join('')}</div>`
        : ''}</div>`}
      ${best.length ? `<h3 class="section-title">${icon('star')}${te('search.best')}</h3><div class="room-cards">${best.map(r => roomCard(r, ctx, true)).join('')}</div>` : ''}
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

  runSearch();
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
          <td>${resChip(r.status)}</td><td class="muted">${esc(r.admin_note || '')}</td>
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
  const tabs = ['pending', 'approved', 'rejected', 'cancelled', 'all'];
  const tab = tabs.includes(query.tab) ? query.tab : 'pending';
  const { reservations } = await api(`/admin/reservations${tab === 'all' ? '' : `?status=${tab}`}`);
  if (tab === 'pending') setPending(reservations.length);
  el.innerHTML = `
    <div class="page-head"><div><h1>${te('requests.title')}</h1><p class="muted">${te('requests.subtitle')}</p></div></div>
    <div class="tabs">${tabs.map(x => `<a href="#/admin/requests?tab=${x}" class="${tab === x ? 'on' : ''}">${te(x === 'all' ? 'my.tab.all' : `rstatus.${x}`)}${x === 'pending' && state.pending ? ` <span class="count">${state.pending}</span>` : ''}</a>`).join('')}</div>
    <section class="card flush">
      ${reservations.length ? `<div class="table-wrap"><table class="table">
        <thead><tr><th>${te('col.requester')}</th><th>${te('col.room')}</th><th>${te('col.when')}</th><th>${te('col.purpose')}</th><th>${te('col.status')}</th><th></th></tr></thead>
        <tbody>${reservations.map(r => `<tr>
          <td><b>${esc(r.user_name)}</b><small class="muted block">${te(`role.${r.user_role}`)} · <span dir="ltr">${esc(r.username)}</span></small></td>
          <td><a class="room-pill" href="#/rooms/${r.classroom_id}?date=${r.date}">${esc(r.room_no)}</a><small class="muted block">${te('room.seats', { n: r.capacity })}</small></td>
          <td>${esc(fmtDay(r.date))}<small class="muted block">${esc(tr(r.start_time, r.end_time))}</small></td>
          <td>${esc(r.purpose)}${r.attendees ? `<small class="muted block">${te('room.people', { n: r.attendees })}</small>` : ''}${r.admin_note ? `<small class="muted block">“${esc(r.admin_note)}”</small>` : ''}</td>
          <td>${resChip(r.status)} ${conflictCell(r)}</td>
          <td class="actions">${r.status === 'pending' ? `
            <button type="button" class="btn sm primary" data-approve="${r.id}" ${r.conflicts?.length ? 'disabled' : ''}>${icon('check')}${te('requests.approve')}</button>
            <button type="button" class="btn sm ghost" data-reject="${r.id}">${te('requests.reject')}</button>`
            : r.status === 'approved' && isUpcoming(r) ? `<button type="button" class="btn sm ghost danger-text" data-cancel="${r.id}">${te('common.cancelBooking')}</button>` : ''}</td>
        </tr>`).join('')}</tbody></table></div>`
        : emptyState('inbox', te('requests.empty'))}
    </section>`;
  $$('[data-approve]', el).forEach(b => b.addEventListener('click', () => decideRequest(b.dataset.approve, 'approve')));
  $$('[data-reject]', el).forEach(b => b.addEventListener('click', () => decideRequest(b.dataset.reject, 'reject')));
  $$('[data-cancel]', el).forEach(b => b.addEventListener('click', async () => {
    if (!(await confirmDialog(t('requests.confirmCancel'), { okLabel: t('common.cancelBooking'), danger: true }))) return;
    try {
      await api(`/reservations/${b.dataset.cancel}/cancel`, { method: 'POST' });
      toast(t('my.cancelled'));
      reload();
    } catch (err) {
      toast(errText(err), 'error');
    }
  }));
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
        <label class="field"><span>${te('field.username')}</span><input name="username" value="${esc(user?.username || '')}" required pattern="[A-Za-z0-9._\\-]{3,32}" dir="ltr"></label>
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

// Upload Timetable: analyse first, show the report, then import.
function analysisReport(a) {
  const MAX = 40;
  const list = (title, cls, items) => items.length ? `<details class="report ${cls}" open><summary>${esc(title)} <span class="count">${items.length}</span></summary><ul>${items.slice(0, MAX).join('')}${items.length > MAX ? `<li class="muted">${te('tt.more', { n: items.length - MAX })}</li>` : ''}</ul></details>` : '';
  const row = n => `<b>${te('tt.row', { n })}</b> `;
  return `
    <div class="kpis mini">
      ${kpi('file', a.totalRows, t('tt.kRows'))}
      ${kpi('calendar', a.meetings, t('tt.kMeetings'))}
      ${kpi('check', a.validCount, t('tt.kValid'), 'ok')}
      ${kpi('x', a.errors.length, t('tt.kErrors'), a.errors.length ? 'busy' : '')}
      ${kpi('alert', a.conflicts.length, t('tt.kConflicts'), a.conflicts.length ? 'busy' : '')}
      ${kpi('info', a.warnings.length, t('tt.kWarnings'), a.warnings.length ? 'pending' : '')}
    </div>
    ${a.validCount ? `<p class="muted">${te('tt.statsLine', { rooms: a.stats.rooms, courses: a.stats.courses, linked: a.stats.linkedInstructors, other: a.stats.otherInstructors })}</p>` : ''}
    ${list(t('tt.errors'), 'error', a.errors.map(e => `<li>${e.row ? row(e.row) : ''}${te(`tterr.${e.code}`, { detail: e.detail ?? '' })}</li>`))}
    ${list(t('tt.conflicts'), 'error', a.conflicts.map(c => `<li>${row(c.row)}${te(c.withRow ? 'tt.conflictRow' : 'tt.conflictExisting', { course: c.course, room: c.room, day: t(`day.${c.day}`), time: tr(c.start, c.end), other: c.withCourse, withRow: c.withRow ?? '' })}</li>`))}
    ${list(t('tt.warnings'), 'warn', a.warnings.map(w => `<li>${row(w.row)}${te(`tterr.${w.code}`, { detail: w.detail ?? '' })}</li>`))}
    ${list(t('tt.resClashes'), 'warn', a.reservationClashes.map(c => `<li>${te('tt.resClashRow', { user: c.user_name, room: c.room, date: fmtDay(c.date), time: tr(c.start, c.end), course: c.course })}</li>`))}
    ${a.validCount
      ? `<div class="analysis-foot"><p>${te(a.mode === 'replace' ? 'tt.readyReplace' : 'tt.readyAppend', { n: a.validCount })}</p><button type="button" class="btn primary" id="do-import">${icon('check')}${te('tt.import')}</button></div>`
      : `<div class="alert error">${icon('alert')}${te('tt.nothing')}</div>`}`;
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
      <div class="cols-hint" dir="ltr"><code>course_code</code><code>section</code><code>room</code><code>day</code><code>start</code><code>end</code><code>instructor</code></div>
      <div class="upload-row">
        <label class="file-drop" id="drop"><input type="file" id="tt-file" accept=".csv,text/csv">${icon('upload')}<span id="file-label">${te('tt.choose')}</span></label>
        <div class="mode">
          <label class="radio"><input type="radio" name="mode" value="replace" checked><span>${te('tt.replace')}</span></label>
          <label class="radio"><input type="radio" name="mode" value="append"><span>${te('tt.append')}</span></label>
        </div>
        <button type="button" class="btn primary" id="analyze" disabled>${icon('search')}${te('tt.analyze')}</button>
      </div>
      <div id="analysis"></div>
    </section>
    <section class="card">
      <div class="card-h"><h2>${te('tt.current')}</h2><span class="muted" id="tt-count"></span></div>
      <div class="toolbar-inline">
        <select id="tt-day">${option('', t('tt.allDays'), '')}${[0, 1, 2, 3, 4, 5, 6].map(d => option(d, t(`day.${d}`), '')).join('')}</select>
        <input type="search" id="tt-q" placeholder="${te('tt.filterPh')}">
      </div>
      <div class="table-wrap" id="tt-table">${loading()}</div>
    </section>`;

  let csv = '';
  const fileInput = $('#tt-file', el);
  const analyzeBtn = $('#analyze', el);
  const mode = () => $('input[name=mode]:checked', el).value;
  const readFile = file => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      csv = String(reader.result);
      $('#file-label', el).textContent = file.name;
      analyzeBtn.disabled = false;
      $('#analysis', el).innerHTML = '';
    };
    reader.readAsText(file, 'utf-8');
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
    $('#analysis', el).innerHTML = '';
  }));

  analyzeBtn.addEventListener('click', async () => {
    const box = $('#analysis', el);
    box.innerHTML = loading();
    try {
      const report = await api('/admin/timetable/analyze', { method: 'POST', body: { csv, mode: mode() } });
      box.innerHTML = analysisReport(report);
      $('#do-import', box)?.addEventListener('click', async () => {
        if (mode() === 'replace' && !(await confirmDialog(t('tt.confirmReplace'), { okLabel: t('tt.import') }))) return;
        try {
          const res = await api('/admin/timetable/import', { method: 'POST', body: { csv, mode: mode() } });
          toast(t('tt.imported', { n: res.imported }));
          box.innerHTML = '';
          loadTable();
        } catch (err) {
          toast(errText(err), 'error');
        }
      });
    } catch (err) {
      box.innerHTML = errorBox(err);
    }
  });

  let entries = [];
  const drawTable = () => {
    const day = $('#tt-day', el).value;
    const q = $('#tt-q', el).value.trim().toLowerCase();
    const list = entries.filter(e => (day === '' || e.day_of_week === Number(day))
      && (!q || [e.course_code, e.course_name, e.room_no, e.instructor].some(v => String(v || '').toLowerCase().includes(q))));
    $('#tt-count', el).textContent = t('tt.count', { n: list.length, total: entries.length });
    $('#tt-table', el).innerHTML = list.length ? `<table class="table">
      <thead><tr><th>${te('col.day')}</th><th>${te('col.time')}</th><th>${te('col.course')}</th><th>${te('common.section')}</th><th>${te('col.room')}</th><th>${te('col.instructor')}</th></tr></thead>
      <tbody>${list.map(e => `<tr><td>${te(`day.${e.day_of_week}`)}</td><td>${esc(tr(e.start_time, e.end_time))}</td>
        <td><b>${esc(e.course_code)}</b><small class="muted block">${esc(e.course_name || '')}</small></td><td>${esc(e.section)}</td>
        <td><a class="room-pill" href="#/rooms/${e.classroom_id}">${esc(e.room_no)}</a></td><td>${esc(e.instructor || '')}</td></tr>`).join('')}</tbody></table>`
      : emptyState('calendar', te('tt.empty'));
  };
  const loadTable = async () => {
    entries = (await api('/admin/timetable')).entries;
    drawTable();
  };
  $('#tt-day', el).addEventListener('change', drawTable);
  $('#tt-q', el).addEventListener('input', drawTable);
  loadTable();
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
  try {
    await loadSession();
  } catch {
    state.user = null;
  }
  route();
})();
