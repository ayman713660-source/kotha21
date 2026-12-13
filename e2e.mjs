/* End-to-end test: boots the real server on a temp database and drives it
   over HTTP + WebSocket exactly like mobile/desktop browsers do. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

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

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kotha21-test-'));
const server = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test',
    DATABASE_PATH: path.join(tmp, 'test.sqlite'),
    SESSION_SECRET: 'test-secret', ADMIN_EMAIL: 'admin@kotha21.test',
    SMTP_HOST: '', ALLOW_DEV_OTP: 'false', DATABASE_URL: '', EMAIL_PROVIDER: '', RESEND_API_KEY: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });

async function waitForServer() {
  for (let i = 0; i < 100; i += 1) {
    try { const r = await fetch(`${base}/api/health`); if (r.ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Server did not start.\n${serverLog}`);
}

function client() {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async call(method, url, body) {
      const res = await fetch(base + url, {
        method,
        headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';')[0];
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data };
    },
  };
}

function connectWs(c) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: c.cookie } });
    const queue = [];
    const waiters = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      const i = waiters.findIndex((w) => w.pred(msg));
      if (i >= 0) { const [w] = waiters.splice(i, 1); w.resolve(msg); } else queue.push(msg);
    });
    ws.on('error', reject);
    ws.on('open', () => resolve({
      ws,
      waitFor(pred, label, timeout = 5000) {
        const found = queue.findIndex(pred);
        if (found >= 0) return Promise.resolve(queue.splice(found, 1)[0]);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error(`Timed out waiting for ${label}`)), timeout);
          waiters.push({ pred, resolve: (m) => { clearTimeout(timer); res(m); } });
        });
      },
      send(obj) { ws.send(JSON.stringify(obj)); },
      close() { ws.close(); },
    }));
  });
}

async function signupAndVerify(c, { firstName, lastName, email, phone }) {
  const s = await c.call('POST', '/api/signup', {
    firstName, lastName, email, phone, password: 'password123', agree: true,
  });
  ok(s.status === 201 && /^\d{6}$/.test(s.data.devCode || ''), `${email} sign-up returns a 6-digit dev OTP`);
  const wrong = await c.call('POST', '/api/verify-otp', { email, code: s.data.devCode === '000000' ? '111111' : '000000' });
  ok(wrong.status === 400, `${email} wrong OTP is rejected`);
  const v = await c.call('POST', '/api/verify-otp', { email, code: s.data.devCode });
  ok(v.status === 200 && v.data.user.email === email, `${email} verifies and gets a session`);
  return v.data.user;
}

try {
  await waitForServer();
  console.log('Kotha21 end-to-end test');

  const anon = client();
  const config = await anon.call('GET', '/api/config');
  ok(config.data.devOtpMode === true, 'dev OTP mode is on when SMTP is not configured');
  ok(Array.isArray(config.data.iceServers) && config.data.iceServers.length > 0, 'ICE (STUN/TURN) config is served');

  // static UI + agreed wording + responsive layout rules
  const html = await (await fetch(`${base}/`)).text();
  ok(html.includes('From Sylhet to the whole country, talk with ease'), 'header tagline is present');
  ok(html.includes('I have read and agree to the'), 'consent checkbox wording is present');
  ok(html.includes('e.g. Kotha') && html.includes('e.g. Twenty One'), 'example name Kotha / Twenty One is present');
  ok(/For moderation and safety, an admin can view chats/.test(html), 'privacy policy discloses admin access in a plain sentence');
  const css = await (await fetch(`${base}/style.css`)).text();
  ok(css.includes('grid-template-columns:360px 1fr'), 'desktop two-pane layout rule exists');
  ok(css.includes('@media (max-width:760px)') && css.includes('body.chat-open .chat-pane'),
    'mobile one-pane layout rule exists (chat slides over list)');

  const admin = client(); const alice = client(); const bob = client();
  const adminUser = await signupAndVerify(admin, { firstName: 'Site', lastName: 'Admin', email: 'admin@kotha21.test', phone: '+1 555 0100' });
  ok(adminUser.role === 'admin', 'ADMIN_EMAIL account gets the admin role');
  const aliceUser = await signupAndVerify(alice, { firstName: 'Alice', lastName: 'Rahman', email: 'alice@kotha21.test', phone: '+880 1711-111111' });
  const bobUser = await signupAndVerify(bob, { firstName: 'Bob', lastName: 'Chowdhury', email: 'bob@kotha21.test', phone: '+44 20 7946 0000' });
  ok(aliceUser.role === 'user' && bobUser.role === 'user', 'normal accounts are not admins');

  const badLogin = await client().call('POST', '/api/login', { email: 'alice@kotha21.test', password: 'wrong-password' });
  ok(badLogin.status === 401, 'wrong password is rejected');

  // presence + real-time messaging between two different users
  const bobWs = await connectWs(bob);
  await bobWs.waitFor((m) => m.type === 'hello', 'bob hello');
  const aliceWs = await connectWs(alice);
  await aliceWs.waitFor((m) => m.type === 'hello', 'alice hello');
  const presence = await bobWs.waitFor((m) => m.type === 'presence' && m.userId === aliceUser.id && m.online, 'alice online presence');
  ok(presence.online === true, 'presence: Bob sees Alice come online');

  const sent = await alice.call('POST', '/api/messages', { receiverId: bobUser.id, body: 'Hello from my phone! 😊' });
  ok(sent.status === 201, 'Alice sends a message');
  const received = await bobWs.waitFor((m) => m.type === 'message', 'bob receives message');
  ok(received.message.body === 'Hello from my phone! 😊' && received.from.id === aliceUser.id,
    'Bob receives Alice\'s message in real time');
  const reply = await bob.call('POST', '/api/messages', { receiverId: aliceUser.id, body: 'Hello from my desktop!' });
  ok(reply.status === 201, 'Bob replies');
  const replyReceived = await aliceWs.waitFor((m) => m.type === 'message', 'alice receives reply');
  ok(replyReceived.message.body === 'Hello from my desktop!', 'Alice receives Bob\'s reply in real time');

  const history = await bob.call('GET', `/api/messages/${aliceUser.id}`);
  ok(history.data.messages.length === 2, 'conversation history is stored on the server');
  const readEvent = await aliceWs.waitFor((m) => m.type === 'read' && m.by === bobUser.id, 'read receipt');
  ok(!!readEvent, 'read receipt is delivered');

  const users = await alice.call('GET', '/api/users');
  const bobInList = users.data.users.find((u) => u.id === bobUser.id);
  ok(bobInList && bobInList.online === true, 'user list shows Bob online');

  // typing + call signaling (offer/answer/ICE/end relay)
  aliceWs.send({ type: 'typing', to: bobUser.id, typing: true });
  const typing = await bobWs.waitFor((m) => m.type === 'typing' && m.from === aliceUser.id, 'typing');
  ok(typing.typing === true, 'typing indicator is relayed');

  aliceWs.send({ type: 'call:offer', to: bobUser.id, kind: 'video', sdp: { type: 'offer', sdp: 'fake-offer' } });
  const offer = await bobWs.waitFor((m) => m.type === 'call:offer', 'call offer');
  ok(offer.kind === 'video' && offer.caller.id === aliceUser.id && !!offer.callId,
    'video call offer is relayed with caller info');
  bobWs.send({ type: 'call:answer', to: aliceUser.id, callId: offer.callId, sdp: { type: 'answer', sdp: 'fake-answer' } });
  const answer = await aliceWs.waitFor((m) => m.type === 'call:answer', 'call answer');
  ok(answer.callId === offer.callId, 'call answer is relayed');
  aliceWs.send({ type: 'call:ice', to: bobUser.id, callId: offer.callId, candidate: { candidate: 'candidate:1' } });
  const ice = await bobWs.waitFor((m) => m.type === 'call:ice', 'ICE candidate');
  ok(ice.candidate.candidate === 'candidate:1', 'ICE candidate is relayed');
  bobWs.send({ type: 'call:end', to: aliceUser.id, callId: offer.callId });
  await aliceWs.waitFor((m) => m.type === 'call:end', 'call end');
  ok(true, 'call end is relayed');
  const calls = await alice.call('GET', '/api/calls');
  ok(calls.data.calls.length === 1 && calls.data.calls[0].kind === 'video', 'call is recorded in call history');

  // status + profile picture
  const status = await alice.call('POST', '/api/status', { text: 'Assalamu alaikum from Sylhet!' });
  ok(status.status === 201, 'Alice posts a status');
  const statusEvent = await bobWs.waitFor((m) => m.type === 'status', 'status event');
  ok(statusEvent.status.text.includes('Sylhet'), 'status is pushed to other users in real time');
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  const avatar = await alice.call('POST', '/api/profile/avatar', { avatar: tinyPng });
  ok(avatar.status === 200 && avatar.data.user.avatar === tinyPng, 'profile picture upload works');

  // admin can view; non-admin cannot
  const overview = await admin.call('GET', '/api/admin/overview');
  ok(overview.status === 200 && overview.data.stats.users === 3, 'admin overview works');
  const convs = await admin.call('GET', '/api/admin/conversations');
  ok(convs.data.conversations.length === 1, 'admin sees the conversation list');
  const adminMsgs = await admin.call('GET', `/api/admin/conversations/${aliceUser.id}/${bobUser.id}`);
  ok(adminMsgs.data.messages.length === 2, 'admin can view all chats for moderation');
  for (const url of ['/api/admin/overview', '/api/admin/conversations', `/api/admin/conversations/${aliceUser.id}/${bobUser.id}`]) {
    const denied = await bob.call('GET', url);
    ok(denied.status === 403, `non-admin is blocked from ${url}`);
  }
  const deniedDisable = await bob.call('POST', `/api/admin/users/${aliceUser.id}/disable`, { disabled: true });
  ok(deniedDisable.status === 403, 'non-admin cannot disable users');

  // admin disable / enable
  const disable = await admin.call('POST', `/api/admin/users/${bobUser.id}/disable`, { disabled: true });
  ok(disable.status === 200, 'admin can disable a user');
  const disabledLogin = await client().call('POST', '/api/login', { email: 'bob@kotha21.test', password: 'password123' });
  ok(disabledLogin.status === 403, 'disabled user cannot log in');
  await admin.call('POST', `/api/admin/users/${bobUser.id}/disable`, { disabled: false });
  const relogin = await client().call('POST', '/api/login', { email: 'bob@kotha21.test', password: 'password123' });
  ok(relogin.status === 200, 're-enabled user can log in again');

  // OTP attempt limit
  const dave = client();
  const daveSignup = await dave.call('POST', '/api/signup', {
    firstName: 'Dave', lastName: 'Test', email: 'dave@kotha21.test',
    phone: '+1 555 0199', password: 'password123', agree: true,
  });
  const realCode = daveSignup.data.devCode;
  const wrongCode = realCode === '999999' ? '111111' : '999999';
  for (let i = 0; i < 5; i += 1) {
    await dave.call('POST', '/api/verify-otp', { email: 'dave@kotha21.test', code: wrongCode });
  }
  const afterLimit = await dave.call('POST', '/api/verify-otp', { email: 'dave@kotha21.test', code: realCode });
  ok(afterLimit.status === 429, 'OTP is locked after 5 wrong attempts');

  // presence goes offline
  aliceWs.close();
  const offline = await bobWs.waitFor((m) => m.type === 'presence' && m.userId === aliceUser.id && !m.online, 'alice offline', 8000).catch(() => null);
  // Bob's socket may have been closed by the disable step; reconnect if needed.
  if (!offline) {
    const bob2 = client();
    await bob2.call('POST', '/api/login', { email: 'bob@kotha21.test', password: 'password123' });
    const bob2Ws = await connectWs(bob2);
    const alice2 = client();
    await alice2.call('POST', '/api/login', { email: 'alice@kotha21.test', password: 'password123' });
    const alice2Ws = await connectWs(alice2);
    await bob2Ws.waitFor((m) => m.type === 'presence' && m.userId === aliceUser.id && m.online, 'alice back online');
    alice2Ws.close();
    const off2 = await bob2Ws.waitFor((m) => m.type === 'presence' && m.userId === aliceUser.id && !m.online, 'alice offline again');
    ok(off2.online === false && !!off2.lastSeen, 'presence: offline + last seen is broadcast');
    bob2Ws.close();
  } else {
    ok(offline.online === false && !!offline.lastSeen, 'presence: offline + last seen is broadcast');
  }
  bobWs.close();

  console.log(`\nAll ${passed} checks passed.`);
} finally {
  server.kill('SIGTERM');
  fs.rmSync(tmp, { recursive: true, force: true });
}
