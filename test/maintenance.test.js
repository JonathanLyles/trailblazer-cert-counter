// Maintenance due dates: the "next maintenance due" line, the under-7-days warning, and
// Maintenance Due certifications whose date has passed counting as expired.
// Every test uses a fixed "today" so results don't depend on when the suite runs.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  daysUntil, formatDate, isLapsed, isExpired, certStatus, nextMaintenance, dueText,
  activeCount, certCounts, summarize, toCsv, parseCsv,
} from '../public/core.js';

// Oct 21, 2026, mid-afternoon local time: the time of day must not matter
const TODAY = new Date(2026, 9, 21, 15, 30);

const cert = (title, status, maintenanceDueDate = null, expired = false) =>
  ({ title, status, expired, dateCompleted: null, maintenanceDueDate });
const due = (date, title = 'Due ' + date) => cert(title, 'Maintenance Due', date);
const person = (certs) => ({ handle: 'ada', name: 'Ada', employer: null, role: null, relationship: null, certs });

describe('daysUntil', () => {
  for (const [date, days] of [
    ['2026-10-21', 0],
    ['2026-10-22', 1],
    ['2026-10-20', -1],
    ['2026-10-1', -20],
    ['2026-11-1', 11],      // across a month end
    ['2026-11-2', 12],      // across the Nov 1 daylight saving change
    ['2027-1-1', 72],       // across a year end
    ['2027-4-16', 177],
    ['2027-04-16', 177],    // padded
  ]) {
    test(`${date} is ${days} days away`, () => {
      assert.equal(daysUntil(date, TODAY), days);
    });
  }

  test('time of day does not matter', () => {
    assert.equal(daysUntil('2026-10-22', new Date(2026, 9, 21, 0, 0, 1)), 1);
    assert.equal(daysUntil('2026-10-22', new Date(2026, 9, 21, 23, 59, 59)), 1);
  });

  for (const bad of [null, undefined, '', 'soon', '2027-13-1', '2027-2-30', '2027-4', '16/04/2027', 20270416]) {
    test(`${JSON.stringify(bad)} is not a date`, () => {
      assert.equal(daysUntil(bad, TODAY), null);
    });
  }
});

describe('formatDate', () => {
  test('short US format, independent of the viewer\'s time zone', () => {
    assert.equal(formatDate('2027-4-16'), 'Apr 16, 2027');
    assert.equal(formatDate('2026-12-04'), 'Dec 4, 2026');
  });
  test('not a date', () => {
    assert.equal(formatDate('soon'), null);
  });
});

describe('lapsed certifications count as expired', () => {
  test('Maintenance Due with a past date has lapsed', () => {
    const c = due('2026-10-20');
    assert.equal(isLapsed(c, TODAY), true);
    assert.equal(isExpired(c, TODAY), true);
    assert.equal(certStatus(c, TODAY), 'Expired');
  });

  test('due today or later has not lapsed', () => {
    for (const d of ['2026-10-21', '2026-10-22', '2027-4-16']) {
      assert.equal(isLapsed(due(d), TODAY), false, d);
      assert.equal(isExpired(due(d), TODAY), false, d);
      assert.equal(certStatus(due(d), TODAY), 'Maintenance Due', d);
    }
  });

  test('only Maintenance Due certifications can lapse', () => {
    for (const status of ['Active', 'Retired', null]) {
      const c = cert('X', status, '2020-1-1');
      assert.equal(isLapsed(c, TODAY), false, String(status));
      assert.equal(isExpired(c, TODAY), false, String(status));
      assert.equal(certStatus(c, TODAY), status, String(status));
    }
  });

  test('already expired stays expired, and is not reported as lapsed', () => {
    const c = cert('X', 'Expired', '2020-1-1', true);
    assert.equal(isExpired(c, TODAY), true);
    assert.equal(isLapsed(c, TODAY), false);
    assert.equal(certStatus(c, TODAY), 'Expired');
  });

  test('a missing or unreadable date does not lapse', () => {
    for (const d of [null, 'soon']) assert.equal(isLapsed(due(d), TODAY), false, String(d));
  });
});

