import crypto from 'node:crypto';

const SESSION_HOURS = 12;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const [alg, saltHex, hashHex] = String(stored).split('$');
  if (alg !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

// People sign in with their university email (or, for the administrator and older accounts, a username).
export function login(db, username, password) {
  const id = String(username).trim();
  const user = db.prepare('SELECT * FROM users WHERE username = ? OR lower(email) = lower(?) ORDER BY username = ? DESC LIMIT 1')
    .get(id, id, id);
  return user && verifyPassword(password, user.password_hash) ? user : null;
}

export function createSession(db, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)')
    .run(token, userId, Date.now() + SESSION_HOURS * 3600 * 1000);
  return token;
}

export function userForToken(db, token) {
  return db.prepare(`
    SELECT u.id, u.username, u.name, u.role, u.email
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ? AND s.expires_at > ?`).get(token, Date.now()) || null;
}

export function destroySession(db, token) {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

export const SESSION_SECONDS = SESSION_HOURS * 3600;
