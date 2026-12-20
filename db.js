'use strict';
// One small async interface over Postgres (when DATABASE_URL is set) or SQLite
// (local runs and tests). SQL is written once with "?" placeholders.

const fs = require('node:fs');
const path = require('node:path');

function sqlite(file) {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  const row = r => (r ? { ...r } : r);
  const ops = {
    all: async (sql, p = []) => db.prepare(sql).all(...p).map(row),
    get: async (sql, p = []) => row(db.prepare(sql).get(...p)),
    run: async (sql, p = []) => ({ changes: Number(db.prepare(sql).run(...p).changes) }),
    exec: async sql => { db.exec(sql); }
  };
  let queue = Promise.resolve();
  const tx = fn => {
    const p = queue.then(async () => {
      db.exec('BEGIN');
      try { const r = await fn(ops); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
    });
    queue = p.catch(() => {});
    return p;
  };
  return { kind: 'sqlite', label: 'SQLite file ' + file, ...ops, tx, close: async () => db.close() };
}

function postgres(url) {
  const { Pool } = require('pg');
  const local = /@(localhost|127\.0\.0\.1|[^.:/]+)(:\d+)?\//.test(url); // Render internal hosts have no dots
  const pool = new Pool({ connectionString: url, ssl: local ? undefined : { rejectUnauthorized: false }, max: 5 });
  const conv = sql => { let i = 0; return sql.replace(/\?/g, () => '$' + (++i)); };
  const mk = c => ({
    all: async (sql, p = []) => (await c.query(conv(sql), p)).rows,
    get: async (sql, p = []) => (await c.query(conv(sql), p)).rows[0],
    run: async (sql, p = []) => ({ changes: (await c.query(conv(sql), p)).rowCount }),
    exec: async sql => { await c.query(sql); }
  });
  const tx = async fn => {
    const c = await pool.connect();
    try { await c.query('BEGIN'); const r = await fn(mk(c)); await c.query('COMMIT'); return r; }
    catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
    finally { c.release(); }
  };
  return { kind: 'postgres', label: 'Postgres', ...mk(pool), tx, close: () => pool.end() };
}

function open() {
  if (process.env.DATABASE_URL) {
    try { require.resolve('pg'); return postgres(process.env.DATABASE_URL); }
    catch { console.error('DATABASE_URL is set but the pg package is not installed (build command must run npm install). Falling back to SQLite.'); }
  }
  return sqlite(process.env.DB_PATH || path.join(__dirname, 'data', 'segments.db'));
}

// Schema. The only dialect difference is the auto-increment column.
function schema(kind) {
  const serial = kind === 'postgres' ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  return `
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, name TEXT NOT NULL, team TEXT NOT NULL, role TEXT NOT NULL,
  password_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT);
CREATE TABLE IF NOT EXISTS api_keys(key_hash TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, team TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS segments(id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL, description TEXT,
  owner TEXT, team TEXT, status TEXT NOT NULL, live_version INTEGER, draft_version INTEGER, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS versions(segment_id TEXT NOT NULL, version INTEGER NOT NULL, rules TEXT NOT NULL,
  created_by TEXT, created_at TEXT, PRIMARY KEY(segment_id, version));
CREATE TABLE IF NOT EXISTS changes(cursor ${serial}, segment_id TEXT NOT NULL, version INTEGER, op TEXT NOT NULL, at TEXT);
CREATE TABLE IF NOT EXISTS campaigns(id TEXT PRIMARY KEY, name TEXT NOT NULL, advertiser TEXT NOT NULL, status TEXT NOT NULL,
  segment_id TEXT NOT NULL, owner TEXT, team TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS audit(id ${serial}, at TEXT, actor TEXT, role TEXT, action TEXT, segment_id TEXT,
  campaign_id TEXT, version INTEGER, detail TEXT);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS check_runs(id ${serial}, at TEXT, actor TEXT, team TEXT, segment_id TEXT, stage TEXT, status TEXT, blocked TEXT);
CREATE TABLE IF NOT EXISTS api_stats(day TEXT PRIMARY KEY, total INTEGER NOT NULL, client_errors INTEGER NOT NULL, server_errors INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS campaigns_segment ON campaigns(segment_id);
CREATE INDEX IF NOT EXISTS audit_segment ON audit(segment_id);`;
}

// api_stats is operational data and survives a demo reset.
const TABLES = ['sessions', 'users', 'api_keys', 'campaigns', 'versions', 'changes', 'audit', 'check_runs', 'segments', 'meta'];
async function wipe(t, kind) {
  if (kind === 'postgres') await t.exec(`TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY`);
  else { for (const n of TABLES) await t.exec(`DELETE FROM ${n}`); await t.exec(`DELETE FROM sqlite_sequence`); }
}

module.exports = { open, schema, wipe };
