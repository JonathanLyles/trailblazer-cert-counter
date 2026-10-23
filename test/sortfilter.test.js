// Sorting and filtering the results table. The totals line and CSV export use the
// visible rows, so they are checked against each other for many sort/filter combinations.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sortRows, filterRows, filterOptions, certOptions, NOT_SET, DEFAULT_SORT,
  certCounts, summarize, toCsv, parseCsv,
} from '../public/core.js';
// Functions not written yet are reached through the namespace, so only their tests fail
import * as core from '../public/core.js';

// A person with `total` certifications, the first `expired` of them expired
const person = (handle, name, employer, role, relationship, total, expired = 0) => ({
  handle, name, employer, role, relationship,
  certs: Array.from({ length: total }, (_, i) => ({
    title: 'Cert ' + i, status: i < expired ? 'Expired' : 'Active', expired: i < expired,
    dateCompleted: null, maintenanceDueDate: null,
  })),
});

const A = person('ada', 'Ada Lovelace', 'CGI', 'Developer', 'Partner', 5, 1);   // 5 total, 4 active
const B = person('bob', 'bob', 'Acme', 'Consultant', 'Customer', 2);            // 2 total, 2 active
const C = person('ez', 'Émile Zola', null, 'Architect', null, 9, 5);         // 9 total, 4 active
const D = person('dave', null, 'Zeta', null, 'Partner', 0);                     // 0 total, name blank
const E = { handle: 'ghost', error: 'No profile with this handle' };
const F = { handle: 'wait', pending: true };
const ALL = [B, E, D, F, A, C];

const handles = (rows) => rows.map((r) => r.handle);
const sorted = (key, dir) => handles(sortRows(ALL, { key, dir }));

describe('sortRows', () => {
  test('default order is most certifications first, like before', () => {
    assert.deepEqual(DEFAULT_SORT, { key: 'total', dir: 'desc' });
    assert.deepEqual(handles(sortRows(ALL, DEFAULT_SORT)), ['ez', 'ada', 'bob', 'dave', 'ghost', 'wait']);
  });

  test('missing or unknown sort falls back to the default', () => {
    const expected = handles(sortRows(ALL, DEFAULT_SORT));
    assert.deepEqual(handles(sortRows(ALL)), expected);
    assert.deepEqual(handles(sortRows(ALL, { key: 'bogus', dir: 'up' })), expected);
  });

  for (const [key, dir, expected] of [
    ['total', 'asc', ['dave', 'bob', 'ada', 'ez']],
    // Ada and Émile both have 4 active: tie broken by name A to Z in both directions
    ['active', 'desc', ['ada', 'ez', 'bob', 'dave']],
    ['active', 'asc', ['dave', 'bob', 'ada', 'ez']],
    // Dave has no name, so his handle is used
    ['name', 'asc', ['ada', 'bob', 'dave', 'ez']],
    ['name', 'desc', ['ez', 'dave', 'bob', 'ada']],
    // Blank values last in both directions
    ['employer', 'asc', ['bob', 'ada', 'dave', 'ez']],
    ['employer', 'desc', ['dave', 'ada', 'bob', 'ez']],
    ['role', 'asc', ['ez', 'bob', 'ada', 'dave']],
    ['role', 'desc', ['ada', 'bob', 'ez', 'dave']],
    ['relationship', 'asc', ['bob', 'ada', 'dave', 'ez']],
    ['relationship', 'desc', ['ada', 'dave', 'bob', 'ez']],
  ]) {
    test(`${key} ${dir}`, () => {
      assert.deepEqual(sorted(key, dir), [...expected, 'ghost', 'wait']);
    });
  }

  test('error rows and loading rows stay at the bottom for every column and direction', () => {
    const rows = [F, E, A, { handle: 'wait2', pending: true }, { handle: 'ghost2', error: 'x' }, D];
    for (const key of ['name', 'employer', 'role', 'relationship', 'total', 'active']) {
      for (const dir of ['asc', 'desc']) {
        const out = sortRows(rows, { key, dir });
        const kinds = out.map((r) => (r.pending ? 'pending' : r.error ? 'error' : 'found'));
        assert.deepEqual(kinds, ['found', 'found', 'error', 'error', 'pending', 'pending'], `${key} ${dir}`);
      }
    }
  });

  test('text sorts ignore case and accents', () => {
    const rows = ['Zed', 'émile', 'adam', 'Eve'].map((n, i) => person('h' + i, n, null, null, null, 1));
    assert.deepEqual(sortRows(rows, { key: 'name', dir: 'asc' }).map((r) => r.name), ['adam', 'émile', 'Eve', 'Zed']);
  });

  test('numbers inside text sort in natural order', () => {
    const rows = ['user10', 'user2', 'user1'].map((h) => person(h, null, null, null, null, 1));
    assert.deepEqual(handles(sortRows(rows, { key: 'name', dir: 'asc' })), ['user1', 'user2', 'user10']);
  });

  test('does not change the input', () => {
    const before = JSON.stringify(ALL);
    sortRows(ALL, { key: 'name', dir: 'asc' });
    assert.equal(JSON.stringify(ALL), before);
  });
});

