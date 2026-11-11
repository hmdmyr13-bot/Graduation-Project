import { t, fmtDate, fmtMonth, weekdayNames } from './i18n.js';

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const te = (key, vars) => esc(t(key, vars));

// ---- Dates and times (local, 'YYYY-MM-DD' / 'HH:MM') --------------------------------------
const pad = n => String(n).padStart(2, '0');
export const toMin = s => {
  const [h, m] = s.split(':').map(Number);
  return h * 60 + m;
};
export const fromMin = m => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const dateStr = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const todayStr = () => dateStr(new Date());
export const nowHM = () => {
  const d = new Date();
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
export function addDays(s, n) {
  const [y, m, d] = s.split('-').map(Number);
  return dateStr(new Date(y, m - 1, d + n));
}
export function dow(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d).getDay();
}
// A time range kept left-to-right inside Arabic text (isolate) and never split across lines (word joiners).
export const tr = (start, end) => `⁦${start}⁠–⁠${end}⁩`;

// ---- Icons (Feather-style strokes) -------------------------------------------------------
const ICONS = {
  home: '<path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/>',
  search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
  grid: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  inbox: '<polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
  layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
  users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  bell: '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
  spark: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
  mail: '<path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/>',
  moon: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
  sun: '<circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>',
  globe: '<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
  tool: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
  'chev-left': '<polyline points="15 18 9 12 15 6"/>',
  'chev-right': '<polyline points="9 18 15 12 9 6"/>',
  'chev-down': '<polyline points="6 9 12 15 18 9"/>',
  key: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="M21 2l-9.6 9.6"/><path d="M15.5 7.5l3 3L22 7l-3-3"/>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
  edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>',
  trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  menu: '<line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="18" x2="21" y2="18"/>',
  info: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
  alert: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  pin: '<path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/>',
  door: '<path d="M3 21h18"/><path d="M6 21V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17"/><circle cx="14.5" cy="12" r="0.5"/>',
  chart: '<line x1="12" y1="20" x2="12" y2="10"/><line x1="18" y1="20" x2="18" y2="4"/><line x1="6" y1="20" x2="6" y2="16"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>',
};
export const icon = (name, cls = '') => `<svg class="icon ${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ''}</svg>`;

// ---- Small building blocks ---------------------------------------------------------------
export const statusChip = s => `<span class="chip s-${s}"><i class="dot"></i>${te(`status.${s}`)}</span>`;
export const resChip = s => `<span class="chip r-${s}">${te(`rstatus.${s}`)}</span>`;
export const option = (value, label, selected) => `<option value="${esc(value)}"${String(value) === String(selected ?? '') ? ' selected' : ''}>${esc(label)}</option>`;
export const loading = () => `<div class="loading"><span></span><span></span><span></span></div>`;
export const emptyState = (iconName, title, extra = '') => `<div class="empty">${icon(iconName)}<p>${title}</p>${extra}</div>`;

// ---- Toasts and dialogs ------------------------------------------------------------------
export function toast(message, kind = 'ok') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.setAttribute('role', 'status');
  el.innerHTML = `${icon(kind === 'error' ? 'alert' : 'check')}<span>${esc(message)}</span>`;
  $('#toast-root').append(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 300);
  }, kind === 'error' ? 6000 : 4000);
}

export function openModal({ title, body, wide = false, onMount }) {
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.innerHTML = `
    <div class="modal${wide ? ' wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="modal-h"><h3>${esc(title)}</h3><button type="button" class="icon-btn" data-close aria-label="${te('common.close')}">${icon('x')}</button></div>
      <div class="modal-b">${body}</div>
    </div>`;
  const close = () => {
    wrap.remove();
    document.removeEventListener('keydown', onKey);
  };
  const onKey = e => {
    if (e.key === 'Escape') close();
  };
  let downOnBackdrop = false;
  wrap.addEventListener('mousedown', e => {
    downOnBackdrop = e.target === wrap;
  });
  wrap.addEventListener('click', e => {
    if ((e.target === wrap && downOnBackdrop) || e.target.closest('[data-close]')) close();
  });
  document.addEventListener('keydown', onKey);
  $('#modal-root').append(wrap);
  enhancePickers(wrap); // before focusing, so a date field gets the focus as the app's own picker
  onMount?.(wrap.querySelector('.modal'), close);
  wrap.querySelector('.modal-b input:not([type=hidden]), .modal-b .dp-field, .modal-b textarea, .modal-b select')?.focus();
  return close;
}

