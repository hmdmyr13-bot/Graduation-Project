// Outgoing email for verification codes, with a small SMTP client built on Node's net/tls (no packages).
// Settings come from mail.json next to package.json (kept out of git, see mail.example.json) or from
// ICRS_SMTP_* environment variables. Without a password, nothing is sent: the message is printed in the
// server window instead, so sign-up can still be tried out.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { ROOT } from './db.js';

export const SENDER = 'ICRS1@outlook.sa';
const CONFIG_FILE = path.join(ROOT, 'mail.json');
export const outbox = []; // messages that were printed instead of sent (the tests read the codes here)

export function mailConfig() {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    // no mail.json: printing mode unless the environment says otherwise
  }
  const env = process.env;
  const port = Number(env.ICRS_SMTP_PORT || file.port || 587);
  const cfg = {
    host: env.ICRS_SMTP_HOST || file.host || 'smtp-mail.outlook.com',
    port,
    security: env.ICRS_SMTP_SECURITY || file.security || (port === 465 ? 'tls' : 'starttls'), // tls | starttls | none
    user: env.ICRS_SMTP_USER || file.user || SENDER,
    pass: env.ICRS_SMTP_PASS || file.pass || '',
    from: env.ICRS_SMTP_FROM || file.from || SENDER,
  };
  const mode = env.ICRS_MAIL; // 'test': keep messages in memory only; 'console': always print
  const switchedOn = file.enabled !== false; // "enabled": false in mail.json keeps the settings but prints instead
  return { ...cfg, enabled: !!cfg.pass && switchedOn && mode !== 'test' && mode !== 'console', quiet: mode === 'test' };
}

export async function sendMail({ to, subject, text }) {
  const cfg = mailConfig();
  if (!cfg.enabled) {
    outbox.push({ to, subject, text });
    if (outbox.length > 50) outbox.shift();
    if (!cfg.quiet) console.log(`\n  [email not set up: printed here instead of sent]\n  To: ${to}\n  ${subject}\n  ${text.split('\n').join('\n  ')}\n`);
    return { delivery: 'console', from: cfg.from };
  }
  await smtpSend(cfg, { to, subject, text });
  return { delivery: 'email', from: cfg.from };
}

// ---- SMTP ----------------------------------------------------------------------------------
const b64 = s => Buffer.from(s, 'utf8').toString('base64');

function message(from, to, subject, text) {
  return [
    `From: ICRS <${from}>`,
    `To: <${to}>`,
    `Subject: =?UTF-8?B?${b64(subject)}?=`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${crypto.randomUUID()}@${from.split('@')[1] || 'icrs.local'}>`, // the sender's domain: filters distrust made-up ones
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64(text).match(/.{1,76}/g).join('\r\n'),
  ].join('\r\n');
}

// Reads SMTP replies ("250-..." lines up to "250 ..."), one at a time.
function replies(socket) {
  let buffer = '';
  let lines = [];
  const ready = [];
  const waiting = [];
  let failure = null;
  const onData = chunk => {
    buffer += chunk.toString('utf8');
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i).replace(/\r$/, '');
      buffer = buffer.slice(i + 1);
      lines.push(line);
      if (/^\d{3}(?: |$)/.test(line)) {
        const reply = { code: Number(line.slice(0, 3)), text: lines.join('\n') };
        lines = [];
        const w = waiting.shift();
        if (w) w.resolve(reply);
        else ready.push(reply);
      }
    }
  };
  const onEnd = err => {
    failure = err instanceof Error ? err : new Error('smtp: connection closed');
    while (waiting.length) waiting.shift().reject(failure);
  };
  socket.on('data', onData);
  socket.on('error', onEnd);
  socket.on('close', onEnd);
  return {
    next: () => (ready.length ? Promise.resolve(ready.shift())
      : failure ? Promise.reject(failure)
        : new Promise((resolve, reject) => waiting.push({ resolve, reject }))),
    detach: () => {
      socket.off('data', onData);
      socket.off('error', onEnd);
      socket.off('close', onEnd);
    },
  };
}

const opened = (socket, event) => new Promise((resolve, reject) => {
  socket.once(event, () => resolve(socket));
  socket.once('error', reject);
});

export async function smtpSend(cfg, { to, subject, text }) {
  let socket = cfg.security === 'tls'
    ? await opened(tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host }), 'secureConnect')
    : await opened(net.connect({ host: cfg.host, port: cfg.port }), 'connect');
  socket.setTimeout(20000, () => socket.destroy(new Error('smtp: timed out')));
  let reader = replies(socket);
  const expect = async codes => {
    const r = await reader.next();
    if (!codes.includes(r.code)) throw new Error(`smtp ${r.code}: ${r.text.split('\n').pop()}`);
    return r;
  };
  const send = (line, codes) => {
    socket.write(`${line}\r\n`);
    return expect(codes);
  };
  try {
    await expect([220]);
    let hello = await send('EHLO icrs.local', [250]);
    if (cfg.security === 'starttls') {
      if (!/STARTTLS/i.test(hello.text)) throw new Error('smtp: the server does not offer STARTTLS');
      await send('STARTTLS', [220]);
      reader.detach();
      socket = await opened(tls.connect({ socket, servername: cfg.host }), 'secureConnect');
      reader = replies(socket);
      hello = await send('EHLO icrs.local', [250]);
    }
    await send('AUTH LOGIN', [334]);
    await send(b64(cfg.user), [334]);
    await send(b64(cfg.pass), [235]);
    await send(`MAIL FROM:<${cfg.from}>`, [250]);
    await send(`RCPT TO:<${to}>`, [250, 251]);
    await send('DATA', [354]);
    await send(`${message(cfg.from, to, subject, text)}\r\n.`, [250]);
    socket.write('QUIT\r\n');
  } finally {
    socket.end();
  }
}