describe('sorting by Agentblazer status', () => {
  const ab = (title, level, completedAt) => ({ title, level, edition: completedAt.slice(0, 4), completedAt });
  const withStatus = (p, a) => ({ ...p, agentblazer: a });
  // Names are deliberately not in status order, so sorting by name can't pass these tests by accident
  const rows = [
    withStatus(person('champ25', 'Zoe', null, null, null, 1), ab('Champion', 1, '2025-09-23T11:34:26+00:00')),
    withStatus(person('legend', 'Abe', null, null, null, 1), ab('Legend', 3, '2026-01-05T00:00:00+00:00')),
    person('none', 'Nia', null, null, null, 1),                                                  // no status
    { handle: 'ghost', error: 'No profile with this handle' },
    withStatus(person('innov', 'Max', null, null, null, 1), ab('Innovator', 2, '2026-06-09T23:03:33+00:00')),
    withStatus(person('champ26', 'Kim', null, null, null, 1), ab('Champion', 1, '2026-03-11T05:19:19+00:00')),
    withStatus(person('nullab', 'Nell', null, null, null, 1), null),                             // none earned
  ];

  // The column is sortable like the others
  test('agentblazer is a sort key', () => {
    assert.ok(core.SORT_KEYS.includes('agentblazer'));
  });

  // Highest first: Legend, Innovator, Champion; within a level the newer one first.
  // People with no status (missing or null) go last, tie broken by name (Nell before Nia), then error rows
  test('descending: highest level first, newest first within a level, no status last', () => {
    assert.deepEqual(handles(sortRows(rows, { key: 'agentblazer', dir: 'desc' })),
      ['legend', 'innov', 'champ26', 'champ25', 'nullab', 'none', 'ghost']);
  });

  // Lowest first is the exact reverse for people with a status; no status still goes last
  test('ascending: lowest level first, older first within a level, no status still last', () => {
    assert.deepEqual(handles(sortRows(rows, { key: 'agentblazer', dir: 'asc' })),
      ['champ25', 'champ26', 'innov', 'legend', 'nullab', 'none', 'ghost']);
  });
});

