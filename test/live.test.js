// Live checks against the real services. Not part of `npm test`, because the
// results depend on Trailhead and salesforce.com being up and profiles not changing.
//   npm run test:live                                   calls the Worker code directly
//   $env:BASE_URL = 'https://...workers.dev'; npm run test:live   checks a deployed site
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lookup } from '../src/index.js';
import { cleanResult, certCounts, summarize, toCsv, parseCsv } from '../public/core.js';

const BASE = process.env.BASE_URL && process.env.BASE_URL.replace(/\/$/, '');

async function get(handle) {
  if (!BASE) return lookup(handle);
  const res = await fetch(`${BASE}/api/profile?handle=${encodeURIComponent(handle)}`);
  return res.json();
}

test('known public profile has certifications and page fields', async () => {
  const r = await get('mratkiewicz');
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.name, 'Martin Ratkiewicz');
  assert.ok(r.certs.length >= 20, `expected at least 20 certifications, got ${r.certs.length}`);
  assert.ok(r.certs.every((c) => typeof c.title === 'string' && c.title));
  assert.ok(r.certs.some((c) => !c.expired), 'expected some active certifications');
  for (const field of ['employer', 'role', 'relationship']) {
    assert.equal(typeof r[field], 'string', `${field} should be filled in (profile page readable?)`);
  }
});

test('handle that does not exist', async () => {
  const r = await get('nosuchhandle-xyz123');
  assert.equal(r.error, 'No profile with this handle');
});

test('totals for real profiles match the per-person counts and the CSV', async () => {
  const handles = ['mratkiewicz', 'singha', 'jrosenbloom', 'cpitroda1', 'nosuchhandle-xyz123'];
  const rows = [];
  for (const h of handles) rows.push(cleanResult(h, await get(h)));
  assert.ok(rows.every(Boolean), 'every reply should be usable');

  const s = summarize(rows);
  const counts = rows.map(certCounts).filter(Boolean);
  assert.equal(s.profiles, 5);
  assert.equal(s.found, 4, 'the made-up handle should be the only one not found');
  assert.equal(s.certs, counts.reduce((n, k) => n + k.total, 0));
  assert.equal(s.active, counts.reduce((n, k) => n + k.active, 0));
  assert.ok(s.active <= s.certs);

  // Each person's active count is their certifications minus the expired ones
  for (const r of rows.filter((x) => x.certs)) {
    assert.equal(certCounts(r).active, r.certs.filter((x) => x.expired !== true).length, r.handle);
  }

  const [header, ...lines] = parseCsv(toCsv(rows));
  const sum = (name) => lines.reduce((n, l) => n + Number(l[header.indexOf(name)] || 0), 0);
  assert.equal(sum('TotalCerts'), s.certs);
  assert.equal(sum('ActiveCerts'), s.active);
});

// Agentblazer status comes from a second query. If Trailhead renames the fields, the status
// silently goes missing (by design, so certifications keep working); this test notices.
test('Agentblazer status is read for real profiles', async () => {
  // mratkiewicz had earned Legend by Oct 2026, so the latest earned level is Innovator or higher
  const m = await get('mratkiewicz');
  assert.ok('agentblazer' in m, 'agentblazer missing: the Agentblazer query failed or its fields changed');
  assert.ok(m.agentblazer && ['Innovator', 'Legend'].includes(m.agentblazer.title), JSON.stringify(m.agentblazer));
  assert.match(m.agentblazer.edition, /^\d{4}$/);
  assert.ok(!isNaN(Date.parse(m.agentblazer.completedAt)), m.agentblazer.completedAt);
  // singha had no earned level (Oct 2026): present, and null or a real level
  const t = await get('singha');
  assert.ok('agentblazer' in t, 'agentblazer missing for singha');
  assert.ok(t.agentblazer === null || ['Champion', 'Innovator', 'Legend'].includes(t.agentblazer.title), JSON.stringify(t.agentblazer));
});

test('deployed page and its script load', { skip: !BASE && 'set BASE_URL to check a deployed site' }, async () => {
  const page = await fetch(BASE + '/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Relationship to Salesforce/);
  const script = await fetch(BASE + '/core.js');
  assert.equal(script.status, 200);
  assert.match(script.headers.get('Content-Type'), /javascript/);
});
