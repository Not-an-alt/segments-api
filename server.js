'use strict';
// Segments API: a minimal, real implementation of the design in the case study.
// Node 22+, no dependencies. Storage is SQLite (node:sqlite), in DB_PATH.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { SIGNALS, SEED_SEGMENTS, BASE_DAILY_USERS, MIN_REACH } = require('./seed');

const PORT = Number(process.env.PORT) || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'segments.db');
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

// ---------- identity (demo) ----------
// In production: company SSO (OIDC) for people, short-lived service tokens or mTLS
// for services. Here, fixed demo tokens stand in for those identities.
const TOKENS = {
  'demo-ops':      { user: 'priya.ops',     role: 'creator',   team: 'ops-india' },
  'demo-datasci':  { user: 'arjun.ds',      role: 'publisher', team: 'data-science' },
  'demo-admin':    { user: 'meera.admin',   role: 'admin',     team: 'platform' },
  'demo-adserver': { user: 'svc-ad-server', role: 'ad_server', team: 'ad-serving' },
  'demo-viewer':   { user: 'svc-reporting', role: 'viewer',    team: 'reporting' }
};
const ALLOW = {
  read:  ['viewer', 'creator', 'publisher', 'admin'],
  write: ['creator', 'publisher', 'admin'],
  sync:  ['ad_server'],
  audit: ['admin']
};