describe('filterRows', () => {
  const filtered = (f) => handles(filterRows(ALL, f));

  test('no filters keeps every row in order', () => {
    assert.deepEqual(filtered({}), handles(ALL));
    assert.deepEqual(filtered({ text: '   ', employer: '', role: '', relationship: '' }), handles(ALL));
    assert.deepEqual(handles(filterRows(ALL)), handles(ALL));
  });

  for (const [text, expected] of [
    ['lovelace', ['ada']],        // name
    ['dave', ['dave']],           // handle
    ['acme', ['bob']],            // employer
    ['architect', ['ez']],     // role
    ['customer', ['bob']],        // relationship
    ['CGI', ['ada']],             // case
    ['emile', ['ez']],      // accents ignored in the search...
    ['ÉMILE', ['ez']],         // ...and in what is typed
    ['ada developer', ['ada']],   // all words must match
    ['ada consultant', []],
    ['partner', ['dave', 'ada']], // order kept
    ['ghost', ['ghost']],         // error rows findable by handle
    ['wait', ['wait']],           // loading rows findable by handle
  ]) {
    test(`search ${JSON.stringify(text)}`, () => {
      assert.deepEqual(filtered({ text }), expected);
    });
  }

  test('dropdowns match the exact value', () => {
    assert.deepEqual(filtered({ employer: 'CGI' }), ['ada']);
    assert.deepEqual(filtered({ employer: 'cgi' }), []);
    assert.deepEqual(filtered({ relationship: 'Partner' }), ['dave', 'ada']);
    assert.deepEqual(filtered({ role: 'Consultant' }), ['bob']);
  });

  test('"(not set)" matches blank values, including error and loading rows', () => {
    assert.deepEqual(filtered({ employer: NOT_SET }), ['ghost', 'wait', 'ez']);
    assert.deepEqual(filtered({ role: NOT_SET }), ['ghost', 'dave', 'wait']);
  });

  test('a dropdown value hides error and loading rows', () => {
    for (const f of [{ employer: 'CGI' }, { role: 'Developer' }, { relationship: 'Partner' }]) {
      assert.ok(filterRows(ALL, f).every((r) => !r.error && !r.pending), JSON.stringify(f));
    }
  });

  test('all filters must match', () => {
    assert.deepEqual(filtered({ role: 'Developer', relationship: 'Partner' }), ['ada']);
    assert.deepEqual(filtered({ relationship: 'Partner', text: 'zeta' }), ['dave']);
    assert.deepEqual(filtered({ employer: 'Acme', text: 'ada' }), []);
    assert.deepEqual(filtered({ employer: 'CGI', role: 'Consultant' }), []);
  });

  test('does not change the input', () => {
    const before = JSON.stringify(ALL);
    filterRows(ALL, { text: 'ada', relationship: 'Partner' });
    assert.equal(JSON.stringify(ALL), before);
  });
});

describe('filterOptions', () => {
  test('distinct values sorted A to Z with counts, and whether any are blank', () => {
    assert.deepEqual(filterOptions(ALL), {
      employer: { values: [{ value: 'Acme', count: 1 }, { value: 'CGI', count: 1 }, { value: 'Zeta', count: 1 }], blank: true },
      role: { values: [{ value: 'Architect', count: 1 }, { value: 'Consultant', count: 1 }, { value: 'Developer', count: 1 }], blank: true },
      relationship: { values: [{ value: 'Customer', count: 1 }, { value: 'Partner', count: 2 }], blank: true },
    });
  });

  test('loading rows are ignored', () => {
    const opts = filterOptions([A, F]);
    assert.equal(opts.employer.blank, false);
    assert.equal(opts.role.blank, false);
    assert.deepEqual(opts.relationship.values, [{ value: 'Partner', count: 1 }]);
  });

  test('values differing only by spelling stay separate', () => {
    const rows = [person('a', 'A', 'CGI', null, null, 1), person('b', 'B', 'CGI Inc.', null, null, 1), person('c', 'C', 'CGI', null, null, 1)];
    assert.deepEqual(filterOptions(rows).employer.values, [{ value: 'CGI', count: 2 }, { value: 'CGI Inc.', count: 1 }]);
  });

  test('no rows', () => {
    const empty = { values: [], blank: false };
    assert.deepEqual(filterOptions([]), { employer: empty, role: empty, relationship: empty });
  });
});

