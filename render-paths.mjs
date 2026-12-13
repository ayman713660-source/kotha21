/* Render free-tier paths: external Postgres dialect, HTTPS email API
   (Resend) instead of blocked SMTP ports, and media stored in the DB.
   Postgres is exercised through pg-mem (in-memory Postgres emulation)
   via the same pool interface the real `pg` driver provides; set
   TEST_DATABASE_URL to also run the flow against a real Postgres. */
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { createDatabase, toPgPlaceholders } = require('../lib/db');
const { createEmailSender } = require('../lib/email');
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
function ok(cond, label) {
  if (!cond) throw new Error(`FAILED: ${label}`);
  passed += 1;
  console.log(`  ✓ ${label}`);
}
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

console.log('Kotha21 Render free-tier paths test');

// ---------- placeholder translation ----------
ok(toPgPlaceholders('SELECT * FROM users WHERE id = ? AND email = ?') ===
   'SELECT * FROM users WHERE id = $1 AND email = $2',
   '"?" placeholders translate to Postgres $1/$2');

// ---------- Postgres dialect via pg-mem ----------
{
  const { newDb } = require('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  const db = createDatabase({ pool: new Pool() });
  ok(db.kind === 'postgres', 'injected pool selects the Postgres path');
  await db.ready;

  const avatar = 'data:image/png;base64,iVBORw0KGgo=';
  const aliceId = await db.insert(
    'INSERT INTO users (first_name, last_name, email, phone, password_hash, avatar, verified, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
    ['Alice', 'Rahman', 'alice@pg.test', '+880 1', 'scrypt:x:y', avatar, Date.now()]);
  const bobId = await db.insert(
    'INSERT INTO users (first_name, last_name, email, phone, password_hash, verified, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)',
    ['Bob', 'Chowdhury', 'bob@pg.test', '+44 2', 'scrypt:x:y', Date.now()]);
  ok(Number.isInteger(aliceId) && bobId > aliceId, 'Postgres INSERT ... RETURNING id works');

  const alice = await db.one('SELECT * FROM users WHERE id = ?', [aliceId]);
  ok(alice.avatar === avatar, 'profile picture data-URL round-trips through Postgres (no local disk)');
  ok(typeof alice.created_at === 'number' && alice.verified === 1,
    'BIGINT timestamps / 0-1 flags come back as numbers');

  await db.insert('INSERT INTO messages (sender_id, receiver_id, body, created_at) VALUES (?, ?, ?, ?)',
    [aliceId, bobId, 'Hello from Postgres', Date.now()]);
  await db.insert('INSERT INTO messages (sender_id, receiver_id, body, created_at) VALUES (?, ?, ?, ?)',
    [bobId, aliceId, 'Reply', Date.now()]);

  const convs = await db.all(`
    SELECT CASE WHEN sender_id < receiver_id THEN sender_id ELSE receiver_id END AS a,
           CASE WHEN sender_id < receiver_id THEN receiver_id ELSE sender_id END AS b,
           COUNT(*) AS count, MAX(created_at) AS last_at
    FROM messages
    GROUP BY CASE WHEN sender_id < receiver_id THEN sender_id ELSE receiver_id END,
             CASE WHEN sender_id < receiver_id THEN receiver_id ELSE sender_id END
    ORDER BY last_at DESC LIMIT 200`);
  ok(convs.length === 1 && convs[0].count === 2 && typeof convs[0].last_at === 'number',
    'admin conversation grouping query works in Postgres dialect');

  const [userCount, messageCount, callCount] = await Promise.all([
    db.one('SELECT COUNT(*) AS users FROM users'),
    db.one('SELECT COUNT(*) AS messages FROM messages'),
    db.one('SELECT COUNT(*) AS calls FROM calls'),
  ]);
  const counts = { users: userCount.users, messages: messageCount.messages, calls: callCount.calls };
  ok(counts.users === 2 && counts.messages === 2 && counts.calls === 0,
    'admin COUNT(*) stats are numbers, not strings');

  const unread = await db.all(
    'SELECT sender_id, COUNT(*) AS c FROM messages WHERE receiver_id = ? AND read_at IS NULL GROUP BY sender_id',
    [bobId]);
  ok(unread.length === 1 && unread[0].c === 1, 'unread-count query works in Postgres dialect');

  await db.run('UPDATE users SET disabled = ? WHERE id = ?', [1, bobId]);
  const bob = await db.one('SELECT * FROM users WHERE id = ?', [bobId]);
  ok(bob.disabled === 1, 'admin disable update works in Postgres dialect');
  await db.close();
}

// ---------- Resend HTTPS email API (mock fetch) ----------
{
  let captured = null;
  const sender = createEmailSender({
    env: { EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_test_key', MAIL_FROM: 'no-reply@kotha21.example', NODE_ENV: 'production' },
    fetchImpl: async (url, opts) => {
      captured = { url, opts };
      return { ok: true, status: 200, text: async () => '{"id":"1"}' };
    },
  });
  ok(sender.provider === 'resend' && sender.devMode === false, 'Resend provider selected, dev mode off');
  const result = await sender.sendOtpEmail({ first_name: 'Kotha', email: 'user@example.com' }, '123456');
  const body = JSON.parse(captured.opts.body);
  ok(captured.url === 'https://api.resend.com/emails', 'OTP email posts to the Resend HTTPS API (no SMTP ports)');
  ok(captured.opts.headers.Authorization === 'Bearer re_test_key', 'Resend API key is sent as Bearer token');
  ok(body.from === 'Kotha21 <no-reply@kotha21.example>', 'sender name is Kotha21');
  ok(body.subject === 'Kotha21 — Verify your email' && body.text.includes('123456') && body.to[0] === 'user@example.com',
    'subject, recipient and 6-digit code are correct');

  const failing = createEmailSender({
    env: { RESEND_API_KEY: 're_bad', NODE_ENV: 'production' },
    fetchImpl: async () => ({ ok: false, status: 401, text: async () => '{"message":"invalid api key"}' }),
  });
  ok(failing.provider === 'resend', 'RESEND_API_KEY alone auto-selects Resend');
  let threw = false;
  try { await failing.sendOtpEmail({ first_name: 'Kotha', email: 'u@e.com' }, '123456'); } catch { threw = true; }
  ok(threw, 'Resend API failure surfaces as an error (signup returns 502, no silent loss)');
}

// ---------- Brevo HTTPS email API (mock fetch) ----------
{
  let captured = null;
  const sender = createEmailSender({
    env: { BREVO_API_KEY: 'xkeysib-test', MAIL_FROM: 'owner@gmail.example', NODE_ENV: 'production' },
    fetchImpl: async (url, opts) => {
      captured = { url, opts };
      return { ok: true, status: 201, text: async () => '{"messageId":"1"}' };
    },
  });
  ok(sender.provider === 'brevo', 'BREVO_API_KEY alone auto-selects Brevo');
  await sender.sendOtpEmail({ first_name: 'Kotha', email: 'friend@example.com' }, '654321');
  const body = JSON.parse(captured.opts.body);
  ok(captured.url === 'https://api.brevo.com/v3/smtp/email' && captured.opts.headers['api-key'] === 'xkeysib-test',
    'OTP email posts to the Brevo HTTPS API with api-key header');
  ok(body.sender.name === 'Kotha21' && body.sender.email === 'owner@gmail.example' &&
     body.to[0].email === 'friend@example.com' && body.textContent.includes('654321'),
    'Brevo sender/recipient/code are correct (verified sender can mail real people)');
}

// ---------- dev-mode guard ----------
{
  const prod = createEmailSender({ env: { NODE_ENV: 'production' } });
  ok(prod.provider === 'dev' && prod.devMode === false,
    'production without an email provider does NOT expose dev OTP codes');
  const local = createEmailSender({ env: { NODE_ENV: 'development' } });
  ok(local.devMode === true, 'local development still gets dev OTP mode');
}

// ---------- live server: signup OTP delivered via mocked Resend ----------
{
  const emails = [];
  const mockResend = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      emails.push({ auth: req.headers.authorization, body: JSON.parse(raw || '{}') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"id":"mock-1"}');
    });
  });
  const mockPort = await freePort();
  await new Promise((r) => mockResend.listen(mockPort, '127.0.0.1', r));

  const port = await freePort();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kotha21-render-test-'));
  const server = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'production',
      DATABASE_URL: '', DATABASE_PATH: path.join(tmp, 'test.sqlite'),
      SESSION_SECRET: 'test-secret', ADMIN_EMAIL: 'admin@kotha21.test',
      EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_mock_key',
      RESEND_API_URL: `http://127.0.0.1:${mockPort}/emails`,
      MAIL_FROM: 'onboarding@resend.dev', SMTP_HOST: '', ALLOW_DEV_OTP: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  try {
    let health = null;
    for (let i = 0; i < 100 && !health; i += 1) {
      try { const r = await fetch(`${base}/api/health`); if (r.ok) health = await r.json(); } catch { /* retry */ }
      if (!health) await new Promise((r) => setTimeout(r, 100));
    }
    if (!health) throw new Error(`Server did not start.\n${log}`);
    ok(health.email === 'resend' && health.database === 'sqlite',
      'health endpoint reports email provider + database kind');

    const signup = await fetch(`${base}/api/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        firstName: 'Kotha', lastName: 'Twenty One', email: 'new@kotha21.test',
        phone: '+880 1711-222222', password: 'password123', agree: true,
      }),
    });
    const signupData = await signup.json();
    ok(signup.status === 201 && !signupData.devCode,
      'production signup succeeds without leaking the OTP code');
    ok(emails.length === 1 && emails[0].auth === 'Bearer re_mock_key',
      'OTP email was delivered through the HTTPS API');
    const code = (emails[0].body.text.match(/\b(\d{6})\b/) || [])[1];
    ok(!!code, 'delivered email contains a 6-digit numeric code');

    const verify = await fetch(`${base}/api/verify-otp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'new@kotha21.test', code }),
    });
    const verifyData = await verify.json();
    ok(verify.status === 200 && verifyData.user.email === 'new@kotha21.test',
      'code from the HTTPS-delivered email verifies the account');
  } finally {
    server.kill('SIGTERM');
    mockResend.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- optional: real Postgres ----------
if (process.env.TEST_DATABASE_URL) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test',
      DATABASE_URL: process.env.TEST_DATABASE_URL,
      SESSION_SECRET: 'test-secret', ADMIN_EMAIL: 'admin@kotha21.test',
      EMAIL_PROVIDER: '', RESEND_API_KEY: '', SMTP_HOST: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
  try {
    let health = null;
    for (let i = 0; i < 100 && !health; i += 1) {
      try { const r = await fetch(`${base}/api/health`); if (r.ok) health = await r.json(); } catch { /* retry */ }
      if (!health) await new Promise((r) => setTimeout(r, 100));
    }
    if (!health) throw new Error(`Postgres server did not start.\n${log}`);
    ok(health.database === 'postgres', 'real Postgres: health reports postgres');
    const email = `pg-${Date.now()}@kotha21.test`;
    const signup = await fetch(`${base}/api/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        firstName: 'Pg', lastName: 'Test', email,
        phone: '+1 555 0100', password: 'password123', agree: true,
      }),
    });
    const data = await signup.json();
    ok(signup.status === 201 && /^\d{6}$/.test(data.devCode || ''), 'real Postgres: sign-up works');
    const verify = await fetch(`${base}/api/verify-otp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, code: data.devCode }),
    });
    ok(verify.status === 200, 'real Postgres: OTP verify + session works');
  } finally {
    server.kill('SIGTERM');
  }
} else {
  console.log('  (skipped real-Postgres flow: set TEST_DATABASE_URL to run it)');
}

console.log(`\nAll ${passed} Render-path checks passed.`);
