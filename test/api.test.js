'use strict';
// End-to-end tests: start the real server on a temp database and call it over HTTP.
// Uses SQLite by default; set TEST_DATABASE_URL to run the same tests on Postgres.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seg-'));
const ENV = { ...process.env, PORT, DB_PATH: path.join(dir, 't.db'), DATABASE_URL: process.env.TEST_DATABASE_URL || '' };
if (!ENV.DATABASE_URL) delete ENV.DATABASE_URL;
let proc;
const T = {}; // tokens by user

const call = async (method, p, token, body) => {
  const r = await fetch(BASE + p, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json() };
};
const rules = (...c) => ({ all: c });
const login = async (u, pw = 'segments-demo') => (await call('POST', '/v1/auth/login', '', { username: u, password: pw }));
async function start() {
  proc = spawn(process.execPath, ['--no-warnings', path.join(__dirname, '..', 'server.js')], { env: ENV, stdio: 'ignore' });
  for (let i = 0; i < 80; i++) { try { await fetch(BASE + '/healthz'); return; } catch { await new Promise(r => setTimeout(r, 100)); } }
}

before(async () => {
  await start();
  if (process.env.TEST_DATABASE_URL) { const a = await login('meera'); await call('POST', '/v1/demo:reset', a.data.token); }
  for (const u of ['priya', 'rahul', 'dana', 'arjun', 'meera']) T[u] = (await login(u)).data.token;
  T.ad = 'demo-adserver'; T.viewer = 'demo-viewer';
});
after(() => proc.kill());

test('sign-in: wrong password is 401, sessions work, services use keys', async () => {
  assert.equal((await login('priya', 'nope')).status, 401);
  assert.equal((await call('GET', '/v1/segments', 'demo-ops')).status, 401, 'old fixed tokens are gone');
  const me = await call('GET', '/v1/me', T.priya);
  assert.deepEqual([me.data.id, me.data.role, me.data.team], ['priya', 'creator', 'ops-india']);
  const r = await call('GET', '/v1/segments', T.ad);
  assert.equal(r.status, 403); assert.deepEqual(r.data.error.required_role, ['viewer', 'creator', 'publisher', 'admin']);
  const s = await login('priya'); assert.equal((await call('POST', '/v1/auth/logout', s.data.token)).status, 200);
  assert.equal((await call('GET', '/v1/me', s.data.token)).status, 401, 'logged-out token is dead');
});

test('find: search, filter and paging', async () => {
  const r = await call('GET', '/v1/segments?q=india', T.viewer);
  assert.ok(r.data.data.some(s => s.id === 'seg_2063'));
  const s = await call('GET', '/v1/segments?signal=in_market_auto', T.viewer);
  assert.deepEqual(s.data.data.map(x => x.id), ['seg_2041']);
  const p1 = await call('GET', '/v1/segments?page_size=10', T.viewer), p3 = await call('GET', '/v1/segments?page_size=10&page=3', T.viewer);
  assert.equal(p1.data.data.length, 10); assert.equal(p1.data.pages, 3); assert.equal(p3.data.data.length, p1.data.count - 20);
});

test('people see labels, systems see keys', async () => {
  const sig = await call('GET', '/v1/signals', T.viewer);
  assert.equal(sig.data.data.find(s => s.id === 'geo_country').value_labels.IN, 'India');
  const seg = await call('GET', '/v1/segments/seg_2042', T.viewer);
  assert.equal(seg.data.rule_text, 'Page topic is Autos, and Brand safety is Safe');
  assert.deepEqual(seg.data.rules, { all: [{ signal: 'page_category', in: ['autos'] }, { signal: 'brand_safety', in: ['safe'] }] });
});

