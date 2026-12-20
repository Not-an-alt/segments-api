'use strict';
// Analytics: the case study's metrics, computed from the prototype's own data.
// Every metric says where its number comes from:
//   real      - computed from segments, campaigns, the audit log, check runs or API counts
//   simulated - campaign delivery (fill, CTR, eCPM, revenue); there is no real ad server
//   not_tracked - the prototype has no source for it
const DAY = 864e5;
const PUBLISHED = new Set(['segment.publish', 'segment.publish_with_override', 'segment.rolled_back', 'segment.rolled_back_with_override']);
const WRITES = new Set(['segment.created', 'segment.forked', 'segment.edited', 'segment.draft_discarded', 'segment.retired', ...PUBLISHED]);
const ms = s => Date.parse(s);
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const median = xs => { if (!xs.length) return null; const v = [...xs].sort((a, b) => a - b), m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };

// Deterministic pseudo-random number in [0, 1) from a string, for simulated delivery.
function rnd(key) { let h = 2166136261; for (const ch of key) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return ((h >>> 0) % 100000) / 100000; }
function delivery(c, week, validated) {
  // Catalog-validated segments deliver about the same as legacy ones: the guardrail should hold.
  const r = rnd(c.id + ':' + week), lift = validated ? 1.01 : 1;
  return { impressions: Math.round((40000 + r * 60000) * lift), fill: (0.78 + r * 0.12) * lift, ctr: (0.0011 + rnd(c.id + 'c' + week) * 0.0009), ecpm: (1.6 + rnd(c.id + 'e' + week) * 1.4) * lift };
}