describe('cert filter', () => {
  test('any: people holding at least one chosen cert; all: every chosen cert', () => {
    assert.deepEqual(handles(filterRows(ALL, { certs: ['Cert 4'] })), ['ada', 'ez']);
    assert.deepEqual(handles(filterRows(ALL, { certs: ['Cert 1', 'Cert 6'] })), ['bob', 'ada', 'ez']);
    assert.deepEqual(handles(filterRows(ALL, { certs: ['Cert 1', 'Cert 6'], certMode: 'all' })), ['ez']);
  });

  test('no certs chosen keeps every row', () => {
    assert.equal(filterRows(ALL, { certs: [] }).length, ALL.length);
  });

  test('certOptions counts people per cert, most held first, ignoring loading and failed rows', () => {
    const opts = certOptions(ALL);
    assert.deepEqual(opts.slice(0, 3), [{ value: 'Cert 0', count: 3 }, { value: 'Cert 1', count: 3 }, { value: 'Cert 2', count: 2 }]);
    assert.equal(opts.length, 9);
  });

  // Active only, Any mode: an expired copy of a cert does not count as holding it
  // (Cert 0 is expired for Ada and Emile, active for Bob)
  test('active only ignores expired certs in any mode', () => {
    assert.deepEqual(handles(filterRows(ALL, { certs: ['Cert 0'] })), ['bob', 'ada', 'ez']);
    assert.deepEqual(handles(filterRows(ALL, { certs: ['Cert 0'], activeOnly: true })), ['bob']);
  });

  // Active only, All mode: every chosen cert must be held and not expired
  // (Emile holds Cert 4 expired and Cert 5 active)
  test('active only needs every chosen cert active in all mode', () => {
    assert.deepEqual(handles(filterRows(ALL, { certs: ['Cert 4', 'Cert 5'], certMode: 'all' })), ['ez']);
    assert.deepEqual(handles(filterRows(ALL, { certs: ['Cert 4', 'Cert 5'], certMode: 'all', activeOnly: true })), []);
    assert.deepEqual(handles(filterRows(ALL, { certs: ['Cert 5', 'Cert 6'], certMode: 'all', activeOnly: true })), ['ez']);
  });

  // The per-cert counts in the picker follow the Active only switch
  test('certOptions counts only active holders when active only is on', () => {
    const count = (opts, title) => opts.find((o) => o.value === title)?.count;
    assert.equal(count(certOptions(ALL), 'Cert 0'), 3);
    assert.equal(count(certOptions(ALL, { activeOnly: true }), 'Cert 0'), 1);
    assert.equal(count(certOptions(ALL, { activeOnly: true }), 'Cert 5'), 1);
  });

  // With one cert chosen, All and Any must give the same rows
  test('all mode with one cert matches any mode', () => {
    for (const cert of ['Cert 0', 'Cert 3', 'Cert 8']) {
      assert.deepEqual(handles(filterRows(ALL, { certs: [cert], certMode: 'all' })), handles(filterRows(ALL, { certs: [cert] })));
    }
  });

  // A chosen cert that nobody holds shows no rows rather than all rows
  test('a cert nobody holds returns no rows', () => {
    assert.deepEqual(filterRows(ALL, { certs: ['Not A Real Cert'] }), []);
    assert.deepEqual(filterRows(ALL, { certs: ['Not A Real Cert'], certMode: 'all' }), []);
  });

  // The cert filter combines with the dropdowns and the search box: every filter must match
  test('cert filter combines with a dropdown and with text search', () => {
    assert.deepEqual(handles(filterRows(ALL, { relationship: 'Partner', certs: ['Cert 1'] })), ['ada']);
    assert.deepEqual(handles(filterRows(ALL, { text: 'ada', certs: ['Cert 5'] })), []);
    assert.deepEqual(handles(filterRows(ALL, { text: 'zola', certs: ['Cert 5'] })), ['ez']);
  });

  // Failed lookups and rows still loading have no certs, so they never match a cert filter
  test('failed and loading rows never match a cert filter', () => {
    for (const certMode of ['any', 'all']) {
      const got = handles(filterRows(ALL, { certs: ['Cert 0'], certMode }));
      assert.ok(!got.includes('ghost') && !got.includes('wait'), got.join(','));
    }
  });

  // Filtering by cert must not change the rows or the filter object passed in
  test('cert filtering does not change its input', () => {
    const before = JSON.stringify(ALL);
    const filters = { certs: ['Cert 1', 'Cert 6'], certMode: 'all', activeOnly: true };
    filterRows(ALL, filters);
    assert.equal(JSON.stringify(ALL), before);
    assert.deepEqual(filters, { certs: ['Cert 1', 'Cert 6'], certMode: 'all', activeOnly: true });
  });

  // The picker's search ignores case and accents, like the main search box
  test('certTitleMatches ignores case and accents', () => {
    assert.equal(typeof core.certTitleMatches, 'function', 'certTitleMatches is exported from core.js');
    assert.equal(core.certTitleMatches('Salesforce Certified Platform Développeur', 'developpeur'), true);
    assert.equal(core.certTitleMatches('Salesforce Certified Platform Developer I', 'PLATFORM dev'), true);
    assert.equal(core.certTitleMatches('Salesforce Certified Administrator', 'architect'), false);
    assert.equal(core.certTitleMatches('Salesforce Certified Administrator', ''), true);
  });

  // A person whose profile lists the same cert twice is still one person in the count
  test('a duplicate cert on one profile is counted once', () => {
    const dup = { ...person('dup', 'Dup', null, null, null, 0), certs: [
      { title: 'Cert X', status: 'Active', expired: false, dateCompleted: null, maintenanceDueDate: null },
      { title: 'Cert X', status: 'Active', expired: false, dateCompleted: null, maintenanceDueDate: null },
    ] };
    assert.deepEqual(certOptions([dup]), [{ value: 'Cert X', count: 1 }]);
  });
});

