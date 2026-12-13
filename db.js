'use strict';
/*
 * Database layer for Kotha21.
 *
 * Production (Render free tier etc.): set DATABASE_URL to an external
 * Postgres database (Neon/Supabase free tier). Render free web services
 * have NO persistent disk, so a local SQLite file would be wiped on every
 * restart/redeploy/spin-down. All data — including profile pictures,
 * which are stored as small data-URL text in users.avatar — lives in
 * Postgres, so nothing depends on local disk.
 *
 * Local development: with no DATABASE_URL, a SQLite file is used
 * (DATABASE_PATH), exactly as before.
 *
 * Queries are written once with "?" placeholders and translated to
 * Postgres "$1, $2, ..." here. Timestamps are epoch milliseconds stored
 * as BIGINT. verified/disabled are 0/1 smallints in both engines.
 */
const fs = require('node:fs');
const path = require('node:path');

function toPgPlaceholders(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${(i += 1)}`);
}

// pg returns BIGINT/COUNT as strings; normalize numeric-looking values
// for the columns this app treats as numbers.
const NUMERIC_COLUMNS = new Set([
  'id', 'user_id', 'sender_id', 'receiver_id', 'caller_id', 'callee_id',
  'verified', 'disabled', 'attempts', 'expires_at', 'created_at',
  'last_seen', 'read_at', 'started_at', 'ended_at', 'c', 'count',
  'users', 'messages', 'calls', 'a', 'b', 'uid', 'last_at',
]);
function normalizeRow(row) {
  if (!row || typeof row !== 'object') return row;
  for (const key of Object.keys(row)) {
    if (NUMERIC_COLUMNS.has(key) && typeof row[key] === 'string' && /^-?\d+$/.test(row[key])) {
      row[key] = Number(row[key]);
    }
  }
  return row;
}

const SQLITE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    first_name TEXT NOT NULL,
    last_name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    phone TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),
    avatar TEXT,
    verified INTEGER NOT NULL DEFAULT 0,
    disabled INTEGER NOT NULL DEFAULT 0,
    last_seen INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS otps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    receiver_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    read_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(sender_id, receiver_id, id);
  CREATE TABLE IF NOT EXISTS statuses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    caller_id INTEGER NOT NULL,
    callee_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ringing',
    started_at INTEGER NOT NULL,
    ended_at INTEGER
  );
`;

const PG_SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    first_name TEXT NOT NULL,
    last_name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    phone TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),
    avatar TEXT,
    verified SMALLINT NOT NULL DEFAULT 0,
    disabled SMALLINT NOT NULL DEFAULT 0,
    last_seen BIGINT,
    created_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS otps (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    expires_at BIGINT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    id SERIAL PRIMARY KEY,
    sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    receiver_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    read_at BIGINT,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(sender_id, receiver_id, id);
  CREATE TABLE IF NOT EXISTS statuses (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    created_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS calls (
    id SERIAL PRIMARY KEY,
    caller_id INTEGER NOT NULL,
    callee_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ringing',
    started_at BIGINT NOT NULL,
    ended_at BIGINT
  );
`;

/**
 * Create the database handle.
 * options: { databaseUrl, databasePath, pool (injected, for tests), rootDir }
 * Returns { kind: 'postgres'|'sqlite', ready: Promise, one, all, run, insert, close }
 * - one(sql, params)  -> first row or undefined
 * - all(sql, params)  -> array of rows
 * - run(sql, params)  -> { changes }
 * - insert(sql, params) -> new row id (number)
 */
function createDatabase(options = {}) {
  const databaseUrl = options.databaseUrl || '';
  if (databaseUrl || options.pool) {
    let pool = options.pool;
    if (!pool) {
      const { Pool } = require('pg');
      const needsSsl = /sslmode=require/i.test(databaseUrl) ||
        /\.neon\.tech|\.supabase\.co|render\.com/i.test(databaseUrl);
      pool = new Pool({
        connectionString: databaseUrl,
        // Free-tier Postgres (Neon/Supabase) requires TLS. Their certs are
        // publicly trusted; rejectUnauthorized:false also tolerates the
        // self-signed certs some hosts present on internal URLs.
        ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
        max: Number(process.env.PG_POOL_MAX || 5),
      });
      pool.on('error', (err) => console.error('[kotha21] Postgres pool error:', err.message));
    }
    const query = async (sql, params = []) => {
      const result = await pool.query(toPgPlaceholders(sql), params);
      return result;
    };
    return {
      kind: 'postgres',
      ready: (async () => { await pool.query(PG_SCHEMA); })(),
      async one(sql, params) {
        const { rows } = await query(sql, params);
        return rows.length ? normalizeRow(rows[0]) : undefined;
      },
      async all(sql, params) {
        const { rows } = await query(sql, params);
        return rows.map(normalizeRow);
      },
      async run(sql, params) {
        const result = await query(sql, params);
        return { changes: result.rowCount || 0 };
      },
      async insert(sql, params) {
        const { rows } = await query(`${sql} RETURNING id`, params);
        return Number(rows[0].id);
      },
      async close() { if (pool.end) await pool.end(); },
    };
  }

  const { DatabaseSync } = require('node:sqlite');
  const rootDir = options.rootDir || path.join(__dirname, '..');
  const dbPath = options.databasePath
    ? path.resolve(rootDir, options.databasePath)
    : path.join(rootDir, 'data', 'kotha21.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  sqlite.exec(SQLITE_SCHEMA);
  return {
    kind: 'sqlite',
    ready: Promise.resolve(),
    async one(sql, params = []) { return sqlite.prepare(sql).get(...params); },
    async all(sql, params = []) { return sqlite.prepare(sql).all(...params); },
    async run(sql, params = []) {
      const info = sqlite.prepare(sql).run(...params);
      return { changes: Number(info.changes) };
    },
    async insert(sql, params = []) {
      const info = sqlite.prepare(sql).run(...params);
      return Number(info.lastInsertRowid);
    },
    async close() { sqlite.close(); },
  };
}

module.exports = { createDatabase, toPgPlaceholders, normalizeRow, PG_SCHEMA, SQLITE_SCHEMA };