describe('nextMaintenance', () => {
  test('nothing in Maintenance Due', () => {
    assert.equal(nextMaintenance(person([cert('A', 'Active', '2026-10-25'), cert('R', 'Retired', '2026-10-25')]), TODAY), null);
    assert.equal(nextMaintenance(person([]), TODAY), null);
  });

  test('error and loading rows have none', () => {
    assert.equal(nextMaintenance({ handle: 'x', error: 'No profile with this handle' }, TODAY), null);
    assert.equal(nextMaintenance({ handle: 'x', pending: true }, TODAY), null);
  });

  test('earliest date, with how many certifications are due that day', () => {
    const r = person([due('2027-4-16'), due('2026-12-4'), due('2027-4-16'), due('2026-12-04'), cert('A', 'Active', '2026-10-22')]);
    assert.deepEqual(nextMaintenance(r, TODAY), { date: '2026-12-4', days: 44, count: 2, soon: false });
  });

  test('lapsed and expired certifications are skipped', () => {
    const r = person([due('2026-10-15'), cert('E', 'Maintenance Due', '2026-10-23', true), due('2027-4-16')]);
    assert.deepEqual(nextMaintenance(r, TODAY), { date: '2027-4-16', days: 177, count: 1, soon: false });
  });

  test('none left once every due date has passed', () => {
    assert.equal(nextMaintenance(person([due('2026-10-15'), due('2025-1-1')]), TODAY), null);
  });

  test('unreadable dates are skipped', () => {
    assert.equal(nextMaintenance(person([due('soon'), due(null)]), TODAY), null);
    assert.equal(nextMaintenance(person([due('soon'), due('2026-11-1')]), TODAY).date, '2026-11-1');
  });

  for (const [date, days, soon] of [
    ['2026-10-21', 0, true],
    ['2026-10-22', 1, true],
    ['2026-10-27', 6, true],
    ['2026-10-28', 7, false],
    ['2026-11-30', 40, false],
  ]) {
    test(`due in ${days} days: soon = ${soon}`, () => {
      const next = nextMaintenance(person([due(date)]), TODAY);
      assert.equal(next.days, days);
      assert.equal(next.soon, soon);
    });
  }
});

describe('dueText', () => {
  for (const [next, text] of [
    [{ date: '2027-4-16', days: 177, count: 1 }, 'Next maintenance due Apr 16, 2027 (in 177 days)'],
    [{ date: '2027-4-16', days: 177, count: 7 }, 'Next maintenance due Apr 16, 2027 (in 177 days) · 7 certifications'],
    [{ date: '2026-10-28', days: 7, count: 1 }, 'Next maintenance due Oct 28, 2026 (in 7 days)'],
    [{ date: '2026-10-23', days: 2, count: 2 }, 'Next maintenance due Oct 23, 2026 (in 2 days) · 2 certifications'],
    [{ date: '2026-10-22', days: 1, count: 1 }, 'Next maintenance due Oct 22, 2026 (tomorrow)'],
    [{ date: '2026-10-21', days: 0, count: 1 }, 'Next maintenance due Oct 21, 2026 (today)'],
  ]) {
    test(text, () => assert.equal(dueText(next), text));
  }
});

describe('counts, totals and CSV follow lapsing', () => {
  const r = person([due('2026-10-1', 'Lapsed'), cert('Kept', 'Active', '2027-1-1'), due('2027-1-1', 'Upcoming')]);

  test('a lapsed certification is not active', () => {
    assert.equal(activeCount(r, TODAY), 2);
    assert.deepEqual(certCounts(r, TODAY), { total: 3, active: 2 });
  });

  test('totals line agrees', () => {
    assert.deepEqual(summarize([r, { handle: 'x', error: 'e' }], TODAY), { profiles: 2, found: 1, certs: 3, active: 2 });
  });

  test('CSV agrees and lists the lapsed certification as Expired', () => {
    const [header, row] = parseCsv(toCsv([r], TODAY));
    assert.equal(row[header.indexOf('TotalCerts')], '3');
    assert.equal(row[header.indexOf('ActiveCerts')], '2');
    assert.equal(row[header.indexOf('Certs')], 'Lapsed (Expired); Kept (Active); Upcoming (Maintenance Due)');
  });

  // rows.map(certCounts) passes the index as the second argument; that must not be taken
  // as "today". Dates far in the past and future keep this stable on any real date.
  test('works when called through Array.map', () => {
    const dated = person([due('2000-1-1', 'Long lapsed'), due('2999-1-1', 'Far off'), cert('A', 'Active', '2000-1-1')]);
    assert.deepEqual([dated, dated].map(certCounts), [{ total: 3, active: 2 }, { total: 3, active: 2 }]);
    assert.deepEqual([dated].map(nextMaintenance)[0].date, '2999-1-1');
    assert.equal([dated].map(activeCount)[0], 2);
    assert.deepEqual([due('2000-1-1')].map(isExpired), [true]);
    assert.equal(summarize([dated], 'not a date').active, 2);
  });

  test('without dates nothing changes: the reported profile is still 23 of 23 active', () => {
    const ty = person([
      ...Array.from({ length: 11 }, (_, i) => cert('A' + i, 'Active')),
      ...Array.from({ length: 11 }, (_, i) => cert('M' + i, 'Maintenance Due')),
      cert('AI Associate', 'Retired'),
    ]);
    assert.deepEqual(certCounts(ty, TODAY), { total: 23, active: 23 });
  });
});