export function confirmDialog(message, { okLabel = t('common.confirm'), danger = false } = {}) {
  return new Promise(resolve => {
    let answered = false;
    const close = openModal({
      title: t('common.areYouSure'),
      body: `<p>${esc(message)}</p>
        <div class="form-actions"><button type="button" class="btn ghost" data-close>${te('common.cancel')}</button>
        <button type="button" class="btn ${danger ? 'danger' : 'primary'}" data-ok>${esc(okLabel)}</button></div>`,
      onMount(modal) {
        modal.querySelector('[data-ok]').addEventListener('click', () => {
          answered = true;
          close();
          resolve(true);
        });
        new MutationObserver((_, obs) => {
          if (!modal.isConnected) {
            obs.disconnect();
            if (!answered) resolve(false);
          }
        }).observe(document.getElementById('modal-root'), { childList: true });
      },
    });
  });
}

export function promptDialog(title, label, { required = false } = {}) {
  return new Promise(resolve => {
    let answered = false;
    const close = openModal({
      title,
      body: `<form class="form">
        <label class="field"><span>${esc(label)}</span><textarea name="value" rows="3" maxlength="200" ${required ? 'required' : ''}></textarea></label>
        <div class="form-actions"><button type="button" class="btn ghost" data-close>${te('common.cancel')}</button>
        <button class="btn primary" type="submit">${te('common.confirm')}</button></div></form>`,
      onMount(modal) {
        modal.querySelector('form').addEventListener('submit', e => {
          e.preventDefault();
          answered = true;
          const value = String(new FormData(e.target).get('value') ?? '').trim();
          close();
          resolve(value);
        });
        new MutationObserver((_, obs) => {
          if (!modal.isConnected) {
            obs.disconnect();
            if (!answered) resolve(null);
          }
        }).observe(document.getElementById('modal-root'), { childList: true });
      },
    });
  });
}