describe('totals and CSV follow the visible rows', () => {
  const rows = generatedRows(71);
  const filters = [
    {},
    { relationship: 'Partner' },
    { text: 'cgi' },
    { role: 'Developer', relationship: 'Partner' },
    { employer: NOT_SET },
    { text: 'p1' },
  ];
  const sorts = ['name', 'employer', 'role', 'relationship', 'total', 'active']
    .flatMap((key) => [{ key, dir: 'asc' }, { key, dir: 'desc' }]);

  test('the filters actually narrow the list (so the checks below mean something)', () => {
    for (const f of filters.slice(1)) {
      const n = filterRows(rows, f).length;
      assert.ok(n > 0 && n < rows.length, `${JSON.stringify(f)} kept ${n} of ${rows.length}`);
    }
  });

  for (const f of filters) {
    test(`filter ${JSON.stringify(f)}`, () => {
      for (const s of sorts) {
        const visible = sortRows(filterRows(rows, f), s);
        const sum = summarize(visible);
        const counts = visible.map(certCounts).filter(Boolean);
        assert.equal(sum.profiles, visible.length);
        assert.equal(sum.found, counts.length);
        assert.equal(sum.certs, counts.reduce((n, k) => n + k.total, 0));
        assert.equal(sum.active, counts.reduce((n, k) => n + k.active, 0));

        const [header, ...lines] = parseCsv(toCsv(visible));
        const col = (name) => header.indexOf(name);
        const csvSum = (name) => lines.reduce((n, l) => n + Number(l[col(name)] || 0), 0);
        assert.equal(csvSum('TotalCerts'), sum.certs);
        assert.equal(csvSum('ActiveCerts'), sum.active);
        assert.deepEqual(lines.map((l) => l[col('Handle')]), handles(visible.filter((r) => !r.pending)), 'CSV rows in shown order');
      }
    });
  }
});