test('dry-run: sensitive, proxy, purpose and size checks block; duplicates warn', async () => {
  const d = b => call('POST', '/v1/segments:dry-run', T.priya, { rules: b });
  assert.equal((await d(rules({ signal: 'health_condition', in: ['diabetes'] }))).data.status, 'blocked');
  assert.equal((await d(rules({ signal: 'page_category', in: ['medical_health'] }, { signal: 'in_market_travel', eq: 'true' }))).data.status, 'blocked');
  assert.equal((await d(rules({ signal: 'page_category', in: ['medical_health'] }))).data.status, 'pass');
  assert.equal((await d(rules({ signal: 'visit_frequency', in: ['daily'] }))).data.status, 'blocked');
  const small = await d(rules({ signal: 'in_market_auto', eq: 'true' }, { signal: 'geo_country', eq: 'DE' }, { signal: 'device_type', eq: 'tablet' }, { signal: 'daypart', eq: 'night' }));
  assert.equal(small.data.checks.find(c => c.rule === 'min_size').result, 'block');
  const dup = await d(rules({ signal: 'in_market_auto', eq: 'true' }, { signal: 'geo_country', in: ['IN', 'AE'] }));
  assert.equal(dup.data.status, 'warn'); assert.equal(dup.data.checks.find(c => c.rule === 'near_duplicate').similar_to, 'seg_2041');
  assert.match(dup.data.reach_method, /sample/);
});

test('reach counts only consented users and handles overlap', async () => {
  const d = async b => (await call('POST', '/v1/segments:dry-run', T.priya, { rules: b })).data;
  const ctx = await d(rules({ signal: 'geo_country', eq: 'UK' }));
  const aud = await d(rules({ signal: 'geo_country', eq: 'UK' }, { signal: 'in_market_travel', eq: 'true' }));
  assert.equal(ctx.consent_required, 'none'); assert.equal(aud.consent_required, 'personalised_ads');
  const any = await d({ any: [{ signal: 'page_category', in: ['autos'] }, { signal: 'page_category', in: ['autos'] }] });
  const one = await d(rules({ signal: 'page_category', in: ['autos'] }));
  assert.equal(any.reach, one.reach, 'the same condition twice does not double reach');
});

test('bad input is rejected with a clear error', async () => {
  const r = await call('POST', '/v1/segments:dry-run', T.priya, { rules: rules({ signal: 'geo_country', in: ['XX'] }) });
  assert.equal(r.status, 400); assert.equal(r.data.error.code, 'unknown_value');
});

test('duplicate names are refused', async () => {
  const r = await call('POST', '/v1/segments', T.priya, { name: '  car shoppers in INDIA ', rules: rules({ signal: 'page_category', in: ['autos'] }) });
  assert.equal(r.status, 409); assert.equal(r.data.error.existing_id, 'seg_2041');
  const f = await call('POST', '/v1/segments/seg_2041:fork', T.priya, {});
  assert.equal(f.data.segment.name, 'Car shoppers in India (copy)');
  const f2 = await call('POST', '/v1/segments/seg_2041:fork', T.priya, {});
  assert.equal(f2.data.segment.name, 'Car shoppers in India (copy) 2');
});

test('create, publish, then the ad server sees it on sync with its consent', async () => {
  const first = await call('GET', '/v1/sync?since=c_0&limit=500', T.ad);
  const cursor = first.data.next_cursor;
  const c = await call('POST', '/v1/segments', T.priya, { name: 'Travel planners, UAE', rules: rules({ signal: 'page_category', in: ['travel'] }, { signal: 'geo_country', eq: 'AE' }) });
  assert.equal(c.status, 201); const id = c.data.segment.id;
  assert.equal((await call('POST', `/v1/segments/${id}:publish`, T.dana)).status, 403, 'another team cannot publish');
  const p = await call('POST', `/v1/segments/${id}:publish`, T.rahul);
  assert.equal(p.status, 200, 'a teammate can publish'); assert.equal(p.data.segment.status, 'live');
  const s = await call('GET', `/v1/sync?since=${cursor}`, T.ad);
  assert.equal(s.data.changes.length, 1); assert.equal(s.data.changes[0].id, id); assert.equal(s.data.changes[0].consent_required, 'none');
  assert.equal((await call('GET', '/v1/sync?since=c_0', T.priya)).status, 403);
});

test('modelled segments need data science to publish', async () => {
  const c = await call('POST', '/v1/segments', T.priya, { name: 'Auto intenders, US', rules: rules({ signal: 'in_market_auto', eq: 'true' }, { signal: 'geo_country', eq: 'US' }) });
  assert.equal((await call('POST', `/v1/segments/${c.data.segment.id}:publish`, T.priya)).status, 403);
  assert.equal((await call('POST', `/v1/segments/${c.data.segment.id}:publish`, T.arjun)).status, 200);
});