// ---- Date and time fields ----------------------------------------------------------------
// The browser's own date/time pickers follow the computer's language and can show Arabic-Indic digits,
// so the app draws its own: a calendar for dates and hour/minute lists for times, always with the digits
// 0-9, in both languages. The original <input> stays in the form as a hidden field, so its name, value,
// FormData and change listeners keep working, and setting .value from code updates what is shown.
const nativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
function onValueSet(input, render) {
  Object.defineProperty(input, 'value', {
    configurable: true,
    get() { return nativeValue.get.call(this); },
    set(v) {
      nativeValue.set.call(this, v);
      render();
    },
  });
}
function pickValue(input, value) {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

let openCalendarState = null; // only one calendar is open at a time: { field, close }

function enhanceDate(input) {
  const field = document.createElement('button');
  field.type = 'button';
  field.className = 'dp-field';
  field.setAttribute('aria-haspopup', 'dialog');
  input.before(field);
  input.type = 'hidden';
  const render = () => {
    field.innerHTML = `${icon('calendar')}<span>${input.value ? esc(fmtDate(input.value)) : te('common.pickDate')}</span>`;
  };
  onValueSet(input, render);
  render();
  field.addEventListener('click', () => {
    if (openCalendarState?.field === field) openCalendarState.close();
    else openCalendar(input, field);
  });
}

function openCalendar(input, field) {
  openCalendarState?.close();
  const today = todayStr();
  const shown = input.value || today;
  let year = Number(shown.slice(0, 4));
  let month = Number(shown.slice(5, 7)) - 1;
  const min = input.getAttribute('min') || '';
  const max = input.getAttribute('max') || '';
  const outOfRange = iso => (min && iso < min) || (max && iso > max);
  const pop = document.createElement('div');
  pop.className = 'dp-pop';
  pop.setAttribute('role', 'dialog');
  document.body.append(pop);

  const draw = () => {
    const blanks = new Date(year, month, 1).getDay(); // weeks start on Sunday
    const days = new Date(year, month + 1, 0).getDate();
    const cells = Array.from({ length: blanks }, () => '<span></span>');
    for (let d = 1; d <= days; d++) {
      const iso = `${year}-${pad(month + 1)}-${pad(d)}`;
      const cls = [iso === input.value ? 'sel' : '', iso === today ? 'today' : ''].filter(Boolean).join(' ');
      cells.push(`<button type="button" data-day="${iso}" class="${cls}" ${outOfRange(iso) ? 'disabled' : ''} aria-label="${esc(fmtDate(iso))}">${d}</button>`);
    }
    pop.innerHTML = `
      <div class="dp-head">
        <button type="button" class="icon-btn" data-step="-1" aria-label="${te('common.prevMonth')}">${icon('chev-left', 'rtl-flip')}</button>
        <b>${esc(fmtMonth(year, month))}</b>
        <button type="button" class="icon-btn" data-step="1" aria-label="${te('common.nextMonth')}">${icon('chev-right', 'rtl-flip')}</button>
      </div>
      <div class="dp-grid">${weekdayNames().map(w => `<span class="wd">${esc(w)}</span>`).join('')}${cells.join('')}</div>
      <div class="dp-foot">
        <button type="button" class="btn ghost sm" data-day="${today}" ${outOfRange(today) ? 'disabled' : ''}>${te('common.today')}</button>
        ${input.required ? '' : `<button type="button" class="btn ghost sm" data-day="">${te('common.clear')}</button>`}
      </div>`;
  };
  // Fixed to the viewport so cards and dialogs never clip it: under the field, or above it near the bottom.
  const place = () => {
    const r = field.getBoundingClientRect();
    const rtl = getComputedStyle(field).direction === 'rtl';
    const left = Math.max(8, Math.min(rtl ? r.right - pop.offsetWidth : r.left, innerWidth - pop.offsetWidth - 8));
    let top = r.bottom + 6;
    if (top + pop.offsetHeight > innerHeight - 8 && r.top - pop.offsetHeight - 6 >= 8) top = r.top - pop.offsetHeight - 6;
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  };
  const close = () => {
    pop.remove();
    field.classList.remove('open');
    document.removeEventListener('mousedown', outside, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', close);
    window.removeEventListener('hashchange', close);
    if (openCalendarState?.field === field) openCalendarState = null;
  };
  const outside = e => {
    if (!pop.contains(e.target) && !field.contains(e.target)) close();
  };
  const onKey = e => {
    if (e.key !== 'Escape') return;
    e.stopPropagation(); // close the calendar, not the dialog it sits in
    close();
    field.focus();
  };
  const onScroll = e => {
    if (!pop.contains(e.target)) close();
  };
  pop.addEventListener('click', e => {
    const step = e.target.closest('[data-step]');
    if (step) {
      month += Number(step.dataset.step);
      if (month < 0) { month = 11; year--; }
      if (month > 11) { month = 0; year++; }
      draw();
      place();
      return;
    }
    const day = e.target.closest('[data-day]');
    if (!day || day.disabled) return;
    pickValue(input, day.dataset.day);
    close();
    field.focus();
  });
  document.addEventListener('mousedown', outside, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', close);
  window.addEventListener('hashchange', close);
  draw();
  place();
  field.classList.add('open');
  openCalendarState = { field, close };
  // Focus the chosen day, else today, else the first day that can be picked.
  (pop.querySelector('.dp-grid button.sel:not(:disabled)') || pop.querySelector('.dp-grid button.today:not(:disabled)')
    || pop.querySelector('.dp-grid button:not(:disabled)'))?.focus();
}

function enhanceTime(input) {
  const box = document.createElement('span');
  box.className = 'tp';
  box.dir = 'ltr';
  const hours = document.createElement('select');
  const minutes = document.createElement('select');
  hours.setAttribute('aria-label', t('common.hour'));
  minutes.setAttribute('aria-label', t('common.minute'));
  hours.innerHTML = Array.from({ length: 24 }, (_, h) => `<option>${pad(h)}</option>`).join('');
  const sep = document.createElement('span');
  sep.className = 'tp-sep';
  sep.textContent = ':';
  box.innerHTML = icon('clock');
  box.append(hours, sep, minutes);
  input.before(box);
  input.type = 'hidden';
  // Minutes in steps of five, plus the current minute when it falls between (a time such as 09:17 is kept).
  const render = () => {
    const [h = '', m = ''] = (input.value || '').split(':');
    const steps = Array.from({ length: 12 }, (_, i) => pad(i * 5));
    if (/^\d\d$/.test(m) && !steps.includes(m)) steps.push(m);
    minutes.innerHTML = steps.sort().map(x => `<option>${x}</option>`).join('');
    hours.value = h;
    minutes.value = m;
  };
  onValueSet(input, render);
  render();
  const update = () => pickValue(input, `${hours.value || '00'}:${minutes.value || '00'}`);
  hours.addEventListener('change', update);
  minutes.addEventListener('change', update);
}

// Number fields (attendees, seats): Chrome draws a number field's digits in the page's language,
// so Arabic showed ١٢٣. Each one becomes a numeric text field that always shows 0-9: digits typed
// on an Arabic keyboard (٠-٩, ۰-۹) become 0-9, anything else is dropped, and min/max are checked
// here because a text field ignores them. Phones still open the number pad (inputmode).
const toAsciiDigits = s => String(s ?? '').replace(/[٠-٩۰-۹]/g, d => String(d.charCodeAt(0) & 0xf));
function enhanceNumber(input) {
  const min = input.getAttribute('min');
  const max = input.getAttribute('max');
  input.type = 'text';
  input.inputMode = 'numeric';
  input.autocomplete = 'off';
  input.classList.add('num-field');
  const check = () => {
    const n = Number(input.value);
    const out = input.value !== '' && ((min !== null && n < Number(min)) || (max !== null && n > Number(max)));
    input.setCustomValidity(out ? t('err.numberRange', { min: min ?? 0, max: max ?? '' }) : '');
  };
  input.addEventListener('input', () => {
    const before = input.value;
    const clean = toAsciiDigits(before).replace(/\D/g, '');
    if (clean !== before) {
      const caret = Math.max(0, (input.selectionStart ?? clean.length) - (before.length - clean.length));
      input.value = clean;
      input.setSelectionRange(caret, caret);
    }
    check();
  });
  input.value = toAsciiDigits(input.value).replace(/\D/g, '');
  check();
}

// Tables become cards on phones (style.css): each cell shows its column's name next to its value, and the
// buttons sit at the bottom of the card instead of off-screen. The names come from the table's header row;
// empty cells are marked so they take no room in the card.
function labelTable(table) {
  const names = [...table.querySelectorAll('thead th')].map(th => th.textContent.trim());
  for (const row of table.querySelectorAll('tbody tr')) {
    [...row.children].forEach((td, i) => {
      if (names[i]) td.dataset.label = names[i];
      td.classList.toggle('cell-empty', !td.children.length && !td.textContent.trim());
    });
  }
}

export function enhancePickers(root = document) {
  for (const input of root.querySelectorAll('input[type="date"]')) enhanceDate(input);
  for (const input of root.querySelectorAll('input[type="time"]')) enhanceTime(input);
  for (const input of root.querySelectorAll('input[type="number"]')) enhanceNumber(input);
  if (root.matches?.('table.table')) labelTable(root);
  for (const table of root.querySelectorAll('table.table')) labelTable(table);
}

// Every screen is drawn with innerHTML, so new date/time/number fields are replaced, and new tables
// labelled for phones, as soon as they appear.
export function initPickers() {
  enhancePickers(document);
  new MutationObserver(records => {
    for (const r of records) {
      for (const n of r.addedNodes) if (n.nodeType === 1) enhancePickers(n.matches('input') ? n.parentNode : n);
    }
  }).observe(document.body, { childList: true, subtree: true });
}
