// Per-person counts and the totals line. The table, the totals line and the CSV
// must all agree, so each is checked against the others.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { certCounts, summarize, toCsv, parseCsv } from '../public/core.js';

const c = (title, status = 'Active', expired = false) =>
  ({ title, status, expired, dateCompleted: null, maintenanceDueDate: null });
const person = (handle, certs) =>
  ({ handle, name: handle, employer: null, role: null, relationship: null, certs });

// The mix of a real profile when the miscount was reported:
// 11 Active, 11 Maintenance Due, 1 Retired, none expired
const reported = person('reported', [
  ...Array.from({ length: 11 }, (_, i) => c('Active ' + i, 'Active')),
  ...Array.from({ length: 11 }, (_, i) => c('Due ' + i, 'Maintenance Due')),
  c('AI Associate', 'Retired'),
]);
const mixed = person('mixed', [c('A'), c('B', 'Expired', true), c('C', 'Maintenance Due'), c('D', 'Expired', true)]);
const noCerts = person('nocerts', []);
const notFound = { handle: 'ghost', error: 'No profile with this handle' };
const pending = { handle: 'waiting', pending: true };

// Sum a CSV column, skipping blanks
function csvColumnSum(csv, name) {
  const [header, ...rows] = parseCsv(csv);
  const i = header.indexOf(name);
  return rows.reduce((n, r) => n + (r[i] === '' ? 0 : Number(r[i])), 0);
}

describe('certCounts (one person)', () => {
  test('Maintenance Due and Retired certifications count as active', () => {
    assert.deepEqual(certCounts(reported), { total: 23, active: 23 });
  });

  test('expired certifications count toward the total but not active', () => {
    assert.deepEqual(certCounts(mixed), { total: 4, active: 2 });
  });

  test('a profile with no certifications counts zero', () => {
    assert.deepEqual(certCounts(noCerts), { total: 0, active: 0 });
  });

  test('error and pending rows have no counts', () => {
    assert.equal(certCounts(notFound), null);
    assert.equal(certCounts(pending), null);
  });
});

describe('summarize (totals line)', () => {
  test('no rows', () => {
    assert.deepEqual(summarize([]), { profiles: 0, found: 0, certs: 0, active: 0 });
  });

  test('mixed rows: errors and pending rows are listed but add nothing', () => {
    assert.deepEqual(summarize([reported, notFound, mixed, pending, noCerts]), {
      profiles: 5,
      found: 3,
      certs: 23 + 4 + 0,
      active: 23 + 2 + 0,
    });
  });

  test('a profile with no certifications still counts as found', () => {
    assert.equal(summarize([noCerts]).found, 1);
  });

  test('after Stop, totals cover only the finished rows', () => {
    const stopped = [reported, pending, mixed, pending].filter((r) => !r.pending);
    assert.deepEqual(summarize(stopped), { profiles: 2, found: 2, certs: 27, active: 25 });
  });

  test('totals equal the sum of the per-person counts', () => {
    const rows = generatedRows(71);
    const s = summarize(rows);
    const counts = rows.map(certCounts).filter(Boolean);
    assert.equal(s.found, counts.length);
    assert.equal(s.certs, counts.reduce((n, k) => n + k.total, 0));
    assert.equal(s.active, counts.reduce((n, k) => n + k.active, 0));
    assert.equal(s.profiles, rows.length);
  });

  test('totals match the TotalCerts and ActiveCerts columns of the CSV', () => {
    const rows = generatedRows(71);
    const s = summarize(rows);
    const csv = toCsv(rows);
    assert.equal(csvColumnSum(csv, 'TotalCerts'), s.certs);
    assert.equal(csvColumnSum(csv, 'ActiveCerts'), s.active);
  });

  test('each CSV row has the same counts as certCounts', () => {
    const rows = generatedRows(71).filter((r) => !r.pending);
    const [header, ...lines] = parseCsv(toCsv(rows));
    const [h, t, a] = ['Handle', 'TotalCerts', 'ActiveCerts'].map((n) => header.indexOf(n));
    assert.equal(lines.length, rows.length);
    lines.forEach((line, i) => {
      const k = certCounts(rows[i]);
      assert.equal(line[h], rows[i].handle);
      assert.equal(line[t], k ? String(k.total) : '');
      assert.equal(line[a], k ? String(k.active) : '');
    });
  });
});

// A repeatable list shaped like a real upload: mostly found profiles with varied
// certifications, plus some errors, some with none, and some still pending
function generatedRows(n) {
  let seed = 42;
  const rand = (max) => (seed = (seed * 1103515245 + 12345) % 2147483648) % max;
  const statuses = [['Active', false], ['Maintenance Due', false], ['Retired', false], ['Expired', true]];
  return Array.from({ length: n }, (_, i) => {
    const kind = rand(10);
    if (kind === 0) return { handle: 'err' + i, error: 'No profile with this handle' };
    if (kind === 1) return { handle: 'wait' + i, pending: true };
    if (kind === 2) return person('none' + i, []);
    return person('p' + i, Array.from({ length: 1 + rand(25) }, (_, j) => {
      const [status, expired] = statuses[rand(statuses.length)];
      return c(`Cert ${j}`, status, expired);
    }));
  });
}