test('edits create a new version, the live one keeps serving, and rollback works', async () => {
  const e = await call('PATCH', '/v1/segments/seg_2042', T.rahul, { rules: rules({ signal: 'page_category', in: ['autos', 'technology'] }, { signal: 'brand_safety', eq: 'safe' }) });
  assert.equal(e.status, 200, 'teammate can edit'); assert.equal(e.data.segment.live_version, 1); assert.equal(e.data.segment.draft_version, 2);
  assert.equal((await call('PATCH', '/v1/segments/seg_2042', T.dana, { name: 'x' })).status, 403, 'other team cannot edit');
  const p = await call('POST', '/v1/segments/seg_2042:publish', T.priya);
  assert.equal(p.data.segment.live_version, 2);
  const rb = await call('POST', '/v1/segments/seg_2042:rollback', T.priya, { version: 1 });
  assert.equal(rb.status, 200); assert.equal(rb.data.segment.live_version, 1);
  assert.equal((await call('POST', '/v1/segments/seg_2042:rollback', T.priya, { version: 1 })).status, 409);
});

test('drafts can be discarded', async () => {
  const e = await call('PATCH', '/v1/segments/seg_2055', T.priya, { rules: rules({ signal: 'page_category', in: ['food_drink'] }) });
  assert.equal(e.data.segment.draft_version, 2);
  const d = await call('DELETE', '/v1/segments/seg_2055/draft', T.priya);
  assert.equal(d.status, 200); assert.equal(d.data.segment.draft_version, null); assert.equal(d.data.segment.live_version, 1);
  const n = await call('POST', '/v1/segments', T.priya, { name: 'Throwaway', rules: rules({ signal: 'page_category', in: ['sports'] }) });
  const d2 = await call('DELETE', `/v1/segments/${n.data.segment.id}/draft`, T.priya);
  assert.equal(d2.data.deleted, true); assert.equal((await call('GET', `/v1/segments/${n.data.segment.id}`, T.priya)).status, 404);
});

test('blocked publish: hard blocks never override, soft blocks need an admin reason', async () => {
  const bad = await call('POST', '/v1/segments', T.meera, { name: 'Diabetes', rules: rules({ signal: 'health_condition', eq: 'diabetes' }) });
  assert.equal((await call('POST', `/v1/segments/${bad.data.segment.id}:publish`, T.meera, { override_reason: 'Advertiser insists on it' })).status, 422);
  const small = await call('POST', '/v1/segments', T.meera, { name: 'Tiny', rules: rules({ signal: 'page_category', eq: 'real_estate' }, { signal: 'geo_country', eq: 'DE' }, { signal: 'device_type', eq: 'tablet' }, { signal: 'daypart', eq: 'night' }) });
  assert.equal((await call('POST', `/v1/segments/${small.data.segment.id}:publish`, T.meera)).status, 422);
  assert.equal((await call('POST', `/v1/segments/${small.data.segment.id}:publish`, T.meera, { override_reason: 'Legal approved for a pilot, ticket LEG-12' })).status, 200);
});

test('campaigns: attach live segments only; in-use counts block retire until campaigns end', async () => {
  assert.equal((await call('POST', '/v1/campaigns', T.priya, { name: 'X', advertiser: 'Y', segment_id: 'seg_2097' })).status, 409, 'draft segment');
  const c = await call('POST', '/v1/campaigns', T.dana, { name: 'Tech launch', advertiser: 'Lumen Phones', segment_id: 'seg_2081' });
  assert.equal(c.status, 201);
  assert.equal((await call('GET', '/v1/segments/seg_2081', T.viewer)).data.live_campaigns, 1);
  const r = await call('POST', '/v1/segments/seg_2081:retire', T.dana);
  assert.equal(r.status, 409); assert.equal(r.data.error.code, 'in_use');
  assert.equal((await call('PATCH', `/v1/campaigns/${c.data.campaign.id}`, T.priya, { status: 'ended' })).status, 403, 'other team');
  assert.equal((await call('PATCH', `/v1/campaigns/${c.data.campaign.id}`, T.dana, { status: 'ended' })).status, 200);
  const before = (await call('GET', '/v1/sync?since=c_0&limit=500', T.ad)).data.next_cursor;
  assert.equal((await call('POST', '/v1/segments/seg_2081:retire', T.dana)).status, 200);
  const s = await call('GET', `/v1/sync?since=${before}`, T.ad);
  assert.deepEqual(s.data.changes.map(x => x.op), ['retire']);
  assert.equal((await call('POST', '/v1/segments/seg_2077:retire', T.meera)).status, 409);
});

