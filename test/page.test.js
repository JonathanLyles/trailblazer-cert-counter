// Tests for the page's logic in public/core.js. Requests to the Worker are stubbed,
// and the 45-second timeout is checked on a fake clock.
import { describe, test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  normalizeHandle,
  handlesFromFile,
  cleanResult,
  fetchProfile,
  activeCount,
  toCsv,
  csvFile,
  THEME_KEY,
  currentTheme,
  otherTheme,
} from '../public/core.js';
// Functions not written yet are reached through the namespace, so only their tests fail
import * as core from '../public/core.js';

afterEach(() => mock.restoreAll());

const goodCert = { title: 'Admin', status: 'Active', expired: false, dateCompleted: '2024-1-2', maintenanceDueDate: null };
const goodReply = {
  handle: 'ada', name: 'Ada Lovelace', employer: 'CGI', role: 'Developer', relationship: 'Partner', certs: [goodCert],
};

describe('normalizeHandle', () => {
  for (const [input, expected] of [
    ['ada', 'ada'],
    ['  ada  ', 'ada'],
    ['"ada"', 'ada'],
    ['@ada', 'ada'],
    ['https://www.salesforce.com/trailblazer/ada', 'ada'],
    ['https://www.salesforce.com/trailblazer/ada?tab=certs', 'ada'],
    ['https://trailblazer.me/id/ada-l', 'ada-l'],
    ['https://trailhead.com/me/ada.l', 'ada.l'],
    ['', ''],
    [null, ''],
    [undefined, ''],
    ['not a handle', ''],
    ['a'.repeat(81), ''],
  ]) {
    test(JSON.stringify(input) + ' -> ' + JSON.stringify(expected), () => {
      assert.equal(normalizeHandle(input), expected);
    });
  }
});

describe('handlesFromFile', () => {
  test('one line of comma-separated handles (the uploaded list)', async () => {
    const text = await readFile(new URL('./fixtures/trailheadprofiles.csv', import.meta.url), 'utf8');
    const { list, skipped } = handlesFromFile(text);
    assert.equal(list.length, 10);
    assert.equal(list[0], 'mratkiewicz');
    assert.equal(list[9], 'lbarion');
    assert.ok(list.includes('philipp-elias-kriegbaum'));
    assert.equal(skipped, 0);
  });

  test('one handle per row with a handle header', () => {
    assert.deepEqual(handlesFromFile('handle\nada\nbob\n'), { list: ['ada', 'bob'], skipped: 0 });
  });

  test('one handle per row without a header', () => {
    assert.deepEqual(handlesFromFile('ada\r\nbob\r\ncat'), { list: ['ada', 'bob', 'cat'], skipped: 0 });
  });

  test('handles in a second column, found by header', () => {
    assert.deepEqual(handlesFromFile('Name,Trailhead Handle\nAda,ada\nBob,bob'), { list: ['ada', 'bob'], skipped: 0 });
  });

  test('profile links instead of handles', () => {
    const text = 'profile\nhttps://www.salesforce.com/trailblazer/ada\nhttps://trailblazer.me/id/bob';
    assert.deepEqual(handlesFromFile(text).list, ['ada', 'bob']);
  });

  test('duplicates removed, ignoring case', () => {
    assert.deepEqual(handlesFromFile('handle\nada\nAda\nbob\nada').list, ['ada', 'bob']);
  });

  test('blank or invalid entries counted as skipped', () => {
    assert.deepEqual(handlesFromFile('handle,name\nada,Ada\n,Blank\nnot valid!,Bad\nbob,Bob'), { list: ['ada', 'bob'], skipped: 2 });
  });

  test('quoted cells and a byte order mark', () => {
    assert.deepEqual(handlesFromFile('﻿handle\n"ada"\n"bob"').list, ['ada', 'bob']);
  });

  test('empty file', () => {
    assert.deepEqual(handlesFromFile(''), { list: [], skipped: 0 });
    assert.deepEqual(handlesFromFile('\n\n  \n'), { list: [], skipped: 0 });
  });
});

