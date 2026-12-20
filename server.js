'use strict';
// Segments API: a working implementation of the design in the case study.
// Node 22+. Storage: Postgres when DATABASE_URL is set, otherwise a SQLite file.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const DB = require('./db');
const { SIGNALS, SEED_SEGMENTS, SEED_CAMPAIGNS, USERS, SERVICE_KEYS, DEMO_PASSWORD, MIN_REACH } = require('./seed');
const reachModel = require('./reach');
const { addHistory } = require('./history');
const analytics = require('./analytics');

const PORT = Number(process.env.PORT) || 3000;
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const SESSION_HOURS = 12;
const PAGE_MAX = 100;

const ROLES = ['viewer', 'creator', 'publisher', 'admin'];
const ALLOW = {
  read: ['viewer', 'creator', 'publisher', 'admin'],
  write: ['creator', 'publisher', 'admin'],
  sync: ['ad_server'],
  admin: ['admin']
};

const db = DB.open();
const now = () => new Date().toISOString();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `scrypt$${salt}$${crypto.scryptSync(pw, salt, 32).toString('hex')}`;
}
function checkPassword(pw, stored) {
  const [, salt, hash] = String(stored).split('$');
  if (!salt || !hash) return false;
  const a = crypto.scryptSync(pw, salt, 32), b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

class ApiError extends Error {
  constructor(status, code, message, detail, extra) { super(message); Object.assign(this, { status, code, detail, extra }); }
}

// ---------- seed ----------
async function seed() {
  const t = now();
  const pw = hashPassword(DEMO_PASSWORD);
  await db.tx(async q => {
    await DB.wipe(q, db.kind);
    for (const u of USERS) await q.run('INSERT INTO users VALUES(?,?,?,?,?,1,?)', [u.id, u.name, u.team, u.role, pw, t]);
    for (const k of SERVICE_KEYS) await q.run('INSERT INTO api_keys VALUES(?,?,?,?)', [sha(k.key), k.name, k.role, k.team]);
    for (const s of SEED_SEGMENTS) {
      const live = s.status === 'live';
      await q.run('INSERT INTO segments VALUES(?,?,?,?,?,?,?,?,?,?,?)', [s.id, s.name, nameKey(s.name), s.description, s.owner, s.team, s.status, live ? 1 : null, live ? null : 1, t, t]);
      await q.run('INSERT INTO versions VALUES(?,1,?,?,?)', [s.id, JSON.stringify(s.rules), s.owner, t]);
      if (live) await q.run(`INSERT INTO changes(segment_id,version,op,at) VALUES(?,1,'upsert',?)`, [s.id, t]);
      await q.run('INSERT INTO audit(at,actor,role,action,segment_id,version,detail) VALUES(?,?,?,?,?,1,?)', [t, 'migration', 'system', 'segment.migrated', s.id, 'Imported from legacy tooling']);
    }
    let n = 100;
    for (const c of SEED_CAMPAIGNS) await q.run('INSERT INTO campaigns VALUES(?,?,?,?,?,?,?,?,?)', ['cmp_' + (++n), c.name, c.advertiser, c.status, c.segment_id, c.owner, c.team, t, t]);
    await q.run(`INSERT INTO meta VALUES('next_segment','3000')`);
    await q.run(`INSERT INTO meta VALUES('next_campaign',?)`, [String(n)]);
    await addHistory(q, SEED_SEGMENTS, await q.all('SELECT id, segment_id FROM campaigns ORDER BY id'), USERS);
  });
}
// Databases seeded before analytics existed get the seeded history added,
// touching only the seed rows, so nothing a person created is changed.
async function backfillHistory() {
  if (await db.get(`SELECT v FROM meta WHERE k='history_start'`)) return;
  const ids = new Set((await db.all('SELECT id FROM segments')).map(r => r.id));
  const segs = SEED_SEGMENTS.filter(s => ids.has(s.id));
  if (!segs.length) return;
  const last = 'cmp_' + (100 + SEED_CAMPAIGNS.length);
  const camps = (await db.all('SELECT id, segment_id FROM campaigns ORDER BY id')).filter(c => c.id.length === last.length && c.id <= last);
  await db.tx(q => addHistory(q, segs, camps, USERS));
}

// ---------- signals, rules and checks ----------
const SIG = Object.fromEntries(SIGNALS.map(s => [s.id, s]));
const CONSENT_ORDER = ['none', 'analytics', 'personalised_ads', 'explicit'];
const nameKey = s => s.trim().toLowerCase().replace(/\s+/g, ' ');

// Rules: { "all": [cond, ...] } or { "any": [cond, ...] }
// cond: { "signal": id, "in": [values] } | { "signal": id, "eq": value } | { "signal": id, "not_in": [values] }
function normalise(rules) {
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) throw new ApiError(400, 'invalid_rules', 'rules must be an object with "all" or "any".');
  const mode = Array.isArray(rules.all) ? 'all' : Array.isArray(rules.any) ? 'any' : null;
  if (!mode || !rules[mode].length) throw new ApiError(400, 'invalid_rules', 'rules needs a non-empty "all" or "any" array.');
  if (rules[mode].length > 10) throw new ApiError(400, 'invalid_rules', 'At most 10 conditions per segment.');
  const conds = rules[mode].map((c, i) => {
    const s = c && SIG[c.signal];
    if (!s) throw new ApiError(400, 'unknown_signal', `Condition ${i + 1}: unknown signal "${c && c.signal}".`, 'GET /v1/signals lists the signals you can use.');
    const op = ['in', 'eq', 'not_in'].find(o => o in c);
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
const consentOf = n => n.conds.map(c => SIG[c.signal].consent).sort((a, b) => CONSENT_ORDER.indexOf(b) - CONSENT_ORDER.indexOf(a))[0];
const BANDS = [[50e3, '<50K'], [1e5, '50K–100K'], [5e5, '100K–500K'], [1e6, '500K–1M'], [5e6, '1M–5M'], [1e7, '5M–10M'], [Infinity, '10M+']];
function reach(n) {
  const r = reachModel.estimate(n, consentOf(n));
  return { users: r.users, range: BANDS.find(b => r.users < b[0])[1] };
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

async function runChecks(q, n, excludeId) {
  const checks = [];
  const sigs = [...new Set(n.conds.map(c => c.signal))].map(id => SIG[id]);
  const audience = sigs.some(s => s.kind === 'audience');

  // 1. sensitive signals, including contextual proxies joined with user data
  const sens = sigs.filter(s => s.sensitive);
  const proxy = audience && n.conds.some(c => c.op === 'in' && (SIG[c.signal].sensitive_values || []).some(v => c.values.includes(v)));
  if (sens.length) checks.push({ rule: 'sensitive_signals', result: 'block', overridable: false,
    detail: `${sens.map(s => s.label).join(', ')} is a special category (GDPR Art. 9, DPDP Act). Not allowed for targeting.` });
  else if (proxy) checks.push({ rule: 'sensitive_signals', result: 'block', overridable: false,
    detail: 'Medical health pages combined with user-level signals.', suggestion: 'Remove user-level signals.' });
  else checks.push({ rule: 'sensitive_signals', result: 'pass' });

  // 2. purpose limitation
  const wrongUse = sigs.filter(s => s.allowed_use !== 'ads');
  if (wrongUse.length) checks.push({ rule: 'purpose', result: 'block', overridable: false,
    detail: `${wrongUse.map(s => s.label).join(', ')} is analytics-only. Not allowed for ads.` });
  else checks.push({ rule: 'purpose', result: 'pass' });

  // 3. minimum size (estimated on consented users only)
  const r = reach(n);
  if (r.users < MIN_REACH) checks.push({ rule: 'min_size', result: 'block', overridable: true,
    detail: `Estimated reach ${r.range} is below the ${MIN_REACH / 1000}K minimum.`, suggestion: 'Remove a condition or add values.' });
  else checks.push({ rule: 'min_size', result: 'pass' });

  // 4. near-duplicates among live segments
  let best = null;
  const live = await q.all(`SELECT s.id, s.name, v.rules FROM segments s JOIN versions v ON v.segment_id = s.id AND v.version = s.live_version WHERE s.status = 'live'`);
  for (const s of live) {
    if (s.id === excludeId) continue;
    const sim = similarity(n, normalise(JSON.parse(s.rules)));
    if (!best || sim > best.sim) best = { id: s.id, name: s.name, sim };
  }
  if (best && best.sim >= 0.6) checks.push({ rule: 'near_duplicate', result: 'warn', overridable: true,
    detail: `${Math.round(best.sim * 100)}% overlap with '${best.name}' (${best.id}).`, suggestion: 'Copy the existing segment instead.', similar_to: best.id });
  else checks.push({ rule: 'near_duplicate', result: 'pass' });

  // 5. consent: a segment inherits the strictest tag of its signals
  const consent = consentOf(n);
  checks.push({ rule: 'consent', result: 'info', detail: consent === 'none' ? 'None required.' : `Requires ${consent.replace('_', '-')} consent. Reach counts consented users only.` });

  const status = checks.some(c => c.result === 'block') ? 'blocked' : checks.some(c => c.result === 'warn') ? 'warn' : 'pass';
  return { status, rule_text: describe(n), reach: r.range, reach_method: reachModel.METHOD, consent_required: consent, modelled: isModelled(n), checks };
}

// ---------- helpers ----------
const mustSeg = async (q, id) => { const s = await q.get('SELECT * FROM segments WHERE id=?', [id]); if (!s) throw new ApiError(404, 'not_found', `No segment ${id}.`); return s; };
const mustCmp = async (q, id) => { const c = await q.get('SELECT * FROM campaigns WHERE id=?', [id]); if (!c) throw new ApiError(404, 'not_found', `No campaign ${id}.`); return c; };
const rulesOf = async (q, id, v) => { if (v == null) return null; const r = await q.get('SELECT rules FROM versions WHERE segment_id=? AND version=?', [id, v]); return r ? JSON.parse(r.rules) : null; };
const inUse = async (q, id) => Number((await q.get(`SELECT COUNT(*) AS n FROM campaigns WHERE segment_id=? AND status IN ('active','paused')`, [id])).n);
const audit = (q, who, action, { seg = null, cmp = null, version = null, detail = '' } = {}) =>
  q.run('INSERT INTO audit(at,actor,role,action,segment_id,campaign_id,version,detail) VALUES(?,?,?,?,?,?,?,?)', [now(), who.user, who.role, action, seg, cmp, version, detail]);
async function nextId(q, key, prefix) {
  const n = Number((await q.get('SELECT v FROM meta WHERE k=?', [key])).v) + 1;
  await q.run('UPDATE meta SET v=? WHERE k=?', [String(n), key]);
  return prefix + n;
}
async function assertNameFree(q, name, selfId) {
  const hit = await q.get(`SELECT id FROM segments WHERE name_key=? AND status <> 'retired' AND id <> ?`, [nameKey(name), selfId || '']);
  if (hit) throw new ApiError(409, 'name_taken', `A segment named "${name}" already exists (${hit.id}).`, 'Use a different name.', { existing_id: hit.id });
}
async function freeName(q, base) {
  for (let i = 1; ; i++) { const n = i === 1 ? base : `${base} ${i}`; if (!(await q.get(`SELECT 1 AS x FROM segments WHERE name_key=? AND status <> 'retired'`, [nameKey(n)]))) return n; }
}
const camp = c => ({ id: c.id, name: c.name, advertiser: c.advertiser, status: c.status, segment_id: c.segment_id, owner: c.owner, team: c.team, updated_at: c.updated_at });

async function summary(q, s, counts) {
  const n = normalise(await rulesOf(q, s.id, s.live_version ?? s.draft_version));
  return { id: s.id, name: s.name, owner: s.owner, team: s.team, status: s.status, live_version: s.live_version,
    draft_version: s.draft_version, signals: [...new Set(n.conds.map(c => c.signal))], rule_text: describe(n), reach: reach(n).range,
    consent_required: consentOf(n), live_campaigns: counts ? (counts[s.id] || 0) : await inUse(q, s.id), updated_at: s.updated_at };
}
async function detail(q, s) {
  const versions = await q.all('SELECT version, created_by, created_at FROM versions WHERE segment_id=? ORDER BY version', [s.id]);
  const live = await rulesOf(q, s.id, s.live_version), draft = await rulesOf(q, s.id, s.draft_version);
  const n = normalise(live || draft);
  const campaigns = (await q.all('SELECT * FROM campaigns WHERE segment_id=? ORDER BY updated_at DESC', [s.id])).map(camp);
  return { ...(await summary(q, s)), description: s.description, rules: live, draft_rules: draft,
    draft_rule_text: live && draft ? describe(normalise(draft)) : null, modelled: isModelled(n), reach_method: reachModel.METHOD,
    versions: versions.map(v => ({ ...v, version: Number(v.version) })), campaigns, created_at: s.created_at };
}
// Analytics inputs: every check run, and daily API call counts.
const logRun = (who, segId, stage, result) => db.tx(q => q.run('INSERT INTO check_runs(at,actor,team,segment_id,stage,status,blocked) VALUES(?,?,?,?,?,?,?)',
  [now(), who.user, who.team, segId || null, stage, result.status, result.checks.filter(c => c.result === 'block').map(c => c.rule).join(',')])).catch(e => console.error(e));
const countCall = status => db.tx(q => q.run(`INSERT INTO api_stats VALUES(?,1,?,?) ON CONFLICT(day) DO UPDATE SET total=api_stats.total+1,
  client_errors=api_stats.client_errors+excluded.client_errors, server_errors=api_stats.server_errors+excluded.server_errors`,
  [now().slice(0, 10), status >= 400 && status < 500 ? 1 : 0, status >= 500 ? 1 : 0])).catch(e => console.error(e));
const need = (who, perm) => {
  if (!ALLOW[perm].includes(who.role)) throw new ApiError(403, 'forbidden', `Role "${who.role}" cannot do this.`,
    `Needs one of: ${ALLOW[perm].join(', ')}.`, { required_role: ALLOW[perm] });
};
const teamOrAdmin = (who, obj, verb, kind = 'segment') => {
  if (who.role !== 'admin' && who.team !== obj.team) throw new ApiError(403, 'forbidden', `Only the ${obj.team} team or an admin can ${verb} this ${kind}.`, null, { required_role: [`team:${obj.team}`, 'admin'] });
};
const str = (v, f, max = 120) => {
  if (v == null) return v;
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw new ApiError(400, 'invalid_field', `${f} must be a non-empty string of up to ${max} characters.`);
  return v.trim();
};
const page = url => {
  const p = Math.max(1, Math.floor(Number(url.searchParams.get('page')) || 1));
  const size = Math.min(PAGE_MAX, Math.max(1, Math.floor(Number(url.searchParams.get('page_size')) || 20)));
  return { p, size };
};
const paged = (rows, { p, size }) => ({ data: rows.slice((p - 1) * size, p * size), count: rows.length, page: p, page_size: size, pages: Math.max(1, Math.ceil(rows.length / size)) });
const publicUser = u => ({ id: u.id, name: u.name, team: u.team, role: u.role, active: !!Number(u.active) });

// ---------- handlers ----------
const routes = [];
const route = (method, re, fn, opts = {}) => routes.push({ method, re, fn, ...opts });

// Sign-in
route('POST', /^\/v1\/auth\/login$/, async ({ body }) => {
  const u = await db.get('SELECT * FROM users WHERE id=?', [String(body.username || '').trim().toLowerCase()]);
  if (!u || !Number(u.active) || !checkPassword(String(body.password || ''), u.password_hash))
    throw new ApiError(401, 'invalid_credentials', 'Wrong username or password.');
  const token = 'sess_' + crypto.randomBytes(24).toString('base64url');
  const expires = new Date(Date.now() + SESSION_HOURS * 3600e3).toISOString();
  await db.run('DELETE FROM sessions WHERE expires_at < ?', [now()]);
  await db.run('INSERT INTO sessions VALUES(?,?,?,?)', [sha(token), u.id, expires, now()]);
  return { token, expires_at: expires, user: publicUser(u) };
}, { public: true });
route('POST', /^\/v1\/auth\/logout$/, async ({ who }) => { if (who.token) await db.run('DELETE FROM sessions WHERE token_hash=?', [sha(who.token)]); return { signed_out: true }; });
route('GET', /^\/v1\/me$/, async ({ who }) => ({ id: who.user, name: who.name, team: who.team, role: who.role, kind: who.kind }));

// Users (admin)
route('GET', /^\/v1\/users$/, async ({ who }) => { need(who, 'admin'); return { data: (await db.all('SELECT * FROM users ORDER BY id')).map(publicUser) }; });
route('POST', /^\/v1\/users$/, async ({ who, body }) => { need(who, 'admin');
  const id = String(body.username || '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9._-]{1,30}$/.test(id)) throw new ApiError(400, 'invalid_field', 'username must be 2–31 lowercase letters, digits, dots, dashes or underscores.');
  if (!ROLES.includes(body.role)) throw new ApiError(400, 'invalid_field', `role must be one of: ${ROLES.join(', ')}.`);
  if (typeof body.password !== 'string' || body.password.length < 8) throw new ApiError(400, 'invalid_field', 'password must be at least 8 characters.');
  const name = str(body.name, 'name') || id, team = str(body.team, 'team', 40);
  if (!team) throw new ApiError(400, 'invalid_field', 'team is required.');
  if (await db.get('SELECT 1 AS x FROM users WHERE id=?', [id])) throw new ApiError(409, 'user_exists', `User ${id} already exists.`);
  await db.tx(async q => {
    await q.run('INSERT INTO users VALUES(?,?,?,?,?,1,?)', [id, name, team, body.role, hashPassword(body.password), now()]);
    await audit(q, who, 'user.created', { detail: `${id} (${body.role}, ${team})` });
  });
  return [201, { user: publicUser(await db.get('SELECT * FROM users WHERE id=?', [id])) }];
});
route('PATCH', /^\/v1\/users\/([a-z0-9._-]+)$/, async ({ who, m, body }) => { need(who, 'admin');
  const u = await db.get('SELECT * FROM users WHERE id=?', [m[1]]);
  if (!u) throw new ApiError(404, 'not_found', `No user ${m[1]}.`);
  if (body.role != null && !ROLES.includes(body.role)) throw new ApiError(400, 'invalid_field', `role must be one of: ${ROLES.join(', ')}.`);
  if (body.password != null && (typeof body.password !== 'string' || body.password.length < 8)) throw new ApiError(400, 'invalid_field', 'password must be at least 8 characters.');
  if (u.id === who.user && (body.active === false || (body.role && body.role !== 'admin'))) throw new ApiError(409, 'self_lockout', 'You cannot deactivate or demote yourself.');
  await db.tx(async q => {
    await q.run('UPDATE users SET role=COALESCE(?,role), team=COALESCE(?,team), active=COALESCE(?,active), password_hash=COALESCE(?,password_hash) WHERE id=?',
      [body.role ?? null, str(body.team, 'team', 40) ?? null, body.active == null ? null : (body.active ? 1 : 0), body.password ? hashPassword(body.password) : null, u.id]);
    if (body.active === false || body.password || body.role) await q.run('DELETE FROM sessions WHERE user_id=?', [u.id]);
    await audit(q, who, 'user.updated', { detail: `${u.id}: ${Object.keys(body).filter(k => k !== 'password').concat(body.password ? ['password'] : []).join(', ')}` });
  });
  return { user: publicUser(await db.get('SELECT * FROM users WHERE id=?', [u.id])) };
});

// Signals
route('GET', /^\/v1\/signals$/, async ({ who }) => { need(who, 'read');
  return { data: SIGNALS.map(s => ({ id: s.id, label: s.label, kind: s.kind, scope: s.scope, source: s.source, taxonomy: s.taxonomy,
    values: Object.keys(s.values), value_labels: s.value_labels, consent: s.consent, allowed_use: s.allowed_use, sensitive: !!s.sensitive, modelled: !!s.modelled })) };
});

// Segments
route('GET', /^\/v1\/segments$/, async ({ who, url }) => { need(who, 'read');
  const p = url.searchParams, term = (p.get('q') || '').toLowerCase();
  const counts = Object.fromEntries((await db.all(`SELECT segment_id, COUNT(*) AS n FROM campaigns WHERE status IN ('active','paused') GROUP BY segment_id`)).map(r => [r.segment_id, Number(r.n)]));
  let rows = [];
  for (const s of await db.all('SELECT * FROM segments ORDER BY updated_at DESC, name ASC')) rows.push(await summary(db, s, counts));
  if (term) rows = rows.filter(s => (s.name + ' ' + s.id + ' ' + s.signals.join(' ') + ' ' + s.rule_text).toLowerCase().includes(term));
  if (p.get('signal')) rows = rows.filter(s => s.signals.includes(p.get('signal')));
  if (p.get('owner')) rows = rows.filter(s => s.owner === p.get('owner') || s.team === p.get('owner'));
  if (p.get('status')) rows = rows.filter(s => s.status === p.get('status'));
  return paged(rows, page(url));
});

route('POST', /^\/v1\/segments:dry-run$/, async ({ who, body }) => { need(who, 'write');
  const n = normalise(body.rules), result = await runChecks(db, n, body.segment_id);
  await logRun(who, body.segment_id, 'dry_run', result);
  return { rules: toRules(n), ...result };
});

route('POST', /^\/v1\/segments$/, async ({ who, body }) => { need(who, 'write');
  const name = str(body.name, 'name'); if (!name) throw new ApiError(400, 'invalid_field', 'name is required.');
  const n = normalise(body.rules), t = now();
  const id = await db.tx(async q => {
    await assertNameFree(q, name);
    const id = await nextId(q, 'next_segment', 'seg_');
    await q.run(`INSERT INTO segments VALUES(?,?,?,?,?,?,'draft',NULL,1,?,?)`, [id, name, nameKey(name), str(body.description, 'description', 500) || '', who.user, who.team, t, t]);
    await q.run('INSERT INTO versions VALUES(?,1,?,?,?)', [id, JSON.stringify(toRules(n)), who.user, t]);
    await audit(q, who, 'segment.created', { seg: id, version: 1, detail: 'Draft v1' });
    return id;
  });
  const checks = await runChecks(db, n, id);
  await logRun(who, id, 'create', checks);
  return [201, { segment: await detail(db, await mustSeg(db, id)), checks }];
});

route('GET', /^\/v1\/segments\/(seg_\d+)$/, async ({ who, m }) => { need(who, 'read'); return detail(db, await mustSeg(db, m[1])); });

route('POST', /^\/v1\/segments\/(seg_\d+):fork$/, async ({ who, m, body }) => { need(who, 'write');
  const src = await mustSeg(db, m[1]); const rules = await rulesOf(db, src.id, src.live_version ?? src.draft_version), t = now();
  const id = await db.tx(async q => {
    let name = str(body.name, 'name');
    if (name) await assertNameFree(q, name); else name = await freeName(q, `${src.name} (copy)`);
    const id = await nextId(q, 'next_segment', 'seg_');
    await q.run(`INSERT INTO segments VALUES(?,?,?,?,?,?,'draft',NULL,1,?,?)`, [id, name, nameKey(name), `Copied from ${src.id}. ${src.description || ''}`.trim(), who.user, who.team, t, t]);
    await q.run('INSERT INTO versions VALUES(?,1,?,?,?)', [id, JSON.stringify(rules), who.user, t]);
    await audit(q, who, 'segment.forked', { seg: id, version: 1, detail: `From ${src.id} v${src.live_version ?? src.draft_version}` });
    return id;
  });
  return [201, { segment: await detail(db, await mustSeg(db, id)) }];
});

route('PATCH', /^\/v1\/segments\/(seg_\d+)$/, async ({ who, m, body }) => { need(who, 'write');
  const s = await mustSeg(db, m[1]); teamOrAdmin(who, s, 'edit');
  if (s.status === 'retired') throw new ApiError(409, 'retired', 'Retired segments cannot be edited. Copy it instead.');
  const t = now();
  await db.tx(async q => {
    const name = str(body.name, 'name');
    if (name) await assertNameFree(q, name, s.id);
    if (name != null || body.description != null)
      await q.run('UPDATE segments SET name=COALESCE(?,name), name_key=COALESCE(?,name_key), description=COALESCE(?,description), updated_at=? WHERE id=?', [name ?? null, name ? nameKey(name) : null, str(body.description, 'description', 500) ?? null, t, s.id]);
    let version = s.draft_version;
    if (body.rules) {
      const n = normalise(body.rules);
      if (s.draft_version && s.live_version) await q.run('DELETE FROM versions WHERE segment_id=? AND version=?', [s.id, s.draft_version]); // replace an unpublished draft
      if (s.draft_version && !s.live_version) {
        await q.run('UPDATE versions SET rules=?, created_by=?, created_at=? WHERE segment_id=? AND version=?', [JSON.stringify(toRules(n)), who.user, t, s.id, s.draft_version]);
      } else {
        version = Number((await q.get('SELECT MAX(version) AS v FROM versions WHERE segment_id=?', [s.id])).v) + 1;
        await q.run('INSERT INTO versions VALUES(?,?,?,?,?)', [s.id, version, JSON.stringify(toRules(n)), who.user, t]);
        await q.run('UPDATE segments SET draft_version=?, updated_at=? WHERE id=?', [version, t, s.id]);
      }
    }
    await audit(q, who, 'segment.edited', { seg: s.id, version, detail: body.rules ? `Draft v${version}${s.live_version ? `; v${s.live_version} stays live` : ''}` : 'Name or description' });
  });
  return { segment: await detail(db, await mustSeg(db, s.id)) };
});

route('DELETE', /^\/v1\/segments\/(seg_\d+)\/draft$/, async ({ who, m }) => { need(who, 'write');
  const s = await mustSeg(db, m[1]); teamOrAdmin(who, s, 'discard the draft of');
  if (!s.draft_version) throw new ApiError(409, 'no_draft', `${s.id} has no draft.`);
  const deleted = !s.live_version;
  await db.tx(async q => {
    if (deleted) { await q.run('DELETE FROM versions WHERE segment_id=?', [s.id]); await q.run('DELETE FROM segments WHERE id=?', [s.id]); }
    else { await q.run('DELETE FROM versions WHERE segment_id=? AND version=?', [s.id, s.draft_version]); await q.run('UPDATE segments SET draft_version=NULL, updated_at=? WHERE id=?', [now(), s.id]); }
    await audit(q, who, 'segment.draft_discarded', { seg: s.id, version: s.draft_version, detail: deleted ? 'Never published; segment deleted' : `Live v${s.live_version} unchanged` });
  });
  return { discarded: true, deleted, segment: deleted ? null : await detail(db, await mustSeg(db, s.id)) };
});

async function goLive(who, s, version, body, action) {
  const n = normalise(await rulesOf(db, s.id, version));
  if (isModelled(n) && !['publisher', 'admin'].includes(who.role))
    throw new ApiError(403, 'forbidden', 'Uses a modelled signal. Requires publisher or admin to publish.', null, { required_role: ['publisher', 'admin'] });
  if (!isModelled(n)) teamOrAdmin(who, s, 'publish');
  const result = await runChecks(db, n, s.id);
  await logRun(who, s.id, 'publish', result);
  const blocking = result.checks.filter(c => c.result === 'block');
  const reason = typeof body.override_reason === 'string' && body.override_reason.trim().length >= 10 ? body.override_reason.trim() : null;
  if (blocking.length) {
    const hard = blocking.filter(c => !c.overridable);
    if (hard.length || who.role !== 'admin' || !reason)
      throw new ApiError(422, 'checks_failed', 'Publish blocked by policy checks.',
        hard.length ? 'These checks cannot be overridden.' : 'An admin can override with an override_reason of at least 10 characters.', { checks: result.checks });
  }
  const t = now();
  await db.tx(async q => {
    const draft = action === 'publish' ? null : s.draft_version;
    await q.run(`UPDATE segments SET status='live', live_version=?, draft_version=?, updated_at=? WHERE id=?`, [version, draft, t, s.id]);
    await q.run(`INSERT INTO changes(segment_id,version,op,at) VALUES(?,?,'upsert',?)`, [s.id, version, t]);
    await audit(q, who, blocking.length ? `segment.${action}_with_override` : `segment.${action}`, { seg: s.id, version, detail: reason || (action === 'rolled_back' ? `From v${s.live_version}` : `Checks: ${result.status}`) });
  });
  return { segment: await detail(db, await mustSeg(db, s.id)), checks: result };
}
route('POST', /^\/v1\/segments\/(seg_\d+):publish$/, async ({ who, m, body }) => { need(who, 'write');
  const s = await mustSeg(db, m[1]);
  if (!s.draft_version) throw new ApiError(409, 'nothing_to_publish', `${s.id} has no draft version to publish.`);
  return { ...(await goLive(who, s, s.draft_version, body, 'publish')), sync: 'Available to the ad server on its next GET /v1/sync.' };
});
route('POST', /^\/v1\/segments\/(seg_\d+):rollback$/, async ({ who, m, body }) => { need(who, 'write');
  const s = await mustSeg(db, m[1]);
  if (s.status !== 'live') throw new ApiError(409, 'not_live', `${s.id} is not live.`);
  const v = Number(body.version);
  if (!Number.isInteger(v) || v === s.draft_version || !(await rulesOf(db, s.id, v))) throw new ApiError(400, 'invalid_field', 'version must be an earlier published version of this segment.');
  if (v === s.live_version) throw new ApiError(409, 'already_live', `v${v} is already live.`);
  return goLive(who, s, v, body, 'rolled_back');
});

route('POST', /^\/v1\/segments\/(seg_\d+):retire$/, async ({ who, m }) => { need(who, 'write');
  const s = await mustSeg(db, m[1]); teamOrAdmin(who, s, 'retire');
  if (s.status === 'retired') throw new ApiError(409, 'already_retired', `${s.id} is already retired.`);
  const used = await inUse(db, s.id);
  if (used > 0) throw new ApiError(409, 'in_use', `${used} campaign${used > 1 ? 's' : ''} use ${s.id}.`, 'End those campaigns or move them to another segment first.', { live_campaigns: used });
  const t = now();
  await db.tx(async q => {
    await q.run(`UPDATE segments SET status='retired', draft_version=NULL, updated_at=? WHERE id=?`, [t, s.id]);
    if (s.live_version) await q.run(`INSERT INTO changes(segment_id,version,op,at) VALUES(?,?,'retire',?)`, [s.id, s.live_version, t]);
    await audit(q, who, 'segment.retired', { seg: s.id, version: s.live_version });
  });
  return { segment: await detail(db, await mustSeg(db, s.id)) };
});

// Campaigns
route('GET', /^\/v1\/campaigns$/, async ({ who, url }) => { need(who, 'read');
  const p = url.searchParams, term = (p.get('q') || '').toLowerCase();
  let rows = await db.all('SELECT c.*, s.name AS segment_name FROM campaigns c LEFT JOIN segments s ON s.id = c.segment_id ORDER BY c.updated_at DESC, c.id DESC');
  if (term) rows = rows.filter(c => `${c.name} ${c.advertiser} ${c.id} ${c.segment_name}`.toLowerCase().includes(term));
  if (p.get('status')) rows = rows.filter(c => c.status === p.get('status'));
  if (p.get('segment_id')) rows = rows.filter(c => c.segment_id === p.get('segment_id'));
  return paged(rows.map(c => ({ ...camp(c), segment_name: c.segment_name })), page(url));
});
route('GET', /^\/v1\/campaigns\/(cmp_\d+)$/, async ({ who, m }) => { need(who, 'read'); return camp(await mustCmp(db, m[1])); });
async function liveSegment(id) {
  const s = await db.get('SELECT * FROM segments WHERE id=?', [String(id || '')]);
  if (!s) throw new ApiError(400, 'invalid_field', 'segment_id must be an existing segment.');
  if (s.status !== 'live') throw new ApiError(409, 'segment_not_live', `${s.id} is ${s.status}. Only live segments can be attached.`);
  return s;
}
route('POST', /^\/v1\/campaigns$/, async ({ who, body }) => { need(who, 'write');
  const name = str(body.name, 'name'), advertiser = str(body.advertiser, 'advertiser');
  if (!name || !advertiser) throw new ApiError(400, 'invalid_field', 'name and advertiser are required.');
  const s = await liveSegment(body.segment_id), t = now();
  const id = await db.tx(async q => {
    const id = await nextId(q, 'next_campaign', 'cmp_');
    await q.run(`INSERT INTO campaigns VALUES(?,?,?,'active',?,?,?,?,?)`, [id, name, advertiser, s.id, who.user, who.team, t, t]);
    await audit(q, who, 'campaign.created', { seg: s.id, cmp: id, version: s.live_version, detail: `${name} (${advertiser})` });
    return id;
  });
  return [201, { campaign: camp(await mustCmp(db, id)) }];
});
route('PATCH', /^\/v1\/campaigns\/(cmp_\d+)$/, async ({ who, m, body }) => { need(who, 'write');
  const c = await mustCmp(db, m[1]); teamOrAdmin(who, c, 'change', 'campaign');
  if (c.status === 'ended') throw new ApiError(409, 'ended', `${c.id} has ended.`);
  if (body.status != null && !['active', 'paused', 'ended'].includes(body.status)) throw new ApiError(400, 'invalid_field', 'status must be active, paused or ended.');
  const seg = body.segment_id != null ? await liveSegment(body.segment_id) : null;
  await db.tx(async q => {
    await q.run('UPDATE campaigns SET status=COALESCE(?,status), segment_id=COALESCE(?,segment_id), name=COALESCE(?,name), updated_at=? WHERE id=?', [body.status ?? null, seg ? seg.id : null, str(body.name, 'name') ?? null, now(), c.id]);
    const what = [body.status && `status ${c.status} → ${body.status}`, seg && `segment ${c.segment_id} → ${seg.id}`, body.name && 'renamed'].filter(Boolean).join('; ');
    await audit(q, who, 'campaign.updated', { seg: seg ? seg.id : c.segment_id, cmp: c.id, detail: what });
  });
  return { campaign: camp(await mustCmp(db, c.id)) };
});

// Sync feed for the ad server
route('GET', /^\/v1\/sync$/, async ({ who, url }) => { need(who, 'sync');
  const since = url.searchParams.get('since') || 'c_0';
  if (!/^c_\d+$/.test(since)) throw new ApiError(400, 'invalid_cursor', 'since must look like c_123.');
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 500);
  const rows = await db.all('SELECT * FROM changes WHERE cursor > ? ORDER BY cursor LIMIT ?', [Number(since.slice(2)), limit]);
  const last = rows.length ? Number(rows[rows.length - 1].cursor) : Number(since.slice(2));
  const more = !!(await db.get('SELECT 1 AS x FROM changes WHERE cursor > ? LIMIT 1', [last]));
  const changes = [];
  for (const c of rows) {
    if (c.op === 'retire') { changes.push({ cursor: 'c_' + c.cursor, id: c.segment_id, op: 'retire', at: c.at }); continue; }
    const rules = await rulesOf(db, c.segment_id, c.version);
    changes.push({ cursor: 'c_' + c.cursor, id: c.segment_id, version: Number(c.version), op: 'upsert', rules, consent_required: consentOf(normalise(rules)), at: c.at });
  }
  await db.tx(q => q.run(`INSERT INTO meta VALUES('last_sync_at',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`, [now()]));
  return { next_cursor: 'c_' + last, has_more: more, changes };
});

// Analytics: the case study's metrics. Creators and publishers see their own team;
// admins and the reporting viewer can see every team.
route('GET', /^\/v1\/analytics$/, async ({ who, url }) => { need(who, 'read');
  const asked = url.searchParams.get('team') || '';
  const team = ['admin', 'viewer'].includes(who.role) ? asked : who.team;
  const weeks = url.searchParams.get('weeks') === '4' ? 4 : 8;
  const teams = [...new Set((await db.all('SELECT team FROM users')).map(r => r.team))].sort();
  return { ...(await analytics.compute(db, { team, weeks, segFns: { normalise, similarity } })), teams: ['admin', 'viewer'].includes(who.role) ? teams : [who.team] };
});

// Audit
route('GET', /^\/v1\/segments\/(seg_\d+)\/audit$/, async ({ who, m }) => { need(who, 'read'); await mustSeg(db, m[1]);
  return { data: await db.all('SELECT * FROM audit WHERE segment_id=? ORDER BY id DESC LIMIT 200', [m[1]]) };
});
route('GET', /^\/v1\/audit$/, async ({ who, url }) => { need(who, 'admin');
  const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 200);
  const data = await db.all('SELECT * FROM audit WHERE id < ? ORDER BY id DESC LIMIT ?', [before, limit]);
  return { data, next_before: data.length === limit ? Number(data[data.length - 1].id) : null };
});
route('POST', /^\/v1\/demo:reset$/, async ({ who }) => { need(who, 'admin'); await seed(); return { reset: true, note: 'All sessions ended. Sign in again.' }; });

// ---------- HTTP plumbing ----------
const hits = new Map(); // per-caller rate limit: 120 requests a minute
function limited(key) {
  const t = Date.now(), h = (hits.get(key) || []).filter(x => t - x < 60_000);
  h.push(t); hits.set(key, h); return h.length > 120;
}
function send(res, status, obj, extra = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
  res.end(JSON.stringify(obj, null, 2));
}
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS' };

async function identify(tok) {
  if (!tok) return null;
  if (tok.startsWith('sess_')) {
    const s = await db.get('SELECT u.*, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash=?', [sha(tok)]);
    if (!s || s.expires_at < now() || !Number(s.active)) return null;
    return { user: s.id, name: s.name, role: s.role, team: s.team, kind: 'person', token: tok };
  }
  const k = await db.get('SELECT * FROM api_keys WHERE key_hash=?', [sha(tok)]);
  return k ? { user: k.name, name: k.name, role: k.role, team: k.team, kind: 'service' } : null;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const reqId = 'req_' + crypto.randomBytes(5).toString('hex');
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(INDEX);
  }
  if (url.pathname.startsWith('/v1/')) res.on('finish', () => countCall(res.statusCode));
  if (url.pathname === '/healthz') return send(res, 200, { ok: true, storage: db.kind });
  const err = (status, code, message, detail, extra) => send(res, status, { error: { code, message, detail: detail || null, ...extra }, request_id: reqId }, { ...CORS, 'X-Request-Id': reqId });
  if (!url.pathname.startsWith('/v1/')) return err(404, 'not_found', 'No such page.');
  const r = routes.find(x => x.method === req.method && x.re.test(url.pathname));

  let raw = '';
  req.on('data', c => { raw += c; if (raw.length > 32_000) req.destroy(); });
  req.on('end', async () => {
    try {
      const tok = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (limited((tok || 'anon') + req.socket.remoteAddress)) return err(429, 'rate_limited', 'Too many requests. Limit is 120 a minute per caller.');
      const who = r && r.public ? null : await identify(tok);
      if (!(r && r.public) && !who) return err(401, 'unauthenticated', 'Sign in first.', 'POST /v1/auth/login with username and password, then send Authorization: Bearer <token>. Services use an API key.');
      if (!r) return err(404, 'not_found', `No endpoint ${req.method} ${url.pathname}.`);
      let body = {};
      if (raw) { try { body = JSON.parse(raw); } catch { return err(400, 'invalid_json', 'Body is not valid JSON.'); } }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) return err(400, 'invalid_json', 'Body must be a JSON object.');
      const out = await r.fn({ who, url, body, m: url.pathname.match(r.re) });
      const [status, obj] = Array.isArray(out) ? out : [200, out];
      send(res, status, obj, { ...CORS, 'X-Request-Id': reqId });
    } catch (e) {
      if (e instanceof ApiError) return err(e.status, e.code, e.message, e.detail, e.extra);
      console.error(e); err(500, 'internal', 'Internal error.');
    }
  });
});

(async () => {
  for (const stmt of DB.schema(db.kind).split(';').map(s => s.trim()).filter(Boolean)) await db.exec(stmt);
  const n = await db.get('SELECT COUNT(*) AS n FROM users');
  if (!Number(n.n)) await seed(); else await backfillHistory();
  server.listen(PORT, () => console.log(`Segments API on :${PORT}, storage: ${db.label}`));
})().catch(e => { console.error(e); process.exit(1); });
