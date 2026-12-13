// Tests for the Badge parade logic in public/core.js: cert families, the hex mountain,
// the Fresh badges wall and the Filter button's quick filters. Dates are fixed with `today`.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  certFamily, FAMILIES, isFresh, teamStats, hexTree, TREE_SLOTS, freshBadges, isMilestone, filterRows,
} from '../public/core.js';

const TODAY = new Date(2026, 11, 13);  // Dec 13, 2026
const cert = (title, dateCompleted, extra = {}) => ({ title, status: 'Active', expired: false, dateCompleted, maintenanceDueDate: null, ...extra });

describe('certFamily', () => {
  for (const [title, family] of [
    ['Administrator', 'admin'],
    ['Advanced Administrator', 'admin'],
    ['Platform App Builder', 'admin'],
    ['Business Analyst', 'admin'],
    ['Platform Developer I', 'developer'],
    ['JavaScript Developer I', 'developer'],
    ['Sales Cloud Consultant', 'consultant'],
    ['Data Cloud Consultant', 'consultant'],
    ['AI Associate', 'ai'],
    ['Agentforce Specialist', 'ai'],
    ['Application Architect', 'architect'],
    ['B2C Commerce Architect', 'architect'],
    ['', 'admin'],
  ]) {
    test(`${JSON.stringify(title)} is ${family}`, () => assert.equal(certFamily(title), family));
  }

  test('there are five families, each with a label', () => {
    assert.deepEqual(FAMILIES.map((f) => f.key), ['admin', 'developer', 'consultant', 'ai', 'architect']);
    assert.ok(FAMILIES.every((f) => f.label));
  });
});

describe('isFresh', () => {
  test('today and the 29 days before it count; 30 days ago does not', () => {
    assert.equal(isFresh(cert('A', '2026-12-13'), TODAY), true);
    assert.equal(isFresh(cert('A', '2026-11-14'), TODAY), true);
    assert.equal(isFresh(cert('A', '2026-11-13'), TODAY), false);
  });

  test('future, missing or broken dates are not fresh', () => {
    assert.equal(isFresh(cert('A', '2026-12-20'), TODAY), false);
    assert.equal(isFresh(cert('A', null), TODAY), false);
    assert.equal(isFresh(cert('A', 'soon'), TODAY), false);
  });
});

const TEAM = [
  { handle: 'ada', name: 'Ada', agentblazer: { title: 'Champion' }, certs: [cert('Administrator', '2020-1-1'), cert('Platform Developer I', '2026-12-10')] },
  { handle: 'bob', name: 'Bob', certs: [cert('AI Associate', '2026-12-1')] },
  { handle: 'cat', name: 'Cat', certs: [] },
  { handle: 'dan', error: 'No profile with this handle' },
  { handle: 'eve', pending: true },
];

describe('teamStats', () => {
  test('counts certs, certified people, Agentblazers, fresh certs and families over found rows', () => {
    const s = teamStats(TEAM, TODAY);
    assert.equal(s.people, 5);
    assert.equal(s.found, 3);
    assert.equal(s.certs, 3);
    assert.equal(s.certified, 2);
    assert.equal(s.agentblazers, 1);
    assert.equal(s.fresh, 2);
    assert.deepEqual(s.families, { admin: 1, developer: 1, consultant: 0, ai: 1, architect: 0 });
    assert.deepEqual(s.freshFamilies, { admin: 0, developer: 1, consultant: 0, ai: 1, architect: 0 });
  });
});