describe('cleanResult', () => {
  for (const [label, data] of [
    ['null', null],
    ['an HTML string', '<html>error</html>'],
    ['a number', 5],
    ['an empty object', {}],
    ['certs that are not a list', { certs: 'x' }],
    ['an error that is not text, without certs', { error: { a: 1 } }],
  ]) {
    test(`${label} is unusable`, () => {
      assert.equal(cleanResult('ada', data), null);
    });
  }

  test('an error message wins', () => {
    assert.deepEqual(cleanResult('ada', { error: 'Nope', certs: [goodCert] }), { handle: 'ada', error: 'Nope' });
  });

  test('an error that is not text is ignored', () => {
    const r = cleanResult('ada', { error: { a: 1 }, certs: [] });
    assert.equal(r.error, undefined);
    assert.deepEqual(r.certs, []);
  });

  test('a good reply keeps its fields', () => {
    assert.deepEqual(cleanResult('ada', goodReply), goodReply);
  });

  test('the handle comes from the request, not the reply', () => {
    assert.equal(cleanResult('ada', { ...goodReply, handle: 'someone-else' }).handle, 'ada');
  });

  test('fields that are not text become null', () => {
    const r = cleanResult('ada', { name: 5, employer: {}, role: ['x'], relationship: true, certs: [] });
    assert.deepEqual(r, { handle: 'ada', name: null, employer: null, role: null, relationship: null, certs: [] });
  });

  // A good Agentblazer status from the Worker is kept as is
  test('keeps a good Agentblazer status', () => {
    const agentblazer = { title: 'Innovator', level: 2, edition: '2026', completedAt: '2026-06-09T23:03:33+00:00' };
    assert.deepEqual(cleanResult('ada', { ...goodReply, agentblazer }).agentblazer, agentblazer);
  });

  // Anything else (none earned, not readable, or a bad shape) is left out, and the page shows a blank
  for (const [label, agentblazer] of [
    ['null', null], ['a string', 'Champion'], ['no title', { level: 1, completedAt: '2026-01-01T00:00:00Z' }],
    ['no earned date', { title: 'Champion', level: 1, completedAt: null }], ['a title that is not text', { title: 5, completedAt: '2026-01-01T00:00:00Z' }],
  ]) {
    test(`an Agentblazer status that is ${label} is left out`, () => {
      assert.ok(!('agentblazer' in cleanResult('ada', { ...goodReply, agentblazer })));
    });
  }

  // Odd values in an otherwise good status are tidied: edition and level are only kept when usable
  test('an Agentblazer status with odd edition or level is tidied', () => {
    const r = cleanResult('ada', { ...goodReply, agentblazer: { title: ' Champion ', level: 'x', edition: 2026, completedAt: '2026-01-01T00:00:00Z' } });
    assert.deepEqual(r.agentblazer, { title: 'Champion', level: null, edition: null, completedAt: '2026-01-01T00:00:00Z' });
  });

  test('bad certification entries are dropped or repaired', () => {
    const r = cleanResult('ada', { certs: [null, 3, 'x', { title: null, status: 5, expired: 'yes' }, { title: 'B', expired: true }] });
    assert.deepEqual(r.certs, [
      { title: 'Unnamed certification', status: null, expired: false, dateCompleted: null, maintenanceDueDate: null },
      { title: 'B', status: null, expired: true, dateCompleted: null, maintenanceDueDate: null },
    ]);
  });
});