async function compute(db, { team, weeks, segFns }) {
  const end = Date.now(), W = weeks, start = end - W * 7 * DAY;
  const weekOf = t => Math.floor((t - start) / (7 * DAY)); // 0..W-1 inside the range
  const weekEnds = Array.from({ length: W }, (_, i) => start + (i + 1) * 7 * DAY);
  const label = i => new Date(weekEnds[i] - 1).toISOString().slice(0, 10);

  const [users, segments, campaigns, audit, runs, stats, meta] = await Promise.all([
    db.all('SELECT id, team, role, created_at FROM users'), db.all('SELECT * FROM segments'), db.all('SELECT * FROM campaigns'),
    db.all('SELECT at, actor, action, segment_id FROM audit ORDER BY id'), db.all('SELECT * FROM check_runs ORDER BY id'),
    db.all('SELECT * FROM api_stats'), db.all('SELECT k, v FROM meta')]);
  const M = Object.fromEntries(meta.map(r => [r.k, r.v]));
  const userTeam = Object.fromEntries(users.map(u => [u.id, u.team]));
  const inTeam = t => !team || t === team;

  // When each segment first went live through the catalog (passed the checks).
  const validatedAt = {}, createdInCatalog = {};
  for (const a of audit) {
    if (PUBLISHED.has(a.action) && validatedAt[a.segment_id] == null) validatedAt[a.segment_id] = ms(a.at);
    if (a.action === 'segment.created' && createdInCatalog[a.segment_id] == null) createdInCatalog[a.segment_id] = ms(a.at);
  }
  const camps = campaigns.filter(c => inTeam(c.team));
  const liveAt = (c, t) => ms(c.created_at) <= t && (c.status !== 'ended' || ms(c.updated_at) > t);

  // North Star: share of live campaigns on a segment that passed the checks.
  const ns = t => { const live = camps.filter(c => liveAt(c, t)); return { n: live.filter(c => validatedAt[c.segment_id] != null && validatedAt[c.segment_id] <= t).length, of: live.length }; };
  const nsNow = ns(end);

  // User metrics
  const people = new Set(users.map(u => u.id));
  const activeBy = Array.from({ length: W }, () => new Set());
  for (const a of audit) if (WRITES.has(a.action) && people.has(a.actor) && inTeam(userTeam[a.actor])) { const w = weekOf(ms(a.at)); if (w >= 0 && w < W) activeBy[w].add(a.actor); }
  for (const r of runs) if (people.has(r.actor) && inTeam(r.team)) { const w = weekOf(ms(r.at)); if (w >= 0 && w < W) activeBy[w].add(r.actor); }

  const builders = users.filter(u => ['creator', 'publisher'].includes(u.role) && inTeam(u.team));
  const firstWrite = {};
  for (const a of audit) if (WRITES.has(a.action) && firstWrite[a.actor] == null) firstWrite[a.actor] = ms(a.at);
  const activated = builders.filter(u => firstWrite[u.id] != null && firstWrite[u.id] - ms(u.created_at) <= 7 * DAY);

  const launched = camps.filter(c => ms(c.created_at) >= start);
  const reused = launched.filter(c => { const made = createdInCatalog[c.segment_id]; return made == null || ms(c.created_at) - made > 7 * DAY; });

  const toLive = [];
  for (const [id, made] of Object.entries(createdInCatalog)) {
    const first = campaigns.filter(c => c.segment_id === id && inTeam(c.team)).map(c => ms(c.created_at)).sort((a, b) => a - b)[0];
    if (first != null && first >= start) toLive.push((first - made) / DAY);
  }

  const pubRuns = runs.filter(r => r.stage === 'publish' && inTeam(r.team) && r.segment_id);
  const firstPub = {};
  for (const r of pubRuns) if (!firstPub[r.segment_id]) firstPub[r.segment_id] = r;
  const firsts = Object.values(firstPub).filter(r => ms(r.at) >= start);
  const firstPass = Array.from({ length: W }, () => ({ n: 0, of: 0 }));
  for (const r of firsts) { const w = weekOf(ms(r.at)); if (w >= 0 && w < W) { firstPass[w].of++; if (r.status !== 'blocked') firstPass[w].n++; } }

  // Business metrics
  const blockedByRule = {};
  for (const r of runs) if (r.status === 'blocked' && inTeam(r.team) && ms(r.at) >= start) for (const rule of String(r.blocked || '').split(',').filter(Boolean)) blockedByRule[rule] = (blockedByRule[rule] || 0) + 1;
  const live = segments.filter(s => s.status === 'live');
  const liveRules = await Promise.all(live.map(async s => ({ s, n: segFns.normalise(JSON.parse((await db.get('SELECT rules FROM versions WHERE segment_id=? AND version=?', [s.id, s.live_version])).rules)) })));
  const dupes = new Set();
  for (let i = 0; i < liveRules.length; i++) for (let j = i + 1; j < liveRules.length; j++)
    if (segFns.similarity(liveRules[i].n, liveRules[j].n) >= 0.6) { dupes.add(liveRules[i].s.id); dupes.add(liveRules[j].s.id); }
  const used = new Set(campaigns.filter(c => c.status !== 'ended').map(c => c.segment_id));
  const scoped = live.filter(s => inTeam(s.team));
  const stale = scoped.filter(s => !used.has(s.id) && end - ms(s.updated_at) > 30 * DAY);

  // Simulated delivery and revenue
  const revenue = weekEnds.map((t, w) => camps.filter(c => liveAt(c, t)).reduce((sum, c) => { const d = delivery(c, w, validatedAt[c.segment_id] != null && validatedAt[c.segment_id] <= t); return sum + d.impressions * d.ecpm / 1000; }, 0));
  const cohort = which => { const xs = camps.filter(c => liveAt(c, end) && (validatedAt[c.segment_id] != null) === which).map(c => delivery(c, W - 1, which));
    if (!xs.length) return null; const avg = k => xs.reduce((a, x) => a + x[k], 0) / xs.length;
    return { campaigns: xs.length, fill: Math.round(avg('fill') * 1000) / 10, ctr: Math.round(avg('ctr') * 100000) / 1000, ecpm: Math.round(avg('ecpm') * 100) / 100 }; };

  // Guardrails
  const pubs = audit.filter(a => PUBLISHED.has(a.action) && ms(a.at) >= start && inTeam(userTeam[a.actor]));
  const overrides = pubs.filter(a => a.action.endsWith('_with_override'));
  const days = stats.filter(r => ms(r.day) >= start - DAY);
  const calls = days.reduce((a, r) => a + Number(r.total), 0), e5 = days.reduce((a, r) => a + Number(r.server_errors), 0), e4 = days.reduce((a, r) => a + Number(r.client_errors), 0);
  const lastSync = M.last_sync_at ? ms(M.last_sync_at) : null;

  const series = (f) => weekEnds.map((t, i) => ({ week: label(i), ...f(t, i) }));
  return {
    scope: { team: team || 'all', weeks: W, from: new Date(start).toISOString(), to: new Date(end).toISOString() },
    seeded_history: M.history_start ? { from: M.history_start, note: 'Eight weeks of seeded demo activity. Actions in the console add to it.' } : null,
    north_star: { source: 'real', label: 'Live campaigns on a segment that passed the checks', value: pct(nsNow.n, nsNow.of), n: nsNow.n, of: nsNow.of,
      series: series(t => { const x = ns(t); return { value: pct(x.n, x.of), n: x.n, of: x.of }; }) },
    user: {
      weekly_active_creators: { source: 'real', value: activeBy[W - 1].size, series: series((t, i) => ({ value: activeBy[i].size })) },
      week1_activation: { source: 'real', value: pct(activated.length, builders.length), n: activated.length, of: builders.length },
      reuse_rate: { source: 'real', value: pct(reused.length, launched.length), n: reused.length, of: launched.length },
      brief_to_live_days: { source: 'real', value: toLive.length ? Math.round(median(toLive) * 10) / 10 : null, segments: toLive.length },
      first_attempt_pass_rate: { source: 'real', value: pct(firsts.filter(r => r.status !== 'blocked').length, firsts.length), n: firsts.filter(r => r.status !== 'blocked').length, of: firsts.length,
        series: series((t, i) => ({ value: pct(firstPass[i].n, firstPass[i].of), n: firstPass[i].n, of: firstPass[i].of })) }
    },
    business: {
      blocked_attempts_by_rule: { source: 'real', value: Object.values(blockedByRule).reduce((a, b) => a + b, 0), by_rule: blockedByRule },
      duplicate_segments: { source: 'real', value: scoped.filter(s => dupes.has(s.id)).length, of: scoped.length },
      stale_segments: { source: 'real', value: stale.length, of: scoped.length, ids: stale.map(s => s.id) },
      revenue: { source: 'simulated', currency: 'USD', value: Math.round(revenue[W - 1]), series: series((t, i) => ({ value: Math.round(revenue[i]) })) },
      data_engineering_tickets: { source: 'not_tracked', value: null, note: 'The prototype has no ticket system.' }
    },
    guardrails: {
      sync_freshness_minutes: { source: 'real', value: lastSync ? Math.round((end - lastSync) / 6e4) : null, last_pull: M.last_sync_at || null, stale_after_minutes: 15 },
      api_error_rate: { source: 'real', value: pct(e5, calls), client_error_rate: pct(e4, calls), calls },
      override_rate: { source: 'real', value: pct(overrides.length, pubs.length), n: overrides.length, of: pubs.length },
      delivery_vs_legacy: { source: 'simulated', catalog: cohort(true), legacy: cohort(false) }
    }
  };
}

module.exports = { compute };
