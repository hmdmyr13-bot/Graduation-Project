// Starts ICRS locally: node server.js [--reset] [--open]
//   --reset  delete the database and rebuild it from the data files
//   --open   open the app in the default browser once the server is up
import { exec } from 'node:child_process';
import { openDb, deleteDb, DEFAULT_DB } from './src/db.js';
import { seed, DEMO_ACCOUNTS } from './src/seed.js';
import { createApp } from './src/app.js';

const args = process.argv.slice(2);
const file = process.env.ICRS_DB || DEFAULT_DB;
const host = process.env.HOST || '127.0.0.1';
let port = Number(process.env.PORT) || 3000;

if (args.includes('--reset')) deleteDb(file);
const db = openDb(file);
if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0) seed(db);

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
  console.log('  Demo accounts:');
  for (const a of DEMO_ACCOUNTS) console.log(`    ${a.role.padEnd(10)} ${a.username.padEnd(12)} ${a.password}`);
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