describe('fetchProfile', () => {
  const stub = (impl) => mock.method(globalThis, 'fetch', impl);

  test('asks the Worker for the handle and returns the cleaned reply', async () => {
    const f = stub(async () => new Response(JSON.stringify(goodReply)));
    assert.deepEqual(await fetchProfile('a.b'), { ...goodReply, handle: 'a.b' });
    assert.equal(String(f.mock.calls[0].arguments[0]), '/api/profile?handle=a.b');
  });

  test('encodes the handle in the URL', async () => {
    const f = stub(async () => new Response(JSON.stringify(goodReply)));
    await fetchProfile('a&b=c');
    assert.equal(String(f.mock.calls[0].arguments[0]), '/api/profile?handle=a%26b%3Dc');
  });

  test('Worker unreachable', async () => {
    stub(async () => { throw new TypeError('Failed to fetch'); });
    assert.deepEqual(await fetchProfile('ada'), {
      handle: 'ada', error: 'Could not reach the lookup service. Check your connection and try again.',
    });
  });

  // The time limit makes the test fail if the code waits on the real clock instead of the fake one
  test('gives up after exactly 45 seconds', { timeout: 2000 }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    stub((url, init = {}) => new Promise((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    let settled = false;
    const result = fetchProfile('ada').finally(() => (settled = true));
    t.mock.timers.tick(44999);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false, 'should still be waiting at 44.999s');
    t.mock.timers.tick(1);
    assert.deepEqual(await result, { handle: 'ada', error: 'The lookup took too long. Try this handle again.' });
  });

  test('an unusable reply reports its HTTP status', async () => {
    stub(async () => new Response('<html>Error 1101</html>', { status: 502 }));
    assert.deepEqual(await fetchProfile('ada'), { handle: 'ada', error: 'The lookup service sent an unexpected reply (HTTP 502)' });
  });

  test('an error from the Worker is passed on', async () => {
    stub(async () => new Response(JSON.stringify({ handle: 'ada', error: 'The lookup failed unexpectedly. Try again in a moment.' }), { status: 500 }));
    assert.deepEqual(await fetchProfile('ada'), { handle: 'ada', error: 'The lookup failed unexpectedly. Try again in a moment.' });
  });
});

describe('activeCount', () => {
  test('counts certifications that are not expired', () => {
    assert.equal(activeCount({ certs: [goodCert, { ...goodCert, expired: true }, { ...goodCert, status: 'Maintenance Due' }] }), 2);
  });
  test('error rows count zero', () => {
    assert.equal(activeCount({ handle: 'ada', error: 'x' }), 0);
  });
});

describe('CSV export', () => {
  const HEADER = 'Handle,Name,Employer,Role,RelationshipToSalesforce,TotalCerts,ActiveCerts,AgentblazerStatus,Certs,Error';

  test('header and a normal row', () => {
    const csv = toCsv([{ ...goodReply, certs: [goodCert, { ...goodCert, title: 'Dev', status: 'Expired', expired: true }] }]);
    // The certification list is quoted because it contains semicolons
    assert.equal(csv, HEADER + '\r\nada,Ada Lovelace,CGI,Developer,Partner,2,1,,"Admin (Active); Dev (Expired)",');
  });

  test('commas, quotes and line breaks are escaped', () => {
    const csv = toCsv([{ handle: 'ada', name: 'Smith, "Jr"\nII', employer: null, role: null, relationship: null, certs: [] }]);
    assert.equal(csv.split('\r\n')[1], 'ada,"Smith, ""Jr""\nII",,,,0,0,,,');
  });

  test('text that a spreadsheet would run as a formula is prefixed with an apostrophe', () => {
    const csv = toCsv([{ handle: 'ada', name: '=HYPERLINK("http://x/")', employer: '+1', role: '@SUM(A1)', relationship: '-2', certs: [] }]);
    assert.equal(csv.split('\r\n')[1], `ada,"'=HYPERLINK(""http://x/"")",'+1,'@SUM(A1),'-2,0,0,,,`);
  });

  test('error rows keep the message and leave counts blank', () => {
    assert.equal(toCsv([{ handle: 'ada', error: 'No profile with this handle' }]).split('\r\n')[1], 'ada,,,,,,,,,No profile with this handle');
  });

  // The latest earned Agentblazer level goes in its own column, after ActiveCerts
  test('Agentblazer status has its own column', () => {
    const csv = toCsv([{ ...goodReply, agentblazer: { title: 'Innovator', level: 2, edition: '2026', completedAt: '2026-06-09T23:03:33+00:00' } }]);
    assert.equal(csv.split('\r\n')[1], 'ada,Ada Lovelace,CGI,Developer,Partner,1,1,Innovator 2026,Admin (Active),');
  });

  test('pending rows are left out', () => {
    assert.equal(toCsv([{ handle: 'ada', pending: true }]), HEADER);
  });

  test('downloaded file starts with a byte order mark so Excel reads accented names', () => {
    const rows = [{ ...goodReply, name: 'Hélène Côté' }];
    assert.equal(csvFile(rows), '﻿' + toCsv(rows));
  });
});

describe('agentblazerText', () => {
  // The column shows the level and the year it was earned for
  test('level and edition year', () => {
    assert.equal(core.agentblazerText({ title: 'Innovator', edition: '2026' }), 'Innovator 2026');
  });

  // Without an edition, just the level
  test('level alone when there is no edition', () => {
    assert.equal(core.agentblazerText({ title: 'Champion', edition: null }), 'Champion');
  });

  // No status shows as an empty cell
  test('no status is an empty string', () => {
    assert.equal(core.agentblazerText(null), '');
    assert.equal(core.agentblazerText(undefined), '');
  });
});

describe('peopleFromTable', () => {
  const PEOPLE = [
    ['Name', 'profileId', 'Leader', 'BU', 'email'],
    ['M. Ratkiewicz', 'mratkiewicz', 'Alex Rivera', 'Salesforce Practice', 'm.ratkiewicz@example.com'],
    ['A. Singh', 'https://www.salesforce.com/trailblazer/singha', 'Alex Rivera', 'Salesforce Practice', 'a.singh@example.com'],
    ['M. Shepard', 'melissashepard', '', 'Data & AI', ''],
  ];

  // The user story's columns: profileId is the handle; Name, Leader, BU and email come along with it
  test('reads Name, profileId, Leader, BU and email', () => {
    assert.deepEqual(core.peopleFromTable(PEOPLE), {
      list: [
        { handle: 'mratkiewicz', name: 'M. Ratkiewicz', leader: 'Alex Rivera', bu: 'Salesforce Practice', email: 'm.ratkiewicz@example.com' },
        { handle: 'singha', name: 'A. Singh', leader: 'Alex Rivera', bu: 'Salesforce Practice', email: 'a.singh@example.com' },
        { handle: 'melissashepard', name: 'M. Shepard', leader: null, bu: 'Data & AI', email: null },
      ],
      skipped: 0,
    });
  });

  // Headers match in any case, order and common spelling; values are trimmed
  test('finds the columns in any order, case and common spelling', () => {
    const r = core.peopleFromTable([['E-mail', 'business unit', 'LEADER', 'Profile ID', 'name'], [' x@example.com ', ' Ops ', ' Lee ', ' ada ', ' Ada ']]);
    assert.deepEqual(r.list, [{ handle: 'ada', name: 'Ada', leader: 'Lee', bu: 'Ops', email: 'x@example.com' }]);
  });

  // Only profileId is required; missing optional columns are null
  test('optional columns can be missing', () => {
    assert.deepEqual(core.peopleFromTable([['profileId', 'BU'], ['ada', 'Ops']]).list, [{ handle: 'ada', name: null, leader: null, bu: 'Ops', email: null }]);
  });

  // Same rules as the CSV upload: blank or invalid ids are counted as skipped, repeats keep the first row
  test('skips blank or invalid ids and keeps the first of a repeated id', () => {
    const r = core.peopleFromTable([['Name', 'profileId', 'BU'], ['A', 'ada', 'First'], ['B', '', 'x'], ['C', 'not a handle', 'x'], ['D', 'ADA', 'Second']]);
    assert.deepEqual(r.list.map((p) => [p.handle, p.bu]), [['ada', 'First']]);
    assert.equal(r.skipped, 2);
  });

  // A plain handle list (no header, or a handle header) still works and has no extra fields
  test('a plain list of handles still works', () => {
    assert.deepEqual(core.peopleFromTable([['handle'], ['ada'], ['bob']]).list.map((p) => p.handle), ['ada', 'bob']);
    assert.deepEqual(core.peopleFromTable([['ada'], ['bob']]).list, [
      { handle: 'ada', name: null, leader: null, bu: null, email: null },
      { handle: 'bob', name: null, leader: null, bu: null, email: null },
    ]);
  });
});

describe('list fields', () => {
  // Leader, BU and email are the extra fields an uploaded list can bring
  test('LIST_FIELDS are leader, bu and email', () => {
    assert.deepEqual(core.LIST_FIELDS, ['leader', 'bu', 'email']);
    assert.deepEqual(core.LIST_COLUMNS.map((c) => [c.key, c.label]), [['leader', 'LDR'], ['bu', 'BU'], ['email', 'Email']]);
  });

  // Only fields that at least one row has, in their usual order; nothing for a plain lookup
  test('listFieldsPresent names the fields some row has', () => {
    assert.deepEqual(core.listFieldsPresent([{ handle: 'a', bu: 'Ops' }, { handle: 'b', email: 'b@example.com', leader: null }]), ['bu', 'email']);
    assert.deepEqual(core.listFieldsPresent([{ handle: 'a' }, { handle: 'b', error: 'x' }]), []);
    assert.deepEqual(core.listFieldsPresent([]), []);
  });

  // The saved column choice can include the list columns too
  test('hiddenColumns keeps list columns, in table order', () => {
    assert.deepEqual(core.hiddenColumns('["details","email","leader","role"]'), ['leader', 'email', 'role', 'details']);
  });
});

describe('CSV export with list fields', () => {
  const row = { handle: 'ada', name: 'Ada Lovelace', employer: 'CGI', role: 'Developer', relationship: 'Partner', leader: 'Lee', bu: 'Data & AI', email: 'ada@example.com', certs: [] };

  // When the list brought Leader, BU or email, they go right after Name
  test('Leader, BU and Email columns follow Name', () => {
    const [head, line] = toCsv([row]).split('\r\n');
    assert.equal(head, 'Handle,Name,LDR,BU,Email,Employer,Role,RelationshipToSalesforce,TotalCerts,ActiveCerts,AgentblazerStatus,Certs,Error');
    assert.equal(line, 'ada,Ada Lovelace,Lee,Data & AI,ada@example.com,CGI,Developer,Partner,0,0,,,');
  });

  // A row whose lookup failed keeps its list fields and uses the file's Name, so you know who it was
  test('a failed lookup uses the Name from the file', () => {
    const csv = toCsv([row, { handle: 'gone', fileName: 'Pat Example', leader: 'Lee', bu: null, email: 'pat@example.com', error: 'No profile with this handle' }]);
    assert.equal(csv.split('\r\n')[2], 'gone,Pat Example,Lee,,pat@example.com,,,,,,,,No profile with this handle');
  });

  // The Trailhead name always wins over the file's Name
  test('the Trailhead name wins over the file Name', () => {
    assert.equal(toCsv([{ ...row, fileName: 'From file' }]).split('\r\n')[1].split(',')[1], 'Ada Lovelace');
  });
});

describe('recent certs', () => {
  const cert = (title, dateCompleted, extra = {}) => ({ title, status: 'Active', expired: false, dateCompleted, maintenanceDueDate: null, ...extra });
  const ADA = { handle: 'ada', name: 'Ada', leader: 'Lee', bu: 'Ops', certs: [cert('Admin', '2026-10-20'), cert('Dev', '2025-3-4'), cert('Undated', null)] };
  const BOB = { handle: 'bob', name: 'Bob', certs: [cert('Architect', '2026-10-20'), cert('Old', '2019-1-2', { status: 'Expired', expired: true })] };
  const GONE = { handle: 'gone', fileName: 'Pat', error: 'No profile with this handle' };
  const WAIT = { handle: 'wait', pending: true };
  const NONAME = { handle: 'zed', name: null, fileName: 'Zed From File', certs: [cert('AI', '2026-9-1')] };

  // One entry per certification earned, newest first; same day goes by name, then title
  test('lists every dated certification, newest first', () => {
    assert.deepEqual(core.recentCerts([BOB, ADA, NONAME]).map((e) => [e.name, e.title, e.dateCompleted]), [
      ['Ada', 'Admin', '2026-10-20'],
      ['Bob', 'Architect', '2026-10-20'],
      ['Zed From File', 'AI', '2026-9-1'],
      ['Ada', 'Dev', '2025-3-4'],
      ['Bob', 'Old', '2019-1-2'],
    ]);
  });

  // Each entry keeps who it is (handle, LDR, BU) and the cert's status; expired certs still count as earned
  test('entries carry the handle, LDR, BU and status', () => {
    const [first] = core.recentCerts([ADA]);
    assert.deepEqual(first, { handle: 'ada', name: 'Ada', leader: 'Lee', bu: 'Ops', title: 'Admin', dateCompleted: '2026-10-20', status: 'Active' });
    assert.equal(core.recentCerts([BOB]).find((e) => e.title === 'Old').status, 'Expired');
  });

  // Rows still loading, failed lookups and certs without a real date are left out
  test('skips pending and error rows and undated certs', () => {
    const titles = core.recentCerts([ADA, GONE, WAIT, { handle: 'x', name: 'X', certs: [cert('Bad', '2026-2-30'), cert('Blank', '')] }]).map((e) => e.title);
    assert.deepEqual(titles, ['Admin', 'Dev']);
    assert.deepEqual(core.recentCerts([]), []);
  });

  // Ten to a page; the page number is kept in range and the counts say which entries are shown
  test('pageOf splits into pages of ten', () => {
    const list = Array.from({ length: 23 }, (_, i) => i);
    assert.equal(core.RECENT_PAGE_SIZE, 10);
    assert.deepEqual(core.pageOf(list, 1), { items: list.slice(0, 10), page: 1, pages: 3, from: 1, to: 10, total: 23 });
    assert.deepEqual(core.pageOf(list, 3), { items: list.slice(20), page: 3, pages: 3, from: 21, to: 23, total: 23 });
    assert.equal(core.pageOf(list, 9).page, 3);
    assert.equal(core.pageOf(list, 0).page, 1);
    assert.deepEqual(core.pageOf([], 1), { items: [], page: 1, pages: 1, from: 0, to: 0, total: 0 });
  });

  // The date earned, with how long ago (today, yesterday, n days ago)
  test('earnedText says when, and how long ago', () => {
    const today = new Date(2026, 9, 23);
    assert.equal(core.earnedText('2026-10-23', today), 'Oct 23, 2026 · today');
    assert.equal(core.earnedText('2026-10-22', today), 'Oct 22, 2026 · yesterday');
    assert.equal(core.earnedText('2026-10-20', today), 'Oct 20, 2026 · 3 days ago');
    assert.equal(core.earnedText('2026-11-1', today), 'Nov 1, 2026');
    assert.equal(core.earnedText('not a date', today), '');
  });

  // The export lists every recent cert (not just one page); LDR and BU only when the list has them
  test('recentCsv with and without LDR and BU', () => {
    assert.equal(core.recentCsv(core.recentCerts([BOB])), 'Handle,Name,Certification,DateEarned,Status\r\nbob,Bob,Architect,2026-10-20,Active\r\nbob,Bob,Old,2019-1-2,Expired');
    assert.equal(core.recentCsv(core.recentCerts([ADA])).split('\r\n')[0], 'Handle,Name,LDR,BU,Certification,DateEarned,Status');
    assert.equal(core.recentCsv(core.recentCerts([ADA])).split('\r\n')[1], 'ada,Ada,Lee,Ops,Admin,2026-10-20,Active');
    assert.equal(core.recentCsv([{ handle: 'h', name: 'Smith, "Jr"', title: 'A; B', dateCompleted: '2026-1-1', status: null }]).split('\r\n')[1], 'h,"Smith, ""Jr""","A; B",2026-1-1,');
  });

  // The recent export has no Certs column, so its legend only explains LDR and BU, or is left off entirely
  test('csvLegend without Certs', () => {
    assert.equal(core.csvLegend([ADA], { certs: false }), '\r\n\r\nLegend\r\nLDR,Leader\r\nBU,Business Unit');
    assert.equal(core.csvLegend([BOB], { certs: false }), '');
  });
});

describe('short column names and legend', () => {
  // On screen the Leader column is "LDR" and the Certifications column is "Certs" (the Columns picker uses these labels)
  test('the Columns picker labels are LDR and Certs', () => {
    assert.equal(core.LIST_COLUMNS.find((c) => c.key === 'leader').label, 'LDR');
    assert.equal(core.COLUMNS.find((c) => c.key === 'total').label, 'Certs');
  });

  // A file whose leader column is headed "LDR" is read the same as "Leader"
  test('an LDR column in an uploaded file is the leader', () => {
    assert.equal(core.peopleFromTable([['profileId', 'LDR'], ['ada', 'Lee']]).list[0].leader, 'Lee');
  });

  // The legend explains each short name, one per row, below a blank line under the data
  test('CSV legend for a list with LDR and BU', () => {
    assert.equal(core.csvLegend([{ handle: 'ada', leader: 'Lee', certs: [] }]), '\r\n\r\nLegend\r\nLDR,Leader\r\nBU,Business Unit\r\nCerts,Certifications');
  });

  // Without list data the CSV has no LDR or BU columns, so the legend only explains Certs
  test('CSV legend without list data explains only Certs', () => {
    assert.equal(core.csvLegend([{ handle: 'ada', certs: [] }]), '\r\n\r\nLegend\r\nCerts,Certifications');
    assert.equal(core.csvLegend([]), '\r\n\r\nLegend\r\nCerts,Certifications');
  });

  // Appended to the export, the legend leaves the data rows untouched and parses as its own block
  test('the legend parses as separate rows after the data', () => {
    const rows = [{ handle: 'ada', name: 'Ada', leader: 'Lee', bu: 'Ops', certs: [] }];
    const parsed = core.parseCsv(toCsv(rows) + core.csvLegend(rows));
    assert.deepEqual(parsed.slice(-4), [['Legend'], ['LDR', 'Leader'], ['BU', 'Business Unit'], ['Certs', 'Certifications']]);
    assert.equal(parsed[1][0], 'ada');
  });
});

describe('columns', () => {
  const ALL = ['employer', 'role', 'relationship', 'total', 'active', 'agentblazer', 'details'];

  // Every column but Trailblazer can be hidden; keys follow the table's left-to-right order
  test('COLUMNS lists the hideable columns in table order, without Trailblazer', () => {
    assert.deepEqual(core.COLUMNS.map((c) => c.key), ALL);
    assert.ok(core.COLUMNS.every((c) => typeof c.label === 'string' && c.label));
  });

  // The choice is saved under this key; the inline script in index.html's <head> reads the same key
  test('the saved choice lives under the "hiddenColumns" key', () => {
    assert.equal(core.COLUMNS_KEY, 'hiddenColumns');
  });

  // A saved list comes back as known keys only, without repeats, in table order
  test('reads a saved list, keeping known keys in table order without repeats', () => {
    assert.deepEqual(core.hiddenColumns('["role","employer"]'), ['employer', 'role']);
    assert.deepEqual(core.hiddenColumns('["details","nope","details","name",5,null,"active"]'), ['active', 'details']);
    assert.deepEqual(core.hiddenColumns(JSON.stringify(ALL)), ALL);
  });

  // Nothing saved, or anything unreadable, means every column shows; it never throws
  for (const saved of [null, undefined, '', 'employer', '{"employer":true}', '"employer"', '[', '42']) {
    test(`a saved value of ${JSON.stringify(saved)} hides nothing`, () => {
      assert.deepEqual(core.hiddenColumns(saved), []);
    });
  }
});

describe('theme', () => {
  // The choice is saved under this key; the inline script in index.html's <head> reads the same key
  test('the saved choice lives under the "theme" key', () => {
    assert.equal(THEME_KEY, 'theme');
  });

  // A first visit, with nothing saved, follows the device's light or dark setting
  test('with nothing saved, follows the device setting', () => {
    assert.equal(currentTheme(null, false), 'light');
    assert.equal(currentTheme(null, true), 'dark');
  });

  // Once someone has picked a theme, that choice wins over the device setting
  test('a saved choice wins over the device setting', () => {
    assert.equal(currentTheme('light', true), 'light');
    assert.equal(currentTheme('dark', false), 'dark');
  });

  // Anything other than exactly "light" or "dark" in storage is ignored, so a bad value can't break the page
  for (const saved of ['blue', '', 'Dark', undefined]) {
    test(`ignores a saved value of ${JSON.stringify(saved)}`, () => {
      assert.equal(currentTheme(saved, false), 'light');
      assert.equal(currentTheme(saved, true), 'dark');
    });
  }

  // The toggle button flips to the opposite theme, both ways
  test('otherTheme flips light and dark', () => {
    assert.equal(otherTheme('light'), 'dark');
    assert.equal(otherTheme('dark'), 'light');
  });
});

// Issue #1: the last uploaded list is remembered in this browser, and can be edited and forgotten.
// The helpers are pure, so the page's localStorage code only has to save and load strings.
describe('saved list', () => {
  const DAY = new Date(2026, 11, 12);  // a fixed "today", so the saved date is predictable
  const TEAM = [
    { handle: 'ada', name: 'Ada Lovelace', leader: 'Lee', bu: 'Data & AI', email: 'ada@example.com' },
    { handle: 'grace', name: null, leader: 'Kim', bu: 'Cloud', email: null },
  ];
  const saved = (people = TEAM) => core.savedListRecord(people, 'team.csv', DAY);

  // U1. The page and these tests agree on where the list is kept
  test('the list is saved under the "savedList" key', () => {
    assert.equal(core.SAVED_LIST_KEY, 'savedList');
  });

  // U2. Everything needed to show the list and look it up again later
  test('a saved record keeps each person\'s handle, name, LDR, BU and email, the file name and the date', () => {
    assert.deepEqual(saved(), {
      v: 1, fileName: 'team.csv', savedOn: '2026-12-12',
      people: [
        { handle: 'ada', name: 'Ada Lovelace', leader: 'Lee', bu: 'Data & AI', email: 'ada@example.com' },
        { handle: 'grace', leader: 'Kim', bu: 'Cloud' },
      ],
    });
  });

  // U3. Empty fields are left out to save space, and nothing but the five list fields is kept
  test('a saved record leaves out empty fields and anything that isn\'t a list field', () => {
    const rec = saved([{ handle: 'ada', name: '', leader: null, bu: 'Data', email: undefined, certs: [1], secret: 'x' }]);
    assert.deepEqual(rec.people, [{ handle: 'ada', bu: 'Data' }]);
  });

  // U4. What goes into storage comes back out the same
  test('a saved record read back from storage is unchanged', () => {
    assert.deepEqual(core.readSavedList(JSON.stringify(saved())), saved());
  });

  // U5. Storage can hold anything (an older version, a hand edit, another app's data): none of it may break the page
  const ok = { v: 1, fileName: 'team.csv', savedOn: '2026-12-12' };
  for (const bad of [
    null, undefined, '', '[', '42', '"team"', '[]', '{}',
    JSON.stringify({ ...ok, v: 2, people: [{ handle: 'ada' }] }),
    JSON.stringify({ ...ok }),
    JSON.stringify({ ...ok, people: 'ada' }),
    JSON.stringify({ ...ok, people: [] }),
    JSON.stringify({ ...ok, people: [{ handle: 'not valid!' }, { name: 'No Handle' }, null, 'ada'] }),
  ]) {
    test(`a stored value of ${JSON.stringify(bad)} means no saved list`, () => {
      assert.equal(core.readSavedList(bad), null);
    });
  }

  // U6. Bad entries are dropped one by one, so one broken row doesn't lose the whole list
  test('reading drops invalid and repeated handles and keeps the rest in order', () => {
    const stored = JSON.stringify({ ...ok, people: [
      { handle: 'ada' }, { handle: 'not valid!' }, { handle: 'ADA' }, null, { name: 'No Handle' }, { handle: 'grace' },
    ] });
    assert.deepEqual(core.readSavedList(stored).people, [{ handle: 'ada' }, { handle: 'grace' }]);
  });

  // U7. Only text is trusted as a field value
  test('reading ignores field values that aren\'t text', () => {
    const stored = JSON.stringify({ ...ok, people: [{ handle: 'ada', name: 7, leader: 5, bu: 'Data', email: { a: 1 } }] });
    assert.deepEqual(core.readSavedList(stored).people, [{ handle: 'ada', bu: 'Data' }]);
  });

  // U8. The summary line in the saved-list panel
  test('the summary names the file, counts the people and gives the date saved', () => {
    assert.equal(core.savedListText(saved()), 'team.csv · 2 people · saved Dec 12, 2026');
    assert.equal(core.savedListText(saved(TEAM.slice(0, 1))), 'team.csv · 1 person · saved Dec 12, 2026');
  });

  // U9. Browsers allow about 5 MB per site; the biggest list an upload can make stays far below that
  test('a full 500-person list with every field filled is small enough to save', () => {
    const many = Array.from({ length: core.MAX_HANDLES }, (_, i) => ({
      handle: 'trailblazer-handle-' + i, name: 'Firstname Lastname ' + i, leader: 'Leader Name', bu: 'Business Unit Name', email: `person.${i}@example.com`,
    }));
    const text = JSON.stringify(saved(many));
    assert.ok(text.length < 200_000, `${text.length} characters`);
    assert.equal(core.readSavedList(text).people.length, 500);
  });

  // U10. Adding someone puts them at the end, with their list fields
  test('adding a person appends them with their LDR, BU and email', () => {
    const { record, error } = core.addToSavedList(saved(), { handle: 'linus', leader: 'Lee', bu: 'Ops', email: 'linus@example.com' });
    assert.equal(error, undefined);
    assert.equal(record.fileName, 'team.csv');
    assert.deepEqual(record.people.map((p) => p.handle), ['ada', 'grace', 'linus']);
    assert.deepEqual(record.people[2], { handle: 'linus', leader: 'Lee', bu: 'Ops', email: 'linus@example.com' });
  });

  // U11. The add box accepts the same things the search box does, like a pasted profile link
  test('adding cleans the handle the same way uploads do', () => {
    const { record } = core.addToSavedList(saved(), { handle: ' https://www.salesforce.com/trailblazer/linus ', bu: '' });
    assert.deepEqual(record.people[2], { handle: 'linus' });
  });

  // U12. A bad or repeated handle is refused, with a reason the page can show
  for (const handle of ['', '   ', 'not valid!', undefined]) {
    test(`adding the handle ${JSON.stringify(handle)} is refused as invalid`, () => {
      assert.deepEqual(core.addToSavedList(saved(), { handle }), { error: 'invalid' });
    });
  }
  test('adding a handle already on the list, in any case, is refused as a duplicate', () => {
    assert.deepEqual(core.addToSavedList(saved(), { handle: 'ADA' }), { error: 'duplicate' });
    assert.deepEqual(core.addToSavedList(saved(), { handle: 'https://www.salesforce.com/trailblazer/grace' }), { error: 'duplicate' });
  });

  // U13. The list can't grow past what one upload may check
  test('adding to a full list is refused', () => {
    assert.equal(core.MAX_HANDLES, 500);
    const full = saved(Array.from({ length: 500 }, (_, i) => ({ handle: 'p' + i })));
    assert.deepEqual(core.addToSavedList(full, { handle: 'linus' }), { error: 'full' });
    assert.deepEqual(core.addToSavedList(saved(), { handle: 'linus' }, 2), { error: 'full' });
  });

  // U14. Removing matches the handle however it's capitalised, and leaves everyone else in order
  test('removing a person takes out only that handle', () => {
    const three = core.addToSavedList(saved(), { handle: 'linus' }).record;
    const rec = core.removeFromSavedList(three, 'GRACE');
    assert.deepEqual(rec.people.map((p) => p.handle), ['ada', 'linus']);
    assert.equal(rec.fileName, 'team.csv');
  });

  // U15. Removing the last person means there's no list left; removing a stranger changes nothing
  test('removing the last person leaves no list', () => {
    assert.equal(core.removeFromSavedList(saved(TEAM.slice(0, 1)), 'ada'), null);
  });
  test('removing a handle that isn\'t on the list keeps everyone', () => {
    assert.deepEqual(core.removeFromSavedList(saved(), 'nobody'), saved());
  });

  // U16. Both helpers hand back a new record and never change the one they were given
  test('adding and removing don\'t change the record passed in', () => {
    const original = saved();
    const before = structuredClone(original);
    const added = core.addToSavedList(original, { handle: 'linus' }).record;
    const removed = core.removeFromSavedList(original, 'ada');
    assert.deepEqual(original, before);
    assert.notEqual(added, original);
    assert.notEqual(removed, original);
    assert.notEqual(added.people, original.people);
  });
});
