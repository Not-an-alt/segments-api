'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seg-'));
let proc;

const call = async (method, p, token, body) => {
  const r = await fetch(BASE + p, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json() };
};
const rules = (...c) => ({ all: c });

before(async () => {
  proc = spawn(process.execPath, ['--no-warnings', path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT, DB_PATH: path.join(dir, 't.db') }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/healthz'); return; } catch { await new Promise(r => setTimeout(r, 100)); } }
});
after(() => proc.kill());

test('auth: missing token is 401, ad server cannot read the catalog', async () => {
  assert.equal((await call('GET', '/v1/segments', 'nope')).status, 401);
  const r = await call('GET', '/v1/segments', 'demo-adserver');
  assert.equal(r.status, 403); assert.deepEqual(r.data.error.required_role, ['viewer', 'creator', 'publisher', 'admin']);
});

test('find: search by text and signal', async () => {
  const r = await call('GET', '/v1/segments?q=auto', 'demo-viewer');
  assert.equal(r.status, 200); assert.ok(r.data.data.some(s => s.id === 'seg_2041'));
  const s = await call('GET', '/v1/segments?signal=in_market_auto', 'demo-viewer');
  assert.deepEqual(s.data.data.map(x => x.id), ['seg_2041']);
});

test('people see labels, systems see keys', async () => {
  const sig = await call('GET', '/v1/signals', 'demo-viewer');
  const geo = sig.data.data.find(s => s.id === 'geo_country');
  assert.equal(geo.value_labels.IN, 'India');
  const seg = await call('GET', '/v1/segments/seg_2042', 'demo-viewer');
  assert.equal(seg.data.rule_text, 'Page topic is Autos, and Brand safety is Safe');
  assert.deepEqual(seg.data.rules, { all: [{ signal: 'page_category', in: ['autos'] }, { signal: 'brand_safety', in: ['safe'] }] });
  const found = await call('GET', '/v1/segments?q=india', 'demo-viewer');
  assert.ok(found.data.data.some(s => s.id === 'seg_2063'));
  const ren = await call('PATCH', '/v1/segments/seg_2042', 'demo-ops', { name: 'Car readers, brand-safe' });
  assert.equal(ren.status, 200);
  const after = await call('GET', '/v1/segments/seg_2042', 'demo-viewer');
  assert.equal(after.data.name, 'Car readers, brand-safe'); assert.equal(after.data.id, 'seg_2042');
});

test('dry-run: sensitive, proxy, purpose and size checks block; duplicates warn', async () => {
  const d = b => call('POST', '/v1/segments:dry-run', 'demo-ops', { rules: b });
  assert.equal((await d(rules({ signal: 'health_condition', in: ['diabetes'] }))).data.status, 'blocked');
  assert.equal((await d(rules({ signal: 'page_category', in: ['medical_health'] }, { signal: 'in_market_travel', eq: 'true' }))).data.status, 'blocked');
  assert.equal((await d(rules({ signal: 'page_category', in: ['medical_health'] }))).data.status, 'pass');
  assert.equal((await d(rules({ signal: 'visit_frequency', in: ['daily'] }))).data.status, 'blocked');
  const small = await d(rules({ signal: 'in_market_auto', eq: 'true' }, { signal: 'geo_country', eq: 'DE' }, { signal: 'device_type', eq: 'tablet' }, { signal: 'daypart', eq: 'night' }));
  assert.equal(small.data.checks.find(c => c.rule === 'min_size').result, 'block');
  const dup = await d(rules({ signal: 'in_market_auto', eq: 'true' }, { signal: 'geo_country', in: ['IN', 'AE'] }));
  assert.equal(dup.data.status, 'warn'); assert.equal(dup.data.checks.find(c => c.rule === 'near_duplicate').similar_to, 'seg_2041');
  assert.match(dup.data.reach, /K|M/);
});

test('bad input is rejected with a clear error', async () => {
  const r = await call('POST', '/v1/segments:dry-run', 'demo-ops', { rules: rules({ signal: 'geo_country', in: ['XX'] }) });
  assert.equal(r.status, 400); assert.equal(r.data.error.code, 'unknown_value');
});

test('create, publish, then the ad server sees it on sync', async () => {
  const first = await call('GET', '/v1/sync?since=c_0', 'demo-adserver');
  const cursor = first.data.next_cursor;
  const c = await call('POST', '/v1/segments', 'demo-ops', { name: 'Travel planners, UAE', rules: rules({ signal: 'page_category', in: ['travel'] }, { signal: 'geo_country', eq: 'AE' }) });
  assert.equal(c.status, 201); const id = c.data.segment.id;
  assert.equal((await call('POST', `/v1/segments/${id}:publish`, 'demo-datasci')).status, 403, 'non-owner cannot publish a rule segment');
  const p = await call('POST', `/v1/segments/${id}:publish`, 'demo-ops');
  assert.equal(p.status, 200); assert.equal(p.data.segment.status, 'live');
  const s = await call('GET', `/v1/sync?since=${cursor}`, 'demo-adserver');
  assert.equal(s.data.changes.length, 1); assert.equal(s.data.changes[0].id, id); assert.equal(s.data.changes[0].op, 'upsert');
  assert.equal((await call('GET', '/v1/sync?since=c_0', 'demo-ops')).status, 403);
});

test('modelled segments need data science to publish', async () => {
  const c = await call('POST', '/v1/segments', 'demo-ops', { name: 'Auto intenders, US', rules: rules({ signal: 'in_market_auto', eq: 'true' }, { signal: 'geo_country', eq: 'US' }) });
  assert.equal((await call('POST', `/v1/segments/${c.data.segment.id}:publish`, 'demo-ops')).status, 403);
  assert.equal((await call('POST', `/v1/segments/${c.data.segment.id}:publish`, 'demo-datasci')).status, 200);
});

test('edits create a new version and the live one keeps serving', async () => {
  const e = await call('PATCH', '/v1/segments/seg_2042', 'demo-ops', { rules: rules({ signal: 'page_category', in: ['autos', 'technology'] }, { signal: 'brand_safety', eq: 'safe' }) });
  assert.equal(e.status, 200); assert.equal(e.data.segment.live_version, 1); assert.equal(e.data.segment.draft_version, 2);
  assert.equal((await call('PATCH', '/v1/segments/seg_2042', 'demo-datasci', { name: 'x' })).status, 403);
});

test('blocked publish: hard blocks never override, soft blocks need an admin reason', async () => {
  const bad = await call('POST', '/v1/segments', 'demo-admin', { name: 'Diabetes', rules: rules({ signal: 'health_condition', eq: 'diabetes' }) });
  const r = await call('POST', `/v1/segments/${bad.data.segment.id}:publish`, 'demo-admin', { override_reason: 'Advertiser insists on it' });
  assert.equal(r.status, 422);
  const small = await call('POST', '/v1/segments', 'demo-admin', { name: 'Tiny', rules: rules({ signal: 'page_category', eq: 'real_estate' }, { signal: 'geo_country', eq: 'DE' }, { signal: 'device_type', eq: 'tablet' }, { signal: 'daypart', eq: 'night' }) });
  assert.equal((await call('POST', `/v1/segments/${small.data.segment.id}:publish`, 'demo-admin')).status, 422);
  assert.equal((await call('POST', `/v1/segments/${small.data.segment.id}:publish`, 'demo-admin', { override_reason: 'Legal approved for a pilot, ticket LEG-12' })).status, 200);
});

test('retire is blocked while campaigns use a segment, and shows up in sync', async () => {
  assert.equal((await call('POST', '/v1/segments/seg_2077:retire', 'demo-admin')).status, 409);
  const before = (await call('GET', '/v1/sync?since=c_0&limit=500', 'demo-adserver')).data.next_cursor;
  assert.equal((await call('POST', '/v1/segments/seg_2081:retire', 'demo-ops')).status, 403, 'not the owner');
  assert.equal((await call('POST', '/v1/segments/seg_2081:retire', 'demo-admin')).status, 200);
  const s = await call('GET', `/v1/sync?since=${before}`, 'demo-adserver');
  assert.deepEqual(s.data.changes.map(c => c.op), ['retire']);
});

test('audit is admin-only and records changes', async () => {
  assert.equal((await call('GET', '/v1/audit', 'demo-ops')).status, 403);
  const a = await call('GET', '/v1/audit', 'demo-admin');
  assert.ok(a.data.data.some(x => x.action === 'segment.published_with_override'));
});

test('data survives a restart (SQLite file)', async () => {
  const n = (await call('GET', '/v1/segments', 'demo-viewer')).data.count;
  proc.kill(); await new Promise(r => proc.on('exit', r));
  proc = spawn(process.execPath, ['--no-warnings', path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT, DB_PATH: path.join(dir, 't.db') }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/healthz'); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  assert.equal((await call('GET', '/v1/segments', 'demo-viewer')).data.count, n);
});