// ---------- storage ----------
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS segments(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT, owner TEXT, team TEXT,
  status TEXT NOT NULL, live_version INTEGER, draft_version INTEGER,
  live_campaigns INTEGER NOT NULL DEFAULT 0, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS versions(
  segment_id TEXT, version INTEGER, rules TEXT NOT NULL, created_by TEXT, created_at TEXT,
  PRIMARY KEY(segment_id, version));
CREATE TABLE IF NOT EXISTS changes(
  cursor INTEGER PRIMARY KEY AUTOINCREMENT, segment_id TEXT, version INTEGER, op TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS audit(
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, actor TEXT, role TEXT, action TEXT,
  segment_id TEXT, version INTEGER, detail TEXT);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
`);
const q = sql => db.prepare(sql);
const now = () => new Date().toISOString();
const tx = fn => { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };

function seed() {
  tx(() => {
    for (const t of ['segments', 'versions', 'changes', 'audit', 'meta']) db.exec(`DELETE FROM ${t}`);
    db.exec(`DELETE FROM sqlite_sequence`);
    const t = now();
    for (const s of SEED_SEGMENTS) {
      q(`INSERT INTO segments VALUES(?,?,?,?,?,'live',1,NULL,?,?,?)`).run(s.id, s.name, s.description, s.owner, s.team, s.live_campaigns, t, t);
      q(`INSERT INTO versions VALUES(?,1,?,?,?)`).run(s.id, JSON.stringify(s.rules), s.owner, t);
      q(`INSERT INTO changes(segment_id,version,op,at) VALUES(?,1,'upsert',?)`).run(s.id, t);
      q(`INSERT INTO audit(at,actor,role,action,segment_id,version,detail) VALUES(?,?,?,?,?,1,?)`).run(t, 'migration', 'system', 'segment.migrated', s.id, 'Imported from legacy tooling');
    }
    q(`INSERT INTO meta VALUES('next_id','3000')`).run();
  });
}
if (!q('SELECT COUNT(*) n FROM segments').get().n) seed();

// ---------- signals, rules and checks ----------
const SIG = Object.fromEntries(SIGNALS.map(s => [s.id, s]));
const CONSENT_ORDER = ['none', 'analytics', 'personalised_ads', 'explicit'];

class ApiError extends Error {
  constructor(status, code, message, detail, extra) { super(message); Object.assign(this, { status, code, detail, extra }); }
}

// Rules: { "all": [cond, ...] } or { "any": [cond, ...] }
// cond: { "signal": id, "in": [values] } | { "signal": id, "eq": value } | { "signal": id, "not_in": [values] }
function normalise(rules) {
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) throw new ApiError(400, 'invalid_rules', 'rules must be an object with "all" or "any".');
  const mode = rules.all ? 'all' : rules.any ? 'any' : null;
  const list = rules[mode];
  if (!mode || !Array.isArray(list) || !list.length) throw new ApiError(400, 'invalid_rules', 'rules needs a non-empty "all" or "any" array.');
  if (list.length > 10) throw new ApiError(400, 'invalid_rules', 'At most 10 conditions per segment.');
  const conds = list.map((c, i) => {
    const s = c && SIG[c.signal];
    if (!s) throw new ApiError(400, 'unknown_signal', `Condition ${i + 1}: unknown signal "${c && c.signal}".`, 'GET /v1/signals lists the signals you can use.');
    const op = 'in' in c ? 'in' : 'eq' in c ? 'eq' : 'not_in' in c ? 'not_in' : null;
    if (!op) throw new ApiError(400, 'invalid_rules', `Condition ${i + 1}: use "in", "eq" or "not_in".`);
    const values = (op === 'eq' ? [c.eq] : c[op]);
    if (!Array.isArray(values) || !values.length) throw new ApiError(400, 'invalid_rules', `Condition ${i + 1}: give at least one value.`);
    const vals = values.map(String);
    const bad = vals.find(v => !(v in s.values));
    if (bad) throw new ApiError(400, 'unknown_value', `Condition ${i + 1}: "${bad}" is not a value of ${s.id}.`, `Allowed: ${Object.keys(s.values).join(', ')}`);
    return { signal: s.id, op: op === 'not_in' ? 'not_in' : 'in', values: [...new Set(vals)] };
  });
  return { mode, conds };
}
const toRules = n => ({ [n.mode]: n.conds.map(c => ({ signal: c.signal, [c.op]: c.values })) });

const BUCKETS = [[0, '<50K'], [5e4, '50K–100K'], [1e5, '100K–500K'], [5e5, '500K–1M'], [1e6, '1M–5M'], [5e6, '5M–10M'], [1e7, '10M+']];
function reach(n) {
  const p = n.conds.map(c => { const sum = c.values.reduce((a, v) => a + SIG[c.signal].values[v], 0); return c.op === 'in' ? sum : 1 - sum; });
  const share = n.mode === 'all' ? p.reduce((a, b) => a * b, 1) : 1 - p.reduce((a, b) => a * (1 - b), 1);
  const users = BASE_DAILY_USERS * share;
  return { users, range: BUCKETS.filter(b => users >= b[0]).pop()[1] };
}
const tokens = n => new Set(n.conds.flatMap(c => c.values.map(v => `${c.signal}${c.op === 'not_in' ? '!' : '='}${v}`)));
function similarity(a, b) {
  const A = tokens(a), B = tokens(b);
  const inter = [...A].filter(x => B.has(x)).length;
  return inter / new Set([...A, ...B]).size;
}
const isModelled = n => n.conds.some(c => SIG[c.signal].modelled);
// Human-readable rule, for people. Systems use the keys in `rules`.
const describe = n => n.conds.map(c => `${SIG[c.signal].label} ${c.op === 'not_in' ? 'is not' : 'is'} ${c.values.map(v => SIG[c.signal].value_labels[v]).join(' or ')}`)
  .join(n.mode === 'all' ? ', and ' : ', or ');

function runChecks(n, excludeId) {
  const checks = [];
  const sigs = [...new Set(n.conds.map(c => c.signal))].map(id => SIG[id]);
  const audience = sigs.some(s => s.kind === 'audience');

  // 1. sensitive signals, including contextual proxies joined with user data
  const sens = sigs.filter(s => s.sensitive);
  const proxy = audience && n.conds.some(c => c.op === 'in' && (SIG[c.signal].sensitive_values || []).some(v => c.values.includes(v)));
  if (sens.length) checks.push({ rule: 'sensitive_signals', result: 'block', overridable: false,
    detail: `${sens.map(s => s.label).join(', ')} is a special category under GDPR Art. 9 and India's DPDP Act. It cannot be used for targeting.` });
  else if (proxy) checks.push({ rule: 'sensitive_signals', result: 'block', overridable: false,
    detail: 'Joining signals about people with Medical health pages builds a health profile of people.',
    suggestion: 'Target Medical health pages on their own, without signals about people.' });
  else checks.push({ rule: 'sensitive_signals', result: 'pass' });

  // 2. purpose limitation
  const wrongUse = sigs.filter(s => s.allowed_use !== 'ads');
  if (wrongUse.length) checks.push({ rule: 'purpose', result: 'block', overridable: false,
    detail: `${wrongUse.map(s => s.label).join(', ')} was collected for analytics only and cannot be used for ads.` });
  else checks.push({ rule: 'purpose', result: 'pass' });

  // 3. minimum size
  const r = reach(n);
  if (r.users < MIN_REACH) checks.push({ rule: 'min_size', result: 'block', overridable: true,
    detail: `Estimated reach ${r.range} is under the minimum. Small groups can identify people.`, suggestion: 'Remove a condition or widen its values.' });
  else checks.push({ rule: 'min_size', result: 'pass' });

  // 4. near-duplicates among live segments
  let best = null;
  for (const s of q(`SELECT id, name, live_version FROM segments WHERE status='live'`).all()) {
    if (s.id === excludeId) continue;
    const v = q('SELECT rules FROM versions WHERE segment_id=? AND version=?').get(s.id, s.live_version);
    const sim = similarity(n, normalise(JSON.parse(v.rules)));
    if (!best || sim > best.sim) best = { id: s.id, name: s.name, sim };
  }
  if (best && best.sim >= 0.6) checks.push({ rule: 'near_duplicate', result: 'warn', overridable: true,
    detail: `${Math.round(best.sim * 100)}% overlap with '${best.name}' (${best.id}).`, suggestion: `Copy '${best.name}' and adjust it instead.`, similar_to: best.id });
  else checks.push({ rule: 'near_duplicate', result: 'pass' });

  // 5. consent: a segment inherits the strictest tag of its signals
  const consent = sigs.map(s => s.consent).sort((a, b) => CONSENT_ORDER.indexOf(b) - CONSENT_ORDER.indexOf(a))[0];
  checks.push({ rule: 'consent', result: 'info', detail: consent === 'none'
    ? 'No user consent needed: contextual and request signals only.'
    : `Only reaches people who gave ${consent.replace('_', '-')} consent. The data platform enforces this.` });

  const status = checks.some(c => c.result === 'block') ? 'blocked' : checks.some(c => c.result === 'warn') ? 'warn' : 'pass';
  return { status, rule_text: describe(n), reach: r.range, consent_required: consent, modelled: isModelled(n), checks };
}

// ---------- helpers ----------
const getSeg = id => q('SELECT * FROM segments WHERE id=?').get(id);
const mustSeg = id => { const s = getSeg(id); if (!s) throw new ApiError(404, 'not_found', `No segment ${id}.`); return s; };
const rulesOf = (id, v) => v == null ? null : JSON.parse(q('SELECT rules FROM versions WHERE segment_id=? AND version=?').get(id, v).rules);
function audit(who, action, segId, version, detail) {
  q('INSERT INTO audit(at,actor,role,action,segment_id,version,detail) VALUES(?,?,?,?,?,?,?)').run(now(), who.user, who.role, action, segId, version ?? null, detail || '');
}
function nextId() {
  const n = Number(q(`SELECT v FROM meta WHERE k='next_id'`).get().v) + 1;
  q(`UPDATE meta SET v=? WHERE k='next_id'`).run(String(n));
  return 'seg_' + n;
}
function summary(s) {
  const rules = rulesOf(s.id, s.live_version ?? s.draft_version);
  const n = normalise(rules);
  return { id: s.id, name: s.name, owner: s.owner, team: s.team, status: s.status, live_version: s.live_version,
    draft_version: s.draft_version, signals: [...new Set(n.conds.map(c => c.signal))], rule_text: describe(n), reach: reach(n).range,
    live_campaigns: s.live_campaigns, updated_at: s.updated_at };
}
function detail(s) {
  const versions = q('SELECT version, created_by, created_at FROM versions WHERE segment_id=? ORDER BY version').all(s.id);
  const live = rulesOf(s.id, s.live_version), draft = rulesOf(s.id, s.draft_version);
  const n = normalise(live || draft);
  const consent = [...new Set(n.conds.map(c => SIG[c.signal].consent))].sort((a, b) => CONSENT_ORDER.indexOf(b) - CONSENT_ORDER.indexOf(a))[0];
  return { ...summary(s), description: s.description, rules: live, draft_rules: draft,
    draft_rule_text: live && draft ? describe(normalise(draft)) : null, consent_required: consent,
    modelled: isModelled(n), versions, created_at: s.created_at };
}
const need = (who, perm) => {
  if (!ALLOW[perm].includes(who.role)) throw new ApiError(403, 'forbidden', `Role "${who.role}" cannot do this.`,
    `Needs one of: ${ALLOW[perm].join(', ')}.`, { required_role: ALLOW[perm] });
};
const ownerOrAdmin = (who, s, verb) => {
  if (who.role !== 'admin' && who.user !== s.owner) throw new ApiError(403, 'forbidden', `Only the owner (${s.owner}) or an admin can ${verb} this segment.`, null, { required_role: ['owner', 'admin'] });
};
const str = (v, f, max = 120) => {
  if (v == null) return v;
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw new ApiError(400, 'invalid_field', `${f} must be a non-empty string of up to ${max} characters.`);
  return v.trim();
};

// ---------- handlers ----------
const routes = [];
const route = (method, re, fn) => routes.push({ method, re, fn });

route('GET', /^\/v1\/signals$/, ({ who }) => { need(who, 'read');
  return { data: SIGNALS.map(s => ({ id: s.id, label: s.label, kind: s.kind, source: s.source, taxonomy: s.taxonomy,
    values: Object.keys(s.values), value_labels: s.value_labels, consent: s.consent, allowed_use: s.allowed_use, sensitive: !!s.sensitive, modelled: !!s.modelled })) };
});

route('GET', /^\/v1\/segments$/, ({ who, url }) => { need(who, 'read');
  const p = url.searchParams, term = (p.get('q') || '').toLowerCase();
  let rows = q('SELECT * FROM segments ORDER BY updated_at DESC').all().map(summary);
  if (term) rows = rows.filter(s => (s.name + ' ' + s.id + ' ' + s.signals.join(' ') + ' ' + s.rule_text).toLowerCase().includes(term));
  if (p.get('signal')) rows = rows.filter(s => s.signals.includes(p.get('signal')));
  if (p.get('owner')) rows = rows.filter(s => s.owner === p.get('owner') || s.team === p.get('owner'));
  if (p.get('status')) rows = rows.filter(s => s.status === p.get('status'));
  return { data: rows, count: rows.length };
});

route('POST', /^\/v1\/segments:dry-run$/, ({ who, body }) => { need(who, 'write');
  const n = normalise(body.rules);
  return { rules: toRules(n), ...runChecks(n, body.segment_id) };
});

route('POST', /^\/v1\/segments$/, ({ who, body }) => { need(who, 'write');
  const name = str(body.name, 'name'); if (!name) throw new ApiError(400, 'invalid_field', 'name is required.');
  const n = normalise(body.rules), id = nextId(), t = now();
  tx(() => {
    q(`INSERT INTO segments VALUES(?,?,?,?,?,'draft',NULL,1,0,?,?)`).run(id, name, str(body.description, 'description', 500) || '', who.user, who.team, t, t);
    q('INSERT INTO versions VALUES(?,1,?,?,?)').run(id, JSON.stringify(toRules(n)), who.user, t);
    audit(who, 'segment.created', id, 1, 'Draft v1');
  });
  return [201, { segment: detail(getSeg(id)), checks: runChecks(n, id) }];
});

route('GET', /^\/v1\/segments\/(seg_\d+)$/, ({ who, m }) => { need(who, 'read'); return detail(mustSeg(m[1])); });

route('POST', /^\/v1\/segments\/(seg_\d+):fork$/, ({ who, m, body }) => { need(who, 'write');
  const src = mustSeg(m[1]); const rules = rulesOf(src.id, src.live_version ?? src.draft_version);
  const id = nextId(), t = now(), name = str(body.name, 'name') || `${src.name} (fork)`;
  tx(() => {
    q(`INSERT INTO segments VALUES(?,?,?,?,?,'draft',NULL,1,0,?,?)`).run(id, name, `Forked from ${src.id}. ${src.description || ''}`.trim(), who.user, who.team, t, t);
    q('INSERT INTO versions VALUES(?,1,?,?,?)').run(id, JSON.stringify(rules), who.user, t);
    audit(who, 'segment.forked', id, 1, `From ${src.id} v${src.live_version ?? src.draft_version}`);
  });
  return [201, { segment: detail(getSeg(id)) }];
});

route('PATCH', /^\/v1\/segments\/(seg_\d+)$/, ({ who, m, body }) => { need(who, 'write');
  const s = mustSeg(m[1]); ownerOrAdmin(who, s, 'edit');
  if (s.status === 'retired') throw new ApiError(409, 'retired', 'Retired segments cannot be edited. Fork it instead.');
  const t = now(); let version = s.draft_version;
  tx(() => {
    if (body.name != null || body.description != null)
      q('UPDATE segments SET name=COALESCE(?,name), description=COALESCE(?,description), updated_at=? WHERE id=?').run(str(body.name, 'name') ?? null, str(body.description, 'description', 500) ?? null, t, s.id);
    if (body.rules) {
      const n = normalise(body.rules);
      version = (q('SELECT MAX(version) v FROM versions WHERE segment_id=?').get(s.id).v) + 1;
      q('INSERT INTO versions VALUES(?,?,?,?,?)').run(s.id, version, JSON.stringify(toRules(n)), who.user, t);
      q('UPDATE segments SET draft_version=?, updated_at=? WHERE id=?').run(version, t, s.id);
    }
    audit(who, 'segment.edited', s.id, version, body.rules ? `Draft v${version}${s.live_version ? `; v${s.live_version} stays live` : ''}` : 'Name or description');
  });
  return { segment: detail(getSeg(s.id)) };
});

route('POST', /^\/v1\/segments\/(seg_\d+):publish$/, ({ who, m, body }) => { need(who, 'write');
  const s = mustSeg(m[1]);
  if (!s.draft_version) throw new ApiError(409, 'nothing_to_publish', `${s.id} has no draft version to publish.`);
  const n = normalise(rulesOf(s.id, s.draft_version));
  if (isModelled(n) && !['publisher', 'admin'].includes(who.role))
    throw new ApiError(403, 'forbidden', 'This segment uses a modelled signal. Data science (publisher) or an admin must publish it.', null, { required_role: ['publisher', 'admin'] });
  if (!isModelled(n)) ownerOrAdmin(who, s, 'publish');
  const result = runChecks(n, s.id);
  const blocking = result.checks.filter(c => c.result === 'block');
  const reason = typeof body.override_reason === 'string' && body.override_reason.trim().length >= 10 ? body.override_reason.trim() : null;
  if (blocking.length) {
    const hard = blocking.filter(c => !c.overridable);
    if (hard.length || who.role !== 'admin' || !reason)
      throw new ApiError(422, 'checks_failed', 'Publish blocked by policy checks.',
        hard.length ? 'These checks cannot be overridden.' : 'An admin can override with an override_reason of at least 10 characters.', { checks: result.checks });
  }
  const t = now();
  tx(() => {
    q(`UPDATE segments SET status='live', live_version=?, draft_version=NULL, updated_at=? WHERE id=?`).run(s.draft_version, t, s.id);
    q(`INSERT INTO changes(segment_id,version,op,at) VALUES(?,?,'upsert',?)`).run(s.id, s.draft_version, t);
    audit(who, blocking.length ? 'segment.published_with_override' : 'segment.published', s.id, s.draft_version, reason || `Checks: ${result.status}`);
  });
  return { segment: detail(getSeg(s.id)), checks: result, sync: 'Available to the ad server on its next GET /v1/sync.' };
});

route('POST', /^\/v1\/segments\/(seg_\d+):retire$/, ({ who, m }) => { need(who, 'write');
  const s = mustSeg(m[1]); ownerOrAdmin(who, s, 'retire');
  if (s.status === 'retired') throw new ApiError(409, 'already_retired', `${s.id} is already retired.`);
  if (s.live_campaigns > 0) throw new ApiError(409, 'in_use', `${s.live_campaigns} live campaigns use ${s.id}.`, 'Move those campaigns to another segment first.', { live_campaigns: s.live_campaigns });
  const t = now();
  tx(() => {
    q(`UPDATE segments SET status='retired', draft_version=NULL, updated_at=? WHERE id=?`).run(t, s.id);
    if (s.live_version) q(`INSERT INTO changes(segment_id,version,op,at) VALUES(?,?,'retire',?)`).run(s.id, s.live_version, t);
    audit(who, 'segment.retired', s.id, s.live_version, '');
  });
  return { segment: detail(getSeg(s.id)) };
});

route('GET', /^\/v1\/sync$/, ({ who, url }) => { need(who, 'sync');
  const since = url.searchParams.get('since') || 'c_0';
  if (!/^c_\d+$/.test(since)) throw new ApiError(400, 'invalid_cursor', 'since must look like c_123.');
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 500);
  const rows = q('SELECT * FROM changes WHERE cursor > ? ORDER BY cursor LIMIT ?').all(Number(since.slice(2)), limit);
  const last = rows.length ? rows[rows.length - 1].cursor : Number(since.slice(2));
  const more = !!q('SELECT 1 FROM changes WHERE cursor > ? LIMIT 1').get(last);
  return { next_cursor: 'c_' + last, has_more: more, changes: rows.map(c => c.op === 'retire'
    ? { cursor: 'c_' + c.cursor, id: c.segment_id, op: 'retire', at: c.at }
    : { cursor: 'c_' + c.cursor, id: c.segment_id, version: c.version, op: 'upsert', rules: rulesOf(c.segment_id, c.version), at: c.at }) };
});

