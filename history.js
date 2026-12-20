'use strict';
// Seeded demo history (simulated). The prototype starts with eight weeks of
// activity so the Analytics page has trends to show. Everything here is labelled
// as seeded in the API response; actions taken in the console are added on top.
//
// The story follows the rollout plan: segments are imported on day 0, teams join
// in turn (ops-india pilots first, then ops-na, then data-science) and re-validate
// their segments through the catalog; a few segments are built in the catalog.

const DAY = 864e5;
const WEEKS = 8;
// When each team was onboarded (days after the import).
const ONBOARD = { platform: 0, 'ops-india': 7, 'ops-na': 28, 'data-science': 42 };
// Segments re-validated through the catalog: [segment, day].
const VALIDATED = [
  ['seg_2042', 9], ['seg_2044', 11], ['seg_2055', 15], ['seg_2072', 18], ['seg_2095', 22], ['seg_2077', 20], ['seg_2086', 24],
  ['seg_2043', 30], ['seg_2050', 32], ['seg_2051', 35], ['seg_2052', 37], ['seg_2081', 40],
  ['seg_2058', 47], ['seg_2060', 50], ['seg_2088', 53]
]; // seg_2041, seg_2084, seg_2090 and seg_2092 are still waiting, so the North Star is below 100%.
// Segments built in the catalog rather than imported: [segment, created day, published day].
const BUILT = [['seg_2063', 10, 11], ['seg_2066', 13, 14], ['seg_2070', 16, 18], ['seg_2097', 50, null]];
// Publish attempts blocked on the first try, with the rule that blocked them.
const FIRST_BLOCKED = { seg_2044: 'min_size', seg_2072: 'min_size', seg_2063: 'sensitive_signals', seg_2050: 'purpose', seg_2060: 'min_size' };
// Extra dry-runs per team per week, to give the activity chart some texture.
const DRY = { 'ops-india': ['priya', 'rahul'], 'ops-na': ['dana'], 'data-science': ['arjun'] };

async function addHistory(q, segments, campaigns, users) {
  const end = Date.now(), start = end - WEEKS * 7 * DAY;
  const at = (d, h = 10) => new Date(start + d * DAY + h * 36e5).toISOString();
  const seg = Object.fromEntries(segments.map(s => [s.id, s]));
  const team = Object.fromEntries(users.map(u => [u.id, u.team]));
  const run = (d, actor, segId, stage, status, blocked = '') =>
    q.run('INSERT INTO check_runs(at,actor,team,segment_id,stage,status,blocked) VALUES(?,?,?,?,?,?,?)', [at(d, 9), actor, team[actor], segId, stage, status, blocked]);
  const audit = (d, actor, action, segId, detail, h = 11) =>
    q.run('INSERT INTO audit(at,actor,role,action,segment_id,version,detail) VALUES(?,?,?,?,?,1,?)', [at(d, h), actor, users.find(u => u.id === actor).role, action, segId, detail]);

  for (const s of segments) {
    await q.run(`UPDATE audit SET at=? WHERE action='segment.migrated' AND segment_id=?`, [at(0, 8), s.id]);
    await q.run('UPDATE segments SET created_at=?, updated_at=? WHERE id=?', [at(0, 8), at(0, 8), s.id]);
  }
  for (const u of users) await q.run('UPDATE users SET created_at=? WHERE id=?', [at(ONBOARD[u.team] ?? 0, 8), u.id]);

  const publish = async (id, d) => {
    const s = seg[id], blockedRule = FIRST_BLOCKED[id];
    if (blockedRule) { await run(d - 1, s.owner, id, 'publish', 'blocked', blockedRule); await run(d, s.owner, id, 'dry_run', 'pass'); }
    await run(d, s.owner, id, 'publish', 'pass');
    await q.run('UPDATE segments SET updated_at=? WHERE id=?', [at(d, 11), id]);
  };
  for (const [id, d] of VALIDATED) {
    if (!seg[id]) continue;
    await run(d - 1, seg[id].owner, id, 'dry_run', FIRST_BLOCKED[id] ? 'blocked' : 'pass', FIRST_BLOCKED[id] || '');
    await publish(id, d);
    await audit(d, seg[id].owner, 'segment.publish', id, 'Re-validated in the catalog');
  }
  for (const [id, made, live] of BUILT) {
    if (!seg[id]) continue;
    await q.run(`DELETE FROM audit WHERE segment_id=? AND action='segment.migrated'`, [id]);
    await q.run('UPDATE segments SET created_at=?, updated_at=? WHERE id=?', [at(made, 10), at(made, 10), id]);
    await run(made, seg[id].owner, null, 'dry_run', 'pass');
    await run(made, seg[id].owner, id, 'create', 'pass');
    await audit(made, seg[id].owner, 'segment.created', id, 'Draft v1', 10);
    if (live != null) { await publish(id, live); await audit(live, seg[id].owner, 'segment.publish', id, 'Checks: pass'); }
  }
  for (const [t, people] of Object.entries(DRY))
    for (let d = ONBOARD[t] + 1, i = 0; d < WEEKS * 7; d += 3, i++)
      await run(d, people[i % people.length], null, 'dry_run', i % 5 === 0 ? 'warn' : 'pass');

  // Campaigns: spread launches over the eight weeks; a campaign on a catalog-built
  // segment launches a few days after that segment went live.
  const built = Object.fromEntries(BUILT.filter(b => b[2] != null).map(([id, , live]) => [id, live]));
  let k = 0;
  for (const c of campaigns) {
    const d = built[c.segment_id] != null ? built[c.segment_id] + 1 + (k % 4) : 1 + ((k * 13) % 54);
    await q.run('UPDATE campaigns SET created_at=?, updated_at=? WHERE id=?', [at(Math.min(d, WEEKS * 7 - 1), 12), at(Math.min(d, WEEKS * 7 - 1), 12), c.id]);
    k++;
  }
  await q.run(`INSERT INTO meta VALUES('history_start', ?)`, [new Date(start).toISOString()]);
}

module.exports = { addHistory };
