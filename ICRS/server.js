// Starts ICRS locally: node server.js [--reset] [--open]
//   --reset  delete the database and rebuild it from the data files
//   --open   open the app in the default browser once the server is up
import { exec } from 'node:child_process';
import { openDb, deleteDb, DEFAULT_DB } from './src/db.js';
import { seed, ensureAdminAccount, lockDefaultPasswords, ADMIN } from './src/seed.js';
import { mailConfig } from './src/mail.js';
import { createApp } from './src/app.js';

const args = process.argv.slice(2);
const file = process.env.ICRS_DB || DEFAULT_DB;
const host = process.env.HOST || '127.0.0.1';
let port = Number(process.env.PORT) || 3000;

if (args.includes('--reset')) deleteDb(file);
const db = openDb(file);
if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0) seed(db);
if (ensureAdminAccount(db)) console.log(`  [accounts] the administrator now signs in as ${ADMIN.username}`);
const locked = lockDefaultPasswords(db);
if (locked) console.log(`  [accounts] ${locked} demo accounts with the public password 123456 can no longer sign in`);

const server = createApp(db);
server.on('error', err => {
  if (err.code === 'EADDRINUSE' && port < 3010) {
    port++;
    server.listen(port, host);
  } else {
    console.error(err.message);
    process.exit(1);
  }
});

server.on('listening', () => {
  const url = `http://localhost:${port}`;
  console.log(`\n  ICRS - Intelligent Classroom Reservation System`);
  console.log(`  Running at ${url}\n`);
  console.log(`  Administrator: ${ADMIN.username}`);
  const mail = mailConfig();
  console.log(mail.enabled
    ? `  Verification emails: sent from ${mail.from} via ${mail.host}`
    : `  Verification emails: not set up, codes are printed in this window (to send them by email, see mail.example.json)`);
  console.log('\n  Press Ctrl+C to stop.\n');
  if (args.includes('--open')) {
    const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
    exec(cmd);
  }
});

server.listen(port, host);

const shutdown = () => {
  server.close();
  db.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
