'use strict';
/*
 * Kotha21 — real multi-user chat server.
 * Node.js + WebSocket (ws). Database: external Postgres when DATABASE_URL
 * is set (required on Render free tier — no persistent disk there),
 * otherwise a local SQLite file for development. OTP email: HTTPS email
 * API (Resend) or SMTP — SMTP ports are blocked on Render free services.
 * Accounts, email OTP, real-time messaging, presence, status,
 * WebRTC call signaling, and a server-side gated admin panel.
 * Profile pictures are stored as small data-URL text in the database,
 * so nothing depends on local disk in production.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
// Works both with the normal lib/ + public/ folders and with all files
// uploaded flat into the repository root (db.js, email.js, index.html...).
function requireEither(folderPath, flatPath) {
  try { return require(folderPath); } catch (e) {
    if (e && e.code === 'MODULE_NOT_FOUND') return require(flatPath);
    throw e;
  }
}
const { createDatabase } = requireEither('./lib/db', './db');
const { createEmailSender } = requireEither('./lib/email', './email');
const { WebSocketServer } = require('ws');

// ---------- tiny .env loader (no dependency) ----------
(function loadEnv() {
  const file = path.join(__dirname, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
})();

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const SESSION_SECRET = process.env.SESSION_SECRET || 'dev-only-change-me';
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const NODE_ENV = process.env.NODE_ENV || 'development';
const emailSender = createEmailSender();
const DEV_OTP_MODE = emailSender.devMode;
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

if (NODE_ENV === 'production' && SESSION_SECRET === 'dev-only-change-me') {
  console.warn('[kotha21] WARNING: set a strong SESSION_SECRET in production.');
}
if (NODE_ENV === 'production' && !process.env.DATABASE_URL) {
  console.warn('[kotha21] WARNING: DATABASE_URL is not set, so data is stored in a local SQLite file. On hosts without a persistent disk (Render free tier) all accounts/messages will be LOST on restart. Set DATABASE_URL to an external Postgres database.');
}

const db = createDatabase({
  databaseUrl: process.env.DATABASE_URL || '',
  databasePath: process.env.DATABASE_PATH || '',
  rootDir: __dirname,
});
const dbReady = db.ready.catch((err) => {
  console.error('[kotha21] Database connection failed:', err.message);
  throw err;
});

// ---------- helpers ----------
const now = () => Date.now();
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const hmac = (s) => crypto.createHmac('sha256', SESSION_SECRET).update(String(s)).digest('hex');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  const parts = String(stored || '').split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const hash = crypto.scryptSync(password, parts[1], 64);
  const expected = Buffer.from(parts[2], 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}

function publicUser(u, onlineIds) {
  if (!u) return null;
  return {
    id: u.id,
    firstName: u.first_name,
    lastName: u.last_name,
    name: `${u.first_name} ${u.last_name}`.trim(),
    email: u.email,
    phone: u.phone,
    role: u.role,
    avatar: u.avatar || null,
    online: onlineIds ? onlineIds.has(u.id) : false,
    lastSeen: u.last_seen || null,
    disabled: !!u.disabled,
    createdAt: u.created_at,
  };
}
const getUserById = (id) => db.one('SELECT * FROM users WHERE id = ?', [id]);
const getUserByEmail = (email) => db.one('SELECT * FROM users WHERE email = ?', [email]);

async function maybePromoteAdmin(user) {
  if (ADMIN_EMAIL && user.email === ADMIN_EMAIL && user.role !== 'admin') {
    await db.run("UPDATE users SET role = 'admin' WHERE id = ?", [user.id]);
    user.role = 'admin';
  }
  return user;
}

// ---------- email ----------
// Delivery lives in lib/email.js: Resend HTTPS API (works on Render free,
// where SMTP ports are blocked), SMTP, or local dev mode.
const sendOtpEmail = (user, code) => emailSender.sendOtpEmail(user, code);

async function issueOtp(user) {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await db.run('DELETE FROM otps WHERE user_id = ?', [user.id]);
  await db.run('INSERT INTO otps (user_id, code_hash, expires_at, attempts, created_at) VALUES (?, ?, ?, 0, ?)',
    [user.id, hmac(`${user.id}:${code}`), now() + OTP_TTL_MS, now()]);
  const result = await sendOtpEmail(user, code);
  return result.dev && DEV_OTP_MODE ? code : null;
}

// ---------- HTTP plumbing ----------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(Object.assign(new Error('Body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
async function sessionUser(req) {
  const token = parseCookies(req).kotha21_session;
  if (!token) return null;
  const row = await db.one('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?', [sha256(token)]);
  if (!row || row.expires_at < now()) return null;
  const user = await getUserById(row.user_id);
  if (!user || user.disabled || !user.verified) return null;
  return maybePromoteAdmin(user);
}
async function createSession(res, req, user) {
  const token = crypto.randomBytes(32).toString('hex');
  await db.run('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
    [sha256(token), user.id, now() + SESSION_TTL_MS, now()]);
  const secure = process.env.COOKIE_SECURE === 'true' ||
    (process.env.TRUST_PROXY === 'true' && req.headers['x-forwarded-proto'] === 'https');
  res.setHeader('Set-Cookie',
    `kotha21_session=${token}; HttpOnly; Path=/; Max-Age=${SESSION_TTL_MS / 1000}; SameSite=Lax${secure ? '; Secure' : ''}`);
}
function clearSession(res) {
  res.setHeader('Set-Cookie', 'kotha21_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
}

// simple per-IP rate limit for auth endpoints
const rateBuckets = new Map();
function rateLimited(req, key, max, windowMs) {
  const ip = (process.env.TRUST_PROXY === 'true' && req.headers['x-forwarded-for'])
    ? String(req.headers['x-forwarded-for']).split(',')[0].trim()
    : req.socket.remoteAddress || 'unknown';
  const id = `${key}:${ip}`;
  const t = now();
  const bucket = (rateBuckets.get(id) || []).filter((x) => t - x < windowMs);
  bucket.push(t);
  rateBuckets.set(id, bucket);
  return bucket.length > max;
}

// ---------- presence / realtime ----------
const socketsByUser = new Map(); // userId -> Set<ws>
const onlineIds = () => new Set(socketsByUser.keys());
function sendToUser(userId, obj) {
  const set = socketsByUser.get(userId);
  if (!set) return false;
  const raw = JSON.stringify(obj);
  let delivered = false;
  for (const ws of set) if (ws.readyState === 1) { ws.send(raw); delivered = true; }
  return delivered;
}
function broadcast(obj, exceptUserId = null) {
  for (const userId of socketsByUser.keys()) {
    if (userId !== exceptUserId) sendToUser(userId, obj);
  }
}

function iceServers() {
  const servers = [];
  const stun = (process.env.STUN_URLS || 'stun:stun.l.google.com:19302').split(',').map((s) => s.trim()).filter(Boolean);
  if (stun.length) servers.push({ urls: stun });
  const turnUrls = (process.env.TURN_URLS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (turnUrls.length) {
    servers.push({
      urls: turnUrls,
      username: process.env.TURN_USERNAME || undefined,
      credential: process.env.TURN_CREDENTIAL || undefined,
    });
  }
  return servers;
}

// ---------- validation ----------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^[+()\-.\s\d]{6,20}$/;
function cleanStr(v, max) { return typeof v === 'string' ? v.trim().slice(0, max) : ''; }

// ---------- API ----------
async function handleApi(req, res, url) {
  await dbReady;
  const method = req.method;
  const pathname = url.pathname;

  if (pathname === '/api/config' && method === 'GET') {
    return sendJson(res, 200, { iceServers: iceServers(), devOtpMode: DEV_OTP_MODE });
  }
  if (pathname === '/api/health' && method === 'GET') {
    await dbReady;
    return sendJson(res, 200, { ok: true, online: socketsByUser.size, database: db.kind, email: emailSender.provider });
  }

  if (pathname === '/api/signup' && method === 'POST') {
    if (rateLimited(req, 'signup', 10, 15 * 60 * 1000)) return sendJson(res, 429, { error: 'Too many attempts. Try again later.' });
    const b = await readBody(req);
    const firstName = cleanStr(b.firstName, 60);
    const lastName = cleanStr(b.lastName, 60);
    const email = cleanStr(b.email, 254).toLowerCase();
    const phone = cleanStr(b.phone, 24);
    const password = typeof b.password === 'string' ? b.password : '';
    if (!firstName || !lastName) return sendJson(res, 400, { error: 'First name and last name are required.' });
    if (!EMAIL_RE.test(email)) return sendJson(res, 400, { error: 'Enter a valid email address.' });
    if (!PHONE_RE.test(phone)) return sendJson(res, 400, { error: 'Enter a valid phone number.' });
    if (password.length < 8) return sendJson(res, 400, { error: 'Password must be at least 8 characters.' });
    if (b.agree !== true) return sendJson(res, 400, { error: 'Please agree to the Privacy Policy and Terms.' });

    let user = await getUserByEmail(email);
    if (user && user.verified) return sendJson(res, 409, { error: 'An account with this email already exists. Please log in.' });
    if (user) {
      // unverified account: update details and re-issue a code
      await db.run('UPDATE users SET first_name=?, last_name=?, phone=?, password_hash=? WHERE id=?',
        [firstName, lastName, phone, hashPassword(password), user.id]);
      user = await getUserById(user.id);
    } else {
      const newId = await db.insert(
        'INSERT INTO users (first_name, last_name, email, phone, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [firstName, lastName, email, phone, hashPassword(password), now()]);
      user = await getUserById(newId);
    }
    try {
      const devCode = await issueOtp(user);
      return sendJson(res, 201, { ok: true, email, devCode: devCode || undefined });
    } catch (err) {
      console.error('[kotha21] Failed to send OTP email:', err.message);
      return sendJson(res, 502, { error: 'Could not send the verification email. Check the server email settings.' });
    }
  }

  if (pathname === '/api/resend-otp' && method === 'POST') {
    if (rateLimited(req, 'resend', 5, 15 * 60 * 1000)) return sendJson(res, 429, { error: 'Too many attempts. Try again later.' });
    const b = await readBody(req);
    const email = cleanStr(b.email, 254).toLowerCase();
    const user = await getUserByEmail(email);
    if (!user || user.verified) return sendJson(res, 200, { ok: true }); // do not reveal account state
    const last = await db.one('SELECT created_at FROM otps WHERE user_id = ? ORDER BY id DESC', [user.id]);
    if (last && now() - last.created_at < 60 * 1000) {
      return sendJson(res, 429, { error: 'Please wait a minute before asking for a new code.' });
    }
    try {
      const devCode = await issueOtp(user);
      return sendJson(res, 200, { ok: true, devCode: devCode || undefined });
    } catch (err) {
      console.error('[kotha21] Failed to send OTP email:', err.message);
      return sendJson(res, 502, { error: 'Could not send the verification email.' });
    }
  }

  if (pathname === '/api/verify-otp' && method === 'POST') {
    if (rateLimited(req, 'verify', 20, 15 * 60 * 1000)) return sendJson(res, 429, { error: 'Too many attempts. Try again later.' });
    const b = await readBody(req);
    const email = cleanStr(b.email, 254).toLowerCase();
    const code = cleanStr(b.code, 6);
    if (!/^\d{6}$/.test(code)) return sendJson(res, 400, { error: 'Enter the 6-digit code.' });
    const user = await getUserByEmail(email);
    if (!user) return sendJson(res, 400, { error: 'Invalid code.' });
    if (user.verified) return sendJson(res, 400, { error: 'This email is already verified. Please log in.' });
    const otp = await db.one('SELECT * FROM otps WHERE user_id = ? ORDER BY id DESC', [user.id]);
    if (!otp || otp.expires_at < now()) return sendJson(res, 400, { error: 'The code has expired. Ask for a new code.' });
    if (otp.attempts >= OTP_MAX_ATTEMPTS) return sendJson(res, 429, { error: 'Too many wrong attempts. Ask for a new code.' });
    const expected = Buffer.from(otp.code_hash, 'hex');
    const actual = Buffer.from(hmac(`${user.id}:${code}`), 'hex');
    if (!crypto.timingSafeEqual(expected, actual)) {
      await db.run('UPDATE otps SET attempts = attempts + 1 WHERE id = ?', [otp.id]);
      return sendJson(res, 400, { error: 'Wrong code. Please try again.' });
    }
    await db.run('DELETE FROM otps WHERE user_id = ?', [user.id]);
    await db.run('UPDATE users SET verified = 1, last_seen = ? WHERE id = ?', [now(), user.id]);
    const fresh = await maybePromoteAdmin(await getUserById(user.id));
    await createSession(res, req, fresh);
    return sendJson(res, 200, { ok: true, user: publicUser(fresh, onlineIds()) });
  }

  if (pathname === '/api/login' && method === 'POST') {
    if (rateLimited(req, 'login', 20, 15 * 60 * 1000)) return sendJson(res, 429, { error: 'Too many attempts. Try again later.' });
    const b = await readBody(req);
    const email = cleanStr(b.email, 254).toLowerCase();
    const password = typeof b.password === 'string' ? b.password : '';
    const user = await getUserByEmail(email);
    if (!user || !verifyPassword(password, user.password_hash)) {
      return sendJson(res, 401, { error: 'Wrong email or password.' });
    }
    if (!user.verified) return sendJson(res, 403, { error: 'Please verify your email first.', needsVerification: true, email });
    if (user.disabled) return sendJson(res, 403, { error: 'This account has been disabled.' });
    await db.run('UPDATE users SET last_seen = ? WHERE id = ?', [now(), user.id]);
    const fresh = await maybePromoteAdmin(await getUserById(user.id));
    await createSession(res, req, fresh);
    return sendJson(res, 200, { ok: true, user: publicUser(fresh, onlineIds()) });
  }

  // everything below requires a session
  const me = await sessionUser(req);
  if (pathname === '/api/logout' && method === 'POST') {
    const token = parseCookies(req).kotha21_session;
    if (token) await db.run('DELETE FROM sessions WHERE token_hash = ?', [sha256(token)]);
    clearSession(res);
    return sendJson(res, 200, { ok: true });
  }
  if (!me) return sendJson(res, 401, { error: 'Please log in.' });

  if (pathname === '/api/me' && method === 'GET') {
    return sendJson(res, 200, { user: publicUser(me, onlineIds()) });
  }

  if (pathname === '/api/users' && method === 'GET') {
    const rows = await db.all('SELECT * FROM users WHERE verified = 1 AND disabled = 0 AND id != ? ORDER BY first_name, last_name', [me.id]);
    const unreadRows = await db.all(
      'SELECT sender_id, COUNT(*) AS c FROM messages WHERE receiver_id = ? AND read_at IS NULL GROUP BY sender_id',
      [me.id]);
    const unread = new Map(unreadRows.map((r) => [r.sender_id, r.c]));
    const lastRows = await db.all(`
      SELECT m.* FROM messages m
      WHERE m.id = (SELECT MAX(id) FROM messages
                    WHERE (sender_id = ? AND receiver_id = m.receiver_id)
                       OR (receiver_id = ? AND sender_id = m.sender_id))
    `, [me.id, me.id]);
    const lastByPeer = new Map();
    for (const m of lastRows) {
      const peer = m.sender_id === me.id ? m.receiver_id : m.sender_id;
      const prev = lastByPeer.get(peer);
      if (!prev || m.id > prev.id) lastByPeer.set(peer, m);
    }
    const online = onlineIds();
    const users = rows.map((u) => {
      const last = lastByPeer.get(u.id);
      return {
        ...publicUser(u, online),
        unread: unread.get(u.id) || 0,
        lastMessage: last ? { body: last.body, createdAt: last.created_at, mine: last.sender_id === me.id } : null,
      };
    }).sort((a, b) => (b.lastMessage?.createdAt || 0) - (a.lastMessage?.createdAt || 0));
    return sendJson(res, 200, { users });
  }

  const msgMatch = pathname.match(/^\/api\/messages\/(\d+)$/);
  if (msgMatch && method === 'GET') {
    const peerId = Number(msgMatch[1]);
    const rows = await db.all(`
      SELECT * FROM messages
      WHERE (sender_id = ? AND receiver_id = ?) OR (sender_id = ? AND receiver_id = ?)
      ORDER BY id ASC LIMIT 500
    `, [me.id, peerId, peerId, me.id]);
    await db.run('UPDATE messages SET read_at = ? WHERE sender_id = ? AND receiver_id = ? AND read_at IS NULL',
      [now(), peerId, me.id]);
    sendToUser(peerId, { type: 'read', by: me.id });
    return sendJson(res, 200, {
      messages: rows.map((m) => ({
        id: m.id, senderId: m.sender_id, receiverId: m.receiver_id,
        body: m.body, createdAt: m.created_at, readAt: m.read_at,
      })),
    });
  }

  if (pathname === '/api/messages' && method === 'POST') {
    const b = await readBody(req);
    const receiverId = Number(b.receiverId);
    const body = cleanStr(b.body, 4000);
    if (!receiverId || receiverId === me.id) return sendJson(res, 400, { error: 'Choose who to message.' });
    if (!body) return sendJson(res, 400, { error: 'Message is empty.' });
    const peer = await getUserById(receiverId);
    if (!peer || !peer.verified || peer.disabled) return sendJson(res, 404, { error: 'User not found.' });
    const newMessageId = await db.insert('INSERT INTO messages (sender_id, receiver_id, body, created_at) VALUES (?, ?, ?, ?)',
      [me.id, receiverId, body, now()]);
    const message = {
      id: newMessageId, senderId: me.id, receiverId,
      body, createdAt: now(), readAt: null,
    };
    sendToUser(receiverId, { type: 'message', message, from: publicUser(me, onlineIds()) });
    return sendJson(res, 201, { message });
  }

  if (pathname === '/api/profile/avatar' && method === 'POST') {
    const b = await readBody(req, 3 * 1024 * 1024);
    const avatar = typeof b.avatar === 'string' ? b.avatar : '';
    if (avatar && !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(avatar)) {
      return sendJson(res, 400, { error: 'Profile picture must be a PNG, JPEG or WebP image.' });
    }
    if (avatar.length > 2 * 1024 * 1024) return sendJson(res, 413, { error: 'Profile picture is too large.' });
    // Stored as a small data-URL in the database (resized in the browser),
    // never on local disk — Render free services wipe the filesystem.
    await db.run('UPDATE users SET avatar = ? WHERE id = ?', [avatar || null, me.id]);
    const fresh = await getUserById(me.id);
    broadcast({ type: 'profile', user: publicUser(fresh, onlineIds()) });
    return sendJson(res, 200, { user: publicUser(fresh, onlineIds()) });
  }

  if (pathname === '/api/status' && method === 'GET') {
    const since = now() - 24 * 60 * 60 * 1000;
    const rows = await db.all(`
      SELECT s.id, s.text, s.created_at, u.id AS uid, u.first_name, u.last_name, u.avatar
      FROM statuses s JOIN users u ON u.id = s.user_id
      WHERE s.created_at > ? AND u.disabled = 0 ORDER BY s.id DESC LIMIT 100
    `, [since]);
    return sendJson(res, 200, {
      statuses: rows.map((r) => ({
        id: r.id, text: r.text, createdAt: r.created_at,
        user: { id: r.uid, name: `${r.first_name} ${r.last_name}`.trim(), avatar: r.avatar || null },
      })),
    });
  }
  if (pathname === '/api/status' && method === 'POST') {
    const b = await readBody(req);
    const text = cleanStr(b.text, 280);
    if (!text) return sendJson(res, 400, { error: 'Status is empty.' });
    const newStatusId = await db.insert('INSERT INTO statuses (user_id, text, created_at) VALUES (?, ?, ?)', [me.id, text, now()]);
    const status = {
      id: newStatusId, text, createdAt: now(),
      user: { id: me.id, name: `${me.first_name} ${me.last_name}`.trim(), avatar: me.avatar || null },
    };
    broadcast({ type: 'status', status });
    return sendJson(res, 201, { status });
  }

  if (pathname === '/api/calls' && method === 'GET') {
    const rows = await db.all(`
      SELECT * FROM calls WHERE caller_id = ? OR callee_id = ? ORDER BY id DESC LIMIT 50
    `, [me.id, me.id]);
    return sendJson(res, 200, {
      calls: await Promise.all(rows.map(async (c) => {
        const peer = await getUserById(c.caller_id === me.id ? c.callee_id : c.caller_id);
        return {
          id: c.id, kind: c.kind, status: c.status,
          outgoing: c.caller_id === me.id, startedAt: c.started_at, endedAt: c.ended_at,
          peer: peer ? { id: peer.id, name: `${peer.first_name} ${peer.last_name}`.trim(), avatar: peer.avatar || null } : null,
        };
      })),
    });
  }

  // ---------- admin (server-side gated) ----------
  if (pathname.startsWith('/api/admin/')) {
    if (me.role !== 'admin') return sendJson(res, 403, { error: 'Admin access required.' });
    const online = onlineIds();

    if (pathname === '/api/admin/overview' && method === 'GET') {
      const users = await db.all('SELECT * FROM users ORDER BY created_at DESC');
      const [userCount, messageCount, callCount] = await Promise.all([
        db.one('SELECT COUNT(*) AS users FROM users'),
        db.one('SELECT COUNT(*) AS messages FROM messages'),
        db.one('SELECT COUNT(*) AS calls FROM calls'),
      ]);
      const counts = { users: userCount.users, messages: messageCount.messages, calls: callCount.calls };
      return sendJson(res, 200, {
        stats: { users: counts.users, messages: counts.messages, calls: counts.calls, online: online.size },
        users: users.map((u) => ({ ...publicUser(u, online), verified: !!u.verified })),
      });
    }
    if (pathname === '/api/admin/conversations' && method === 'GET') {
      const rows = await db.all(`
        SELECT CASE WHEN sender_id < receiver_id THEN sender_id ELSE receiver_id END AS a,
               CASE WHEN sender_id < receiver_id THEN receiver_id ELSE sender_id END AS b,
               COUNT(*) AS count, MAX(created_at) AS last_at
        FROM messages
        GROUP BY CASE WHEN sender_id < receiver_id THEN sender_id ELSE receiver_id END,
                 CASE WHEN sender_id < receiver_id THEN receiver_id ELSE sender_id END
        ORDER BY last_at DESC LIMIT 200
      `);
      return sendJson(res, 200, {
        conversations: await Promise.all(rows.map(async (r) => {
          const a = await getUserById(r.a); const b = await getUserById(r.b);
          return {
            a: a ? { id: a.id, name: `${a.first_name} ${a.last_name}`.trim(), email: a.email } : null,
            b: b ? { id: b.id, name: `${b.first_name} ${b.last_name}`.trim(), email: b.email } : null,
            count: r.count, lastAt: r.last_at,
          };
        })),
      });
    }
    const adminMsgMatch = pathname.match(/^\/api\/admin\/conversations\/(\d+)\/(\d+)$/);
    if (adminMsgMatch && method === 'GET') {
      const a = Number(adminMsgMatch[1]); const b = Number(adminMsgMatch[2]);
      const rows = await db.all(`
        SELECT * FROM messages
        WHERE (sender_id = ? AND receiver_id = ?) OR (sender_id = ? AND receiver_id = ?)
        ORDER BY id ASC LIMIT 1000
      `, [a, b, b, a]);
      return sendJson(res, 200, {
        messages: await Promise.all(rows.map(async (m) => {
          const sender = await getUserById(m.sender_id);
          return {
            id: m.id, senderId: m.sender_id,
            senderName: sender ? `${sender.first_name} ${sender.last_name}`.trim() : 'Unknown',
            body: m.body, createdAt: m.created_at,
          };
        })),
      });
    }
    const disableMatch = pathname.match(/^\/api\/admin\/users\/(\d+)\/disable$/);
    if (disableMatch && method === 'POST') {
      const targetId = Number(disableMatch[1]);
      if (targetId === me.id) return sendJson(res, 400, { error: 'You cannot disable your own account.' });
      const b = await readBody(req);
      const disabled = b.disabled === false ? 0 : 1;
      await db.run('UPDATE users SET disabled = ? WHERE id = ?', [disabled, targetId]);
      if (disabled) {
        await db.run('DELETE FROM sessions WHERE user_id = ?', [targetId]);
        const set = socketsByUser.get(targetId);
        if (set) for (const ws of set) ws.close(4003, 'Account disabled');
      }
      return sendJson(res, 200, { ok: true, disabled: !!disabled });
    }
    const deleteMsgMatch = pathname.match(/^\/api\/admin\/messages\/(\d+)$/);
    if (deleteMsgMatch && method === 'DELETE') {
      await db.run('DELETE FROM messages WHERE id = ?', [Number(deleteMsgMatch[1])]);
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { error: 'Not found.' });
  }

  return sendJson(res, 404, { error: 'Not found.' });
}

// ---------- static files ----------
const PUBLIC_DIR = fs.existsSync(path.join(__dirname, 'public', 'index.html'))
  ? path.join(__dirname, 'public')
  : __dirname;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};
function serveStatic(req, res, url) {
  let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
  const resolved = path.normalize(path.join(PUBLIC_DIR, filePath));
  if (!resolved.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(resolved, (err, data) => {
    if (err) {
      // SPA fallback
      return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, html) => {
        if (err2) { res.writeHead(404); return res.end('Not found'); }
        res.writeHead(200, { 'Content-Type': MIME['.html'] });
        res.end(html);
      });
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(resolved)] || 'application/octet-stream',
      'Cache-Control': resolved.endsWith('index.html') ? 'no-cache' : 'public, max-age=3600',
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; " +
    "connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; script-src 'self'; " +
    "base-uri 'self'; form-action 'self'");
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(req, res, url);
  } catch (err) {
    console.error('[kotha21] Error:', err);
    if (!res.headersSent) sendJson(res, err.status || 500, { error: err.status ? err.message : 'Server error.' });
  }
});

// ---------- WebSocket: presence, typing, call signaling ----------
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', async (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== '/ws') { socket.destroy(); return; }
  let user = null;
  try { await dbReady; user = await sessionUser(req); } catch (err) {
    console.error('[kotha21] WebSocket auth failed:', err.message);
  }
  if (!user) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.userId = user.id;
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', async (ws) => {
  const userId = ws.userId;
  if (!socketsByUser.has(userId)) socketsByUser.set(userId, new Set());
  const wasOffline = socketsByUser.get(userId).size === 0;
  socketsByUser.get(userId).add(ws);
  await db.run('UPDATE users SET last_seen = ? WHERE id = ?', [now(), userId]).catch(() => {});
  if (wasOffline) broadcast({ type: 'presence', userId, online: true, lastSeen: now() }, userId);
  ws.send(JSON.stringify({ type: 'hello', online: [...onlineIds()] }));

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    try {
    const me = await getUserById(userId);
    if (!me || me.disabled) return;
    const to = Number(msg.to);
    const peer = to && to !== userId ? await getUserById(to) : null;
    const peerOk = !!(peer && peer.verified && !peer.disabled);

    switch (msg.type) {
      case 'typing':
        if (peerOk) sendToUser(to, { type: 'typing', from: userId, typing: !!msg.typing });
        break;
      case 'call:offer': {
        if (!peerOk) { ws.send(JSON.stringify({ type: 'call:unavailable', to })); break; }
        const kind = msg.kind === 'audio' ? 'audio' : 'video';
        const callId = await db.insert('INSERT INTO calls (caller_id, callee_id, kind, started_at) VALUES (?, ?, ?, ?)',
          [userId, to, kind, now()]);
        ws.callId = callId;
        const delivered = sendToUser(to, {
          type: 'call:offer', from: userId, callId, kind, sdp: msg.sdp,
          caller: publicUser(me, onlineIds()),
        });
        if (!delivered) {
          await db.run("UPDATE calls SET status='missed', ended_at=? WHERE id=?", [now(), callId]);
          ws.send(JSON.stringify({ type: 'call:unavailable', to, callId }));
        }
        break;
      }
      case 'call:answer':
        if (peerOk) {
          if (msg.callId) await db.run("UPDATE calls SET status='connected' WHERE id=?", [Number(msg.callId)]);
          ws.callId = Number(msg.callId) || ws.callId;
          sendToUser(to, { type: 'call:answer', from: userId, callId: msg.callId, sdp: msg.sdp });
        }
        break;
      case 'call:ice':
        if (peerOk) sendToUser(to, { type: 'call:ice', from: userId, callId: msg.callId, candidate: msg.candidate });
        break;
      case 'call:reject':
      case 'call:busy':
        if (msg.callId) await db.run("UPDATE calls SET status=?, ended_at=? WHERE id=?",
          [msg.type === 'call:busy' ? 'busy' : 'rejected', now(), Number(msg.callId)]);
        if (peerOk) sendToUser(to, { type: msg.type, from: userId, callId: msg.callId });
        break;
      case 'call:end':
        if (msg.callId) await db.run("UPDATE calls SET status=CASE WHEN status='connected' THEN 'ended' ELSE status END, ended_at=? WHERE id=?",
          [now(), Number(msg.callId)]);
        if (peerOk) sendToUser(to, { type: 'call:end', from: userId, callId: msg.callId });
        break;
      default:
        break;
    }
    } catch (err) {
      console.error('[kotha21] WebSocket message failed:', err.message);
    }
  });

  ws.on('close', async () => {
    const set = socketsByUser.get(userId);
    if (set) {
      set.delete(ws);
      if (set.size === 0) {
        socketsByUser.delete(userId);
        const t = now();
        await db.run('UPDATE users SET last_seen = ? WHERE id = ?', [t, userId]).catch(() => {});
        broadcast({ type: 'presence', userId, online: false, lastSeen: t });
      }
    }
  });
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
heartbeat.unref();

if (require.main === module) {
  // Bind the port immediately (Render health checks / wake-up), and let
  // requests wait on dbReady for the schema to be in place.
  server.listen(PORT, HOST, () => {
    console.log(`[kotha21] Listening on http://${HOST}:${PORT} (env: ${NODE_ENV}, database: ${db.kind}, email: ${emailSender.provider}, dev OTP: ${DEV_OTP_MODE ? 'ON' : 'off'})`);
  });
  dbReady.then(() => console.log(`[kotha21] Database ready (${db.kind}).`))
    .catch(() => { /* already logged */ });
}
module.exports = { server, db };