test('users: admin can add, change and deactivate', async () => {
  assert.equal((await call('GET', '/v1/users', T.priya)).status, 403);
  const u = await call('POST', '/v1/users', T.meera, { username: 'sam', name: 'Sam', team: 'ops-na', role: 'creator', password: 'longenough1' });
  assert.equal(u.status, 201);
  const s = await login('sam', 'longenough1'); assert.equal(s.status, 200);
  assert.equal((await call('PATCH', '/v1/users/sam', T.meera, { active: false })).status, 200);
  assert.equal((await call('GET', '/v1/me', s.data.token)).status, 401, 'deactivated user is signed out');
  assert.equal((await call('PATCH', '/v1/users/meera', T.meera, { active: false })).status, 409);
});

test('audit is admin-only, pages, and records changes', async () => {
  assert.equal((await call('GET', '/v1/audit', T.priya)).status, 403);
  const a = await call('GET', '/v1/audit?limit=5', T.meera);
  assert.equal(a.data.data.length, 5); assert.ok(a.data.next_before);
  const all = await call('GET', '/v1/audit?limit=200', T.meera);
  assert.ok(all.data.data.some(x => x.action === 'segment.publish_with_override'));
  assert.ok(all.data.data.some(x => x.action === 'segment.rolled_back'));
});

test('analytics: seeded history, every metric labelled, team scope by role', async () => {
  const r = await call('GET', '/v1/analytics', T.meera);
  assert.equal(r.status, 200);
  const d = r.data;
  assert.ok(d.seeded_history, 'seeded history is disclosed');
  assert.equal(d.north_star.series.length, 8);
  assert.ok(d.north_star.value > 0 && d.north_star.value < 100, 'some live campaigns still use unchecked segments');
  const metrics = [d.north_star, ...Object.values(d.user), ...Object.values(d.business), ...Object.values(d.guardrails)];
  for (const m of metrics) assert.ok(['real', 'simulated', 'not_tracked'].includes(m.source), 'each metric names its source');
  assert.equal(d.business.revenue.source, 'simulated');
  assert.equal(d.business.data_engineering_tickets.value, null);
  assert.equal((await call('GET', '/v1/analytics?weeks=4', T.meera)).data.north_star.series.length, 4);
  const mine = await call('GET', '/v1/analytics?team=ops-na', T.priya);
  assert.equal(mine.data.scope.team, 'ops-india', 'creators only see their own team');
  assert.deepEqual(mine.data.teams, ['ops-india']);
  assert.equal((await call('GET', '/v1/analytics?team=ops-na', T.meera)).data.scope.team, 'ops-na', 'admins can pick a team');
  assert.equal((await call('GET', '/v1/analytics', T.ad)).status, 403);
});

test('analytics counts real activity: check runs, sync pulls and API calls', async () => {
  const before = (await call('GET', '/v1/analytics', T.meera)).data;
  const blocked = await call('POST', '/v1/segments:dry-run', T.dana, { rules: rules({ signal: 'health_condition', in: ['diabetes'] }) });
  assert.equal(blocked.data.status, 'blocked');
  await call('GET', '/v1/sync?since=c_0', T.ad);
  const after = (await call('GET', '/v1/analytics', T.meera)).data;
  const n = d => d.business.blocked_attempts_by_rule.by_rule.sensitive_signals || 0;
  assert.equal(n(after), n(before) + 1, 'blocked dry-run counted by rule');
  assert.ok(after.guardrails.sync_freshness_minutes.value <= 1, 'sync pull recorded');
  assert.ok(after.guardrails.api_error_rate.calls > before.guardrails.api_error_rate.calls, 'API calls counted');
  assert.ok(after.user.weekly_active_creators.value >= 1);
});

test('data and sessions survive a restart', async () => {
  const n = (await call('GET', '/v1/segments', T.viewer)).data.count;
  proc.kill(); await new Promise(r => proc.on('exit', r));
  await start();
  assert.equal((await call('GET', '/v1/segments', T.priya)).data.count, n);
});
