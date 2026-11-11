// Protection against guessing passwords. The site is reachable from the internet, so wrong passwords are
// counted and sign-in is paused for a while after too many:
//   - 5 wrong passwords for one account from one address: that account is paused there for 15 minutes;
//   - 100 wrong passwords from one address (any accounts): that address is paused for 15 minutes.
// The second limit is high on purpose: a whole campus can share one public address.
// Counts are kept in memory (a restart clears them).
import { HttpError } from './http.js';

export const LOGIN_LIMITS = { perAccount: 5, perAddress: 100, minutes: 15 };

// The visitor's address. Behind the Cloudflare tunnel every request arrives from this computer, and
// Cloudflare puts the real address in CF-Connecting-IP; the header is only trusted on such local requests.
export function clientIp(req) {
  const remote = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  const local = remote === '127.0.0.1' || remote === '::1';
  const forwarded = req.headers['cf-connecting-ip'];
  return local && typeof forwarded === 'string' && forwarded.trim() ? forwarded.trim() : remote || 'unknown';
}

export const accountKey = s => String(s ?? '').replace(/[٠-٩۰-۹]/g, d => String(d.charCodeAt(0) & 0xf)).trim().toLowerCase();

export function createLoginGuard(limits = LOGIN_LIMITS) {
  const windowMs = limits.minutes * 60 * 1000;
  const entries = new Map(); // key → { count, first, until }

  const live = key => {
    const e = entries.get(key);
    if (!e) return null;
    const now = Date.now();
    if (e.until ? e.until <= now : now - e.first > windowMs) {
      entries.delete(key);
      return null;
    }
    return e;
  };
  const keys = (account, ip) => ({ one: `a:${accountKey(account)}|${ip}`, all: `ip:${ip}` });
  const pausedFor = e => Math.max(1, Math.ceil((e.until - Date.now()) / 60000));

  return {
    // Throws 429 while this account (from this address) or this address is paused.
    check(account, ip) {
      const k = keys(account, ip);
      for (const key of [k.one, k.all]) {
        const e = live(key);
        if (e?.until) throw new HttpError(429, 'too_many_attempts', { minutes: pausedFor(e) });
      }
    },
    // Counts a wrong password; returns how many tries are left for this account from this address.
    fail(account, ip) {
      const k = keys(account, ip);
      let left = limits.perAccount;
      for (const [key, max] of [[k.one, limits.perAccount], [k.all, limits.perAddress]]) {
        const e = live(key) || { count: 0, first: Date.now(), until: 0 };
        e.count++;
        if (e.count >= max) e.until = Date.now() + windowMs;
        entries.set(key, e);
        if (key === k.one) left = Math.max(0, max - e.count);
      }
      if (entries.size > 20000) for (const key of entries.keys()) live(key); // drop old entries
      return left;
    },
    // A right password clears the count for that account from that address.
    success(account, ip) {
      entries.delete(keys(account, ip).one);
    },
  };
}