route('GET', /^\/v1\/segments\/(seg_\d+)\/audit$/, ({ who, m }) => { need(who, 'audit'); mustSeg(m[1]);
  return { data: q('SELECT * FROM audit WHERE segment_id=? ORDER BY id DESC').all(m[1]) };
});
route('GET', /^\/v1\/audit$/, ({ who }) => { need(who, 'audit');
  return { data: q('SELECT * FROM audit ORDER BY id DESC LIMIT 100').all() };
});
route('POST', /^\/v1\/demo:reset$/, ({ who }) => { need(who, 'audit'); seed(); return { reset: true }; });

// ---------- HTTP plumbing ----------
const hits = new Map(); // simple per-caller rate limit: 120 requests a minute
function limited(key) {
  const t = Date.now(), h = (hits.get(key) || []).filter(x => t - x < 60_000);
  h.push(t); hits.set(key, h); return h.length > 120;
}
function send(res, status, obj, extra = {}) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
  res.end(body);
}
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS' };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const reqId = 'req_' + Math.random().toString(36).slice(2, 12);
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(INDEX);
  }
  if (url.pathname === '/healthz') return send(res, 200, { ok: true });
  const err = (status, code, message, detail, extra) => send(res, status, { error: { code, message, detail: detail || null, ...extra }, request_id: reqId }, { ...CORS, 'X-Request-Id': reqId });
  if (!url.pathname.startsWith('/v1/')) return err(404, 'not_found', 'No such page.');

  const tok = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const who = TOKENS[tok];
  if (!who) return err(401, 'unauthenticated', 'Send Authorization: Bearer <token>.', `Demo tokens: ${Object.keys(TOKENS).join(', ')}`);
  if (limited(tok + req.socket.remoteAddress)) return err(429, 'rate_limited', 'Too many requests. Limit is 120 a minute per caller.');

  const r = routes.find(x => x.method === req.method && x.re.test(url.pathname));
  if (!r) return err(404, 'not_found', `No endpoint ${req.method} ${url.pathname}.`);

  let raw = '';
  req.on('data', c => { raw += c; if (raw.length > 32_000) { req.destroy(); } });
  req.on('end', () => {
    let body = {};
    if (raw) { try { body = JSON.parse(raw); } catch { return err(400, 'invalid_json', 'Body is not valid JSON.'); } }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return err(400, 'invalid_json', 'Body must be a JSON object.');
    try {
      const out = r.fn({ who, url, body, m: url.pathname.match(r.re) });
      const [status, obj] = Array.isArray(out) ? out : [200, out];
      send(res, status, obj, { ...CORS, 'X-Request-Id': reqId });
    } catch (e) {
      if (e instanceof ApiError) return err(e.status, e.code, e.message, e.detail, e.extra);
      console.error(e); err(500, 'internal', 'Something went wrong.');
    }
  });
});
server.listen(PORT, () => console.log(`Segments API on :${PORT}, db ${DB_PATH}`));