// A repeatable list shaped like a real upload, with a spread of employers, roles and
// relationships, some blanks, some errors and some still loading
function generatedRows(n) {
  let seed = 7;
  const rand = (max) => (seed = (seed * 1103515245 + 12345) % 2147483648) % max;
  const pick = (list) => list[rand(list.length)];
  const pickName = (i) => { const n = pick(['Ana', 'Émile', 'bob', 'Zoë', null]); return n && n + ' ' + i; };
  return Array.from({ length: n }, (_, i) => {
    const kind = rand(12);
    if (kind === 0) return { handle: 'err' + i, error: 'No profile with this handle' };
    if (kind === 1) return { handle: 'wait' + i, pending: true };
    const total = rand(20);
    return person(
      'p' + i,
      pickName(i),
      pick(['CGI', 'CGI Inc.', 'Acme', null]),
      pick(['Developer', 'Consultant', 'Architect', null]),
      pick(['Partner', 'Customer', 'Non-Customer / Prospect', null]),
      total,
      rand(total + 1),
    );
  });
}

describe('Leader, BU and email from an uploaded list', () => {
  const withList = (p, leader, bu, email) => ({ ...p, leader, bu, email });
  // Names deliberately out of step with the list fields, so a name sort can't pass by accident
  const P = withList(person('p', 'Zed', null, null, null, 1), 'Lee', 'Ops', 'p@example.com');
  const Q = withList(person('q', 'Amy', null, null, null, 1), 'Kim', 'Data & AI', 'q@example.com');
  const R = withList(person('r', 'Max', null, null, null, 1), 'Lee', null, null);
  const ROWS = [P, Q, R, E];

  // The Leader and BU dropdowns filter like the others, including "(not set)"
  test('filterRows by leader and bu', () => {
    assert.deepEqual(handles(filterRows(ROWS, { leader: 'Lee' })), ['p', 'r']);
    assert.deepEqual(handles(filterRows(ROWS, { bu: 'Data & AI' })), ['q']);
    assert.deepEqual(handles(filterRows(ROWS, { leader: 'Lee', bu: NOT_SET })), ['r']);
  });

  // The page asks for Leader and BU choices alongside the usual three; the default call is unchanged
  test('filterOptions can list Leader and BU choices', () => {
    const opts = filterOptions(ROWS, ['leader', 'bu']);
    assert.deepEqual(Object.keys(opts), ['leader', 'bu']);
    assert.deepEqual(opts.leader, { values: [{ value: 'Kim', count: 1 }, { value: 'Lee', count: 2 }], blank: true });
    assert.deepEqual(opts.bu, { values: [{ value: 'Data & AI', count: 1 }, { value: 'Ops', count: 1 }], blank: true });
    assert.deepEqual(Object.keys(filterOptions(ROWS)), ['employer', 'role', 'relationship']);
  });

  // The new columns sort A to Z / Z to A with blanks last, errors below; ties go by name
  for (const [key, dir, expected] of [
    ['leader', 'asc', ['q', 'r', 'p']],     // Kim, then Lee (Max before Zed)
    ['leader', 'desc', ['r', 'p', 'q']],    // Lee (Max, Zed), then Kim
    ['bu', 'asc', ['q', 'p', 'r']],         // Data & AI, Ops, blank
    ['bu', 'desc', ['p', 'q', 'r']],
    ['email', 'asc', ['p', 'q', 'r']],
    ['email', 'desc', ['q', 'p', 'r']],
  ]) {
    test(`sort by ${key} ${dir}`, () => {
      assert.ok(core.SORT_KEYS.includes(key), `${key} should be a sort key`);
      assert.deepEqual(handles(sortRows(ROWS, { key, dir })), [...expected, 'ghost']);
    });
  }

  // A row whose lookup found no name sorts by the Name from the file (its handle would sort last)
  test('sorting by name uses the file Name when Trailhead has none', () => {
    const rows = [person('b1', 'Bea', null, null, null, 1), { ...person('z9', null, null, null, null, 1), fileName: 'Abe' }];
    assert.deepEqual(handles(sortRows(rows, { key: 'name', dir: 'asc' })), ['z9', 'b1']);
  });
});
