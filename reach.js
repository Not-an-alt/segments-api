'use strict';
// Reach is estimated by counting matches in a fixed sample of synthetic daily users,
// then scaling up. This is how production systems usually estimate reach (on a log
// sample), and unlike multiplying shares it handles overlap between signals and
// counts only users who gave the consent a segment needs.
// The sample here is generated from seed.js shares with a fixed random seed, so the
// same rule always gets the same estimate. The numbers are illustrative.

const { SIGNALS, BASE_DAILY_USERS } = require('./seed');

const SAMPLE_USERS = 100_000;
const SCALE = BASE_DAILY_USERS / SAMPLE_USERS;
const SIG = Object.fromEntries(SIGNALS.map(s => [s.id, s]));
const keys = id => Object.keys(SIG[id].values);
const NONE = 255;

// Deterministic random numbers (mulberry32).
function rng(seed) {
  return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
const rand = rng(20261218);
// Pick an index from a share map; leftover share means "no value".
function pick(id) {
  const vals = Object.values(SIG[id].values); let x = rand();
  for (let i = 0; i < vals.length; i++) { if ((x -= vals[i]) < 0) return i; }
  return NONE;
}
const pickNorm = id => { const vals = Object.values(SIG[id].values), sum = vals.reduce((a, b) => a + b, 0); let x = rand() * sum;
  for (let i = 0; i < vals.length; i++) { if ((x -= vals[i]) < 0) return i; } return vals.length - 1; };

// Consent bits.
const C = { analytics: 1, personalised_ads: 2, explicit: 4 };

// ---- build the sample (struct of arrays to keep memory small) ----
const N = SAMPLE_USERS;
const U = {}; // user-level signal -> Uint8Array of value index (or NONE)
for (const s of SIGNALS) if (s.scope === 'user') U[s.id] = new Uint8Array(N).fill(NONE);
const consent = new Uint8Array(N);
const start = new Uint32Array(N + 1);
const V = { page_category: [], brand_safety: [], device_type: [], daypart: [] };

const topicIdx = t => keys('page_category').indexOf(t);
const has = (arr, from, to, v) => { for (let i = from; i < to; i++) if (arr[i] === v) return true; return false; };

for (let u = 0; u < N; u++) {
  const country = pick('geo_country');
  U.geo_country[u] = country;
  const eu = country === keys('geo_country').indexOf('UK') || country === keys('geo_country').indexOf('DE');
  consent[u] = (rand() < 0.9 ? C.analytics : 0) | (rand() < (eu ? 0.55 : 0.75) ? C.personalised_ads : 0) | (rand() < 0.02 ? C.explicit : 0);
  const device = pickNorm('device_type');
  const favs = [pickNorm('page_category'), pickNorm('page_category')];
  const visits = 1 + Math.floor(rand() * rand() * 8);
  start[u] = V.page_category.length;
  for (let k = 0; k < visits; k++) {
    V.page_category.push(rand() < 0.6 ? favs[k % 2] : pickNorm('page_category'));
    V.brand_safety.push(pickNorm('brand_safety'));
    V.device_type.push(rand() < 0.85 ? device : pickNorm('device_type'));
    V.daypart.push(pickNorm('daypart'));
  }
  const a = start[u], b = V.page_category.length;
  const reads = t => has(V.page_category, a, b, topicIdx(t));
  // User-level signals, correlated with what the user reads.
  if (rand() < (reads('autos') ? 0.12 : 0.015)) U.in_market_auto[u] = 0;
  if (rand() < (reads('travel') ? 0.2 : 0.02)) U.in_market_travel[u] = 0;
  if (rand() < (reads('personal_finance') || reads('real_estate') ? 0.25 : reads('business') ? 0.1 : 0.02)) U.interest_personal_finance[u] = 0;
  if (rand() < (reads('medical_health') ? 0.08 : 0.01)) U.health_condition[u] = Math.floor(rand() * 3);
  U.visit_frequency[u] = pick('visit_frequency');
}
start[N] = V.page_category.length;
for (const k of Object.keys(V)) V[k] = Uint8Array.from(V[k]);

// ---- estimate ----
const REQUIRED = { none: 0, analytics: C.analytics, personalised_ads: C.personalised_ads, explicit: C.explicit };
const cache = new Map();

// n = normalised rule: { mode: 'all'|'any', conds: [{ signal, op: 'in'|'not_in', values }] }
function estimate(n, consentTag) {
  const key = JSON.stringify(n) + consentTag;
  if (cache.has(key)) return cache.get(key);
  const compile = c => { const ok = new Uint8Array(256); for (const v of c.values) ok[keys(c.signal).indexOf(v)] = 1; ok[NONE] = 0;
    const neg = c.op === 'not_in'; return x => (ok[x] === 1) !== neg; };
  const user = n.conds.filter(c => SIG[c.signal].scope === 'user').map(c => ({ arr: U[c.signal], test: compile(c) }));
  const req = n.conds.filter(c => SIG[c.signal].scope === 'request').map(c => ({ arr: V[c.signal], test: compile(c) }));
  const need = REQUIRED[consentTag] || 0;
  let count = 0;
  for (let u = 0; u < N; u++) {
    if (need && (consent[u] & need) !== need) continue;
    let match;
    if (n.mode === 'all') {
      match = user.every(c => c.test(c.arr[u]));
      if (match && req.length) { match = false; for (let i = start[u]; i < start[u + 1] && !match; i++) match = req.every(c => c.test(c.arr[i])); }
    } else {
      match = user.some(c => c.test(c.arr[u]));
      for (let i = start[u]; i < start[u + 1] && !match && req.length; i++) match = req.some(c => c.test(c.arr[i]));
    }
    if (match) count++;
  }
  const out = { users: Math.round(count * SCALE), sample_matches: count };
  if (cache.size > 5000) cache.clear();
  cache.set(key, out);
  return out;
}

const METHOD = `Estimated from a fixed sample of ${SAMPLE_USERS.toLocaleString('en-US')} synthetic daily users, scaled to the network. Counts only users with the required consent.`;
module.exports = { estimate, SAMPLE_USERS, METHOD };
