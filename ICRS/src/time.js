// Dates are 'YYYY-MM-DD' and times are 'HH:MM' strings in local time, so they compare
// correctly as plain strings.

const pad = n => String(n).padStart(2, '0');

export const WEEKEND = [5, 6]; // Friday, Saturday

export function isDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

export const isTime = s => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);

export const toMin = t => {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
};

export const fromMin = m => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

export const dateStr = dt => `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;

export const today = () => dateStr(new Date());

export const nowTime = () => {
  const d = new Date();
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export function addDays(s, n) {
  const [y, m, d] = s.split('-').map(Number);
  return dateStr(new Date(y, m - 1, d + n));
}

export function dayOfWeek(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d).getDay();
}

export const overlaps = (s1, e1, s2, e2) => s1 < e2 && s2 < e1;