describe('hexTree', () => {
  const stats = (families, freshFamilies = {}) => ({ families, freshFamilies });

  test('no certs, no hexes', () => {
    assert.deepEqual(hexTree(stats({})).hexes, []);
  });

  test('a small team gets one hex per cert, the peak first', () => {
    const t = hexTree(stats({ admin: 5 }));
    assert.equal(t.hexes.length, 5);
    assert.equal(t.exact, true);
    assert.equal(t.perHex, 1);
    // Rows from the peak: 1, 2, then a partial base of 2
    assert.deepEqual(t.hexes.map((h) => h.row), [2, 2, 1, 1, 0]);
    assert.deepEqual(t.hexes.map((h) => h.rowLength), [2, 2, 2, 2, 1]);
  });

  test('a big team always gets 78 hexes, each a slice', () => {
    const t = hexTree(stats({ admin: 300, developer: 90, consultant: 10, ai: 0, architect: 1 }));
    assert.equal(t.hexes.length, TREE_SLOTS);
    assert.equal(t.exact, false);
    assert.equal(Math.round(t.perHex * 10) / 10, 5.1);
    // Twelve rows, a full triangle
    assert.equal(Math.max(...t.hexes.map((h) => h.row)), 11);
  });

  test('every family that holds a cert shows, even a tiny one', () => {
    const t = hexTree(stats({ admin: 1000, architect: 1 }));
    assert.ok(t.hexes.some((h) => h.family === 'architect'));
    assert.equal(t.hexes.length, TREE_SLOTS);
  });

  test('the biggest family is the base, and fresh certs glint', () => {
    const t = hexTree(stats({ admin: 3, developer: 10 }, { admin: 1 }));
    assert.equal(t.hexes[0].family, 'developer');
    assert.equal(t.hexes.filter((h) => h.fresh).length, 1);
    assert.ok(t.hexes.filter((h) => h.fresh).every((h) => h.family === 'admin'));
  });
});

describe('isMilestone', () => {
  test('5th, 10th to 50th by tens, then every 25th', () => {
    const hits = Array.from({ length: 150 }, (_, i) => i + 1).filter(isMilestone);
    assert.deepEqual(hits, [5, 10, 20, 30, 40, 50, 75, 100, 125, 150]);
  });
});

describe('freshBadges', () => {
  test('lists the last 30 days newest first, with name, family and date', () => {
    const wall = freshBadges(TEAM, TODAY);
    assert.deepEqual(wall.map((e) => [e.handle, e.title, e.family]), [['ada', 'Platform Developer I', 'developer'], ['bob', 'AI Associate', 'ai']]);
    assert.equal(wall[0].name, 'Ada');
    assert.equal(wall[0].dateCompleted, '2026-12-10');
  });

  test('tags a first cert ever', () => {
    const bob = freshBadges(TEAM, TODAY).find((e) => e.handle === 'bob');
    assert.ok(bob.moments.includes('First cert ever'));
  });

  test('tags round-number certs', () => {
    const certs = Array.from({ length: 9 }, (_, i) => cert('Old ' + i, '2025-1-' + (i + 1))).concat(cert('Newest', '2026-12-12'));
    const [e] = freshBadges([{ handle: 'p', certs }, { handle: 'q', certs: [] }], TODAY);
    assert.deepEqual(e.moments, ['10th cert', 'First on the team']);
  });

  test('first on the team only when nobody earned that cert earlier; a same-day tie is first for both', () => {
    const rows = [
      { handle: 'a', certs: [cert('Old one', '2020-1-1'), cert('Shared', '2026-12-5')] },
      { handle: 'b', certs: [cert('Old two', '2020-1-1'), cert('Shared', '2026-12-5')] },
      { handle: 'c', certs: [cert('Old three', '2020-1-1'), cert('Shared', '2026-12-8')] },
    ];
    const wall = freshBadges(rows, TODAY);
    const first = (h) => wall.find((e) => e.handle === h).moments.includes('First on the team');
    assert.equal(first('a'), true);
    assert.equal(first('b'), true);
    assert.equal(first('c'), false);
  });

  test('no order-based tags when some of a person\'s certs have no date', () => {
    const [e] = freshBadges([{ handle: 'p', certs: [cert('Undated', null), cert('New', '2026-12-12')] }], TODAY);
    assert.deepEqual(e.moments, []);
  });

  test('a single lookup never says first on the team', () => {
    const [e] = freshBadges([{ handle: 'p', certs: [cert('Old', '2020-1-1'), cert('New', '2026-12-12')] }], TODAY);
    assert.deepEqual(e.moments, []);
  });
});

describe('quick filters', () => {
  const handles = (quick) => filterRows(TEAM, { quick, today: TODAY }).map((r) => r.handle);

  test('Agentblazers', () => assert.deepEqual(handles(['agentblazer']), ['ada']));
  test('earned in the last 30 days', () => assert.deepEqual(handles(['recent']), ['ada', 'bob']));
  test('has certs', () => assert.deepEqual(handles(['has']), ['ada', 'bob']));
  test('no certs yet leaves out failed and pending lookups', () => assert.deepEqual(handles(['none']), ['cat']));
  test('chips combine with AND', () => assert.deepEqual(handles(['recent', 'agentblazer']), ['ada']));
  test('no chips keeps everyone', () => assert.equal(filterRows(TEAM, { quick: [] }).length, TEAM.length));
});
