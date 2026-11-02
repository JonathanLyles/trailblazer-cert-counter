// Worker tests. Every outgoing request is answered by a stub, so these run offline,
// and timeouts are checked on a fake clock.
import { describe, test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import worker, { lookup, latestAgentblazer } from '../src/index.js';

const API_HOST = 'profile.api.trailhead.com';
const PAGE_PREFIX = 'https://www.salesforce.com/trailblazer/';
const NO_RESPONSE = { handle: 'ada', error: 'Trailhead did not respond. Try again in a moment.' };

const jsonReply = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const htmlReply = (body, status = 200) =>
  new Response(body, { status, headers: { 'Content-Type': 'text/html' } });

// The profile page embeds its data the same way the real page does
const profilePage = (profile) =>
  htmlReply(`<!doctype html><html><body>
  <script type="module">
    import {profilePage} from "https://example.invalid/tbme-profile.js";
    var profile =
      ${JSON.stringify(profile)};
    profilePage(profile);
  </script></body></html>`);

const pageFields = { role: 'Developer', relationshipToSalesforce: 'Partner', company: { name: 'CGI' } };

const publicProfile = (fields = {}) => ({
  data: {
    profile: {
      __typename: 'PublicProfile',
      name: 'Ada Lovelace',
      companyName: 'CGI Inc.',
      credential: { certifications: [] },
      ...fields,
    },
  },
});

const cert = (title, statusTitle = 'Active', expired = false) => ({
  title,
  dateCompleted: '2024-1-2',
  maintenanceDueDate: '2027-3-4',
  status: { title: statusTitle, expired },
});

// A server that never answers: settles only when the caller aborts
function hang(url, init = {}) {
  return new Promise((_, reject) => {
    const signal = init.signal;
    if (!signal) return;
    const fail = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail);
  });
}

let calls = [];
function stubFetch({ api, page }) {
  calls = [];
  mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, init });
    if (url.includes(API_HOST)) return api(url, init);
    if (url.startsWith(PAGE_PREFIX)) return page(url, init);
    throw new Error('Unexpected request to ' + url);
  });
}

// True if the promise has settled once all pending callbacks have run
async function hasSettled(promise) {
  let settled = false;
  promise.then(() => (settled = true), () => (settled = true));
  await new Promise((resolve) => setImmediate(resolve));
  return settled;
}

afterEach(() => mock.restoreAll());

describe('certifications lookup', () => {
  test('returns the profile with its certifications and page fields', async () => {
    stubFetch({
      api: () => jsonReply(publicProfile({ credential: { certifications: [cert('Admin'), cert('Dev', 'Maintenance Due')] } })),
      page: () => profilePage(pageFields),
    });
    assert.deepEqual(await lookup('ada'), {
      handle: 'ada',
      name: 'Ada Lovelace',
      employer: 'CGI',
      role: 'Developer',
      relationship: 'Partner',
      certs: [
        { title: 'Admin', status: 'Active', expired: false, dateCompleted: '2024-1-2', maintenanceDueDate: '2027-3-4' },
        { title: 'Dev', status: 'Maintenance Due', expired: false, dateCompleted: '2024-1-2', maintenanceDueDate: '2027-3-4' },
      ],
    });
  });

  test('sends the handle to the API and requests that handle\'s profile page', async () => {
    stubFetch({ api: () => jsonReply(publicProfile()), page: () => profilePage(pageFields) });
    await lookup('a.b-c_d');
    const apiCall = calls.find((c) => c.url.includes(API_HOST));
    assert.equal(apiCall.init.method, 'POST');
    assert.equal(JSON.parse(apiCall.init.body).variables.slug, 'a.b-c_d');
    assert.ok(calls.some((c) => c.url === PAGE_PREFIX + 'a.b-c_d'));
  });

  test('network failure', async () => {
    stubFetch({ api: () => { throw new TypeError('fetch failed'); }, page: () => profilePage(pageFields) });
    assert.deepEqual(await lookup('ada'), NO_RESPONSE);
  });

  // The time limit makes the test fail if the code waits on the real clock instead of the fake one
  test('gives up after exactly 15 seconds when Trailhead never answers', { timeout: 2000 }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    stubFetch({ api: hang, page: () => profilePage(pageFields) });
    const result = lookup('ada');
    t.mock.timers.tick(14999);
    assert.equal(await hasSettled(result), false, 'should still be waiting at 14.999s');
    t.mock.timers.tick(1);
    assert.deepEqual(await result, NO_RESPONSE);
  });

  for (const status of [400, 429, 500, 503]) {
    test(`HTTP ${status}`, async () => {
      stubFetch({ api: () => htmlReply('error', status), page: () => profilePage(pageFields) });
      assert.deepEqual(await lookup('ada'), { handle: 'ada', error: `Trailhead returned HTTP ${status}` });
    });
  }

  test('reply that is not JSON', async () => {
    stubFetch({ api: () => htmlReply('<html>maintenance</html>'), page: () => profilePage(pageFields) });
    assert.deepEqual(await lookup('ada'), { handle: 'ada', error: 'Trailhead sent a response that could not be read' });
  });

  test('handle not found', async () => {
    stubFetch({
      api: () => jsonReply({ errors: [{ message: 'Not found', extensions: { code: 'NOT_FOUND' } }] }),
      page: () => htmlReply('not found', 404),
    });
    assert.deepEqual(await lookup('ada'), { handle: 'ada', error: 'No profile with this handle' });
  });

  for (const [label, errors] of [['null error entry', [null]], ['error with no message', [{}]], ['message that is not text', [{ message: { a: 1 } }]]]) {
    test(label, async () => {
      stubFetch({ api: () => jsonReply({ errors }), page: () => profilePage(pageFields) });
      assert.deepEqual(await lookup('ada'), { handle: 'ada', error: 'Trailhead could not look up this profile' });
    });
  }

  test('error message from Trailhead is passed on', async () => {
    stubFetch({ api: () => jsonReply({ errors: [{ message: 'Rate limit exceeded' }] }), page: () => profilePage(pageFields) });
    assert.deepEqual(await lookup('ada'), { handle: 'ada', error: 'Rate limit exceeded' });
  });

  for (const [label, body] of [
    ['null profile', { data: { profile: null } }],
    ['private profile', { data: { profile: { __typename: 'PrivateProfile' } } }],
  ]) {
    test(label, async () => {
      stubFetch({ api: () => jsonReply(body), page: () => profilePage(pageFields) });
      assert.deepEqual(await lookup('ada'), { handle: 'ada', error: 'Profile is not public' });
    });
  }

  for (const [label, credential] of [['no credential', null], ['null certifications', { certifications: null }], ['certifications not a list', { certifications: 'x' }]]) {
    test(`${label} means zero certifications`, async () => {
      stubFetch({ api: () => jsonReply(publicProfile({ credential })), page: () => profilePage(pageFields) });
      const r = await lookup('ada');
      assert.equal(r.error, undefined);
      assert.deepEqual(r.certs, []);
    });
  }

  test('skips null entries and names untitled certifications', async () => {
    stubFetch({
      api: () => jsonReply(publicProfile({ credential: { certifications: [null, 7, cert('Admin'), { title: null, status: null }] } })),
      page: () => profilePage(pageFields),
    });
    const r = await lookup('ada');
    assert.deepEqual(r.certs, [
      { title: 'Admin', status: 'Active', expired: false, dateCompleted: '2024-1-2', maintenanceDueDate: '2027-3-4' },
      { title: 'Unnamed certification', status: null, expired: false, dateCompleted: null, maintenanceDueDate: null },
    ]);
  });

  test('only status.expired === true marks a certification expired', async () => {
    stubFetch({
      api: () => jsonReply(publicProfile({
        credential: {
          certifications: [
            cert('A', 'Active', false),
            cert('B', 'Expired', true),
            { title: 'C', status: { title: 'Maintenance Due' } },
            { title: 'D' },
            { title: 'E', status: { title: 'Odd', expired: 'yes' } },
          ],
        },
      })),
      page: () => profilePage(pageFields),
    });
    const r = await lookup('ada');
    assert.deepEqual(r.certs.map((c) => [c.title, c.expired]), [['A', false], ['B', true], ['C', false], ['D', false], ['E', false]]);
  });
});

describe('profile page lookup', () => {
  const certsOnly = () => jsonReply(publicProfile({ credential: { certifications: [cert('Admin')] } }));
  const assertFallback = (r) => {
    assert.equal(r.error, undefined);
    assert.equal(r.certs.length, 1);
    assert.equal(r.employer, 'CGI Inc.', 'employer falls back to the API value');
    assert.equal(r.role, null);
    assert.equal(r.relationship, null);
  };

  for (const [label, page] of [
    ['network failure', () => { throw new TypeError('fetch failed'); }],
    ['HTTP 403', () => htmlReply('blocked', 403)],
    ['HTTP 500', () => htmlReply('error', 500)],
    ['page without embedded profile', () => htmlReply('<html><body>Hello</body></html>')],
    ['cut-off profile object', () => htmlReply('<script>var profile = {"role": "Developer", "company": {"name"')],
    ['profile object that is not valid JSON', () => htmlReply('<script>var profile = {role: Developer};</script>')],
    ['profile that is not an object', () => htmlReply('<script>var profile = null; var x = {"role": "Developer"};</script>')],
  ]) {
    test(`${label}: certifications still returned, page fields blank`, async () => {
      stubFetch({ api: certsOnly, page });
      assertFallback(await lookup('ada'));
    });
  }

  test('gives up on the page after exactly 15 seconds, keeping the certifications', { timeout: 2000 }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    stubFetch({ api: certsOnly, page: hang });
    const result = lookup('ada');
    t.mock.timers.tick(14999);
    assert.equal(await hasSettled(result), false, 'should still be waiting at 14.999s');
    t.mock.timers.tick(1);
    assertFallback(await result);
  });

  test('reads values containing braces and escaped quotes', async () => {
    stubFetch({
      api: certsOnly,
      page: () => profilePage({ role: 'Lead {dev}', relationshipToSalesforce: 'Partner "gold" }', company: { name: 'A}B{' } }),
    });
    const r = await lookup('ada');
    assert.equal(r.role, 'Lead {dev}');
    assert.equal(r.relationship, 'Partner "gold" }');
    assert.equal(r.employer, 'A}B{');
  });

  test('values that are not text are treated as blank', async () => {
    stubFetch({
      api: certsOnly,
      page: () => profilePage({ role: { x: 1 }, relationshipToSalesforce: 42, company: { name: ['CGI'] } }),
    });
    assertFallback(await lookup('ada'));
  });

  test('blank and padded values are trimmed', async () => {
    stubFetch({ api: certsOnly, page: () => profilePage({ role: '  Developer ', relationshipToSalesforce: '   ', company: null }) });
    const r = await lookup('ada');
    assert.equal(r.role, 'Developer');
    assert.equal(r.relationship, null);
    assert.equal(r.employer, 'CGI Inc.');
  });

  test('employer from the profile page wins over the API value', async () => {
    stubFetch({ api: certsOnly, page: () => profilePage(pageFields) });
    assert.equal((await lookup('ada')).employer, 'CGI');
  });

  test('no employer anywhere is null', async () => {
    stubFetch({ api: () => jsonReply(publicProfile({ companyName: null })), page: () => profilePage({ role: 'Dev' }) });
    assert.equal((await lookup('ada')).employer, null);
  });
});

describe('request handler', () => {
  const call = (path, init) => worker.fetch(new Request('https://example.test' + path, init));
  const assertJsonError = async (res, status) => {
    assert.equal(res.status, status);
    assert.match(res.headers.get('Content-Type'), /application\/json/);
    const body = await res.json();
    assert.equal(typeof body.error, 'string');
    assert.ok(body.error.length > 0);
    return body;
  };

  test('valid handle returns 200 JSON', async () => {
    stubFetch({ api: () => jsonReply(publicProfile()), page: () => profilePage(pageFields) });
    const res = await call('/api/profile?handle=ada');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('Content-Type'), /application\/json/);
    assert.equal((await res.json()).name, 'Ada Lovelace');
  });

  for (const [label, query] of [
    ['missing handle', ''],
    ['empty handle', '?handle='],
    ['handle with a space', '?handle=a%20b'],
    ['handle with a slash', '?handle=a%2Fb'],
    ['handle over 80 characters', '?handle=' + 'a'.repeat(81)],
    ['dots-only handle', '?handle=..'],
    ['handle ending in a dot', '?handle=ada.'],
  ]) {
    test(`${label} is rejected with 400`, async () => {
      stubFetch({ api: () => { throw new Error('should not be called'); }, page: () => { throw new Error('should not be called'); } });
      await assertJsonError(await call('/api/profile' + query), 400);
      assert.equal(calls.length, 0);
    });
  }

  test('80-character handle is accepted', async () => {
    stubFetch({ api: () => jsonReply(publicProfile()), page: () => profilePage(pageFields) });
    assert.equal((await call('/api/profile?handle=' + 'a'.repeat(80))).status, 200);
  });

  test('POST is rejected with 405', async () => {
    await assertJsonError(await call('/api/profile?handle=ada', { method: 'POST' }), 405);
  });

  test('unexpected failure inside the lookup returns 500 JSON, not an error page', async () => {
    stubFetch({
      api: () => ({ ok: true, status: 200, json() { throw new Error('boom'); } }),
      page: () => profilePage(pageFields),
    });
    const body = await assertJsonError(await call('/api/profile?handle=ada'), 500);
    assert.deepEqual(body, { handle: 'ada', error: 'The lookup failed unexpectedly. Try again in a moment.' });
  });

  test('unknown path returns 404', async () => {
    assert.equal((await call('/nope')).status, 404);
  });
});

// Agentblazer levels in the shape Trailhead sends them (Oct 2026).
// An earned level has a completedAt date; one still in progress has completedAt null.
const level = (title, lvl, edition, completedAt) => ({ statusName: 'Agentblazer', title, level: lvl, edition, completedAt, active: edition === '2026' });
const INNOVATOR_EARNED = [
  level('Legend', 3, '2026', null),
  level('Innovator', 2, '2026', '2026-06-09T23:03:33+00:00'),
  level('Champion', 1, '2026', '2026-03-11T05:19:19+00:00'),
];
const OLD_CHAMPION_EARNED = [
  level('Innovator', 2, '2025', null),
  level('Champion', 1, '2025', '2025-09-23T11:34:26+00:00'),
  level('Champion', 1, '2026', null),
];
const INNOVATOR_2026 = { title: 'Innovator', level: 2, edition: '2026', completedAt: '2026-06-09T23:03:33+00:00' };

describe('latestAgentblazer', () => {
  // The most recently earned level wins; a higher level still in progress is ignored
  test('picks the most recently earned level, ignoring one in progress', () => {
    assert.deepEqual(latestAgentblazer(INNOVATOR_EARNED), INNOVATOR_2026);
  });

  // Progress on this year's edition doesn't replace a level actually earned last year
  test('an earned level from an older edition beats newer levels still in progress', () => {
    assert.deepEqual(latestAgentblazer(OLD_CHAMPION_EARNED), { title: 'Champion', level: 1, edition: '2025', completedAt: '2025-09-23T11:34:26+00:00' });
  });

  // Nobody earned anything: no status, rather than an in-progress one
  test('no earned level gives null', () => {
    assert.equal(latestAgentblazer([]), null);
    assert.equal(latestAgentblazer([level('Champion', 1, '2025', null)]), null);
  });

  // Two levels finished at the same moment: the higher one is the status
  test('a tie on the earned date goes to the higher level', () => {
    const at = '2026-01-01T00:00:00+00:00';
    assert.equal(latestAgentblazer([level('Champion', 1, '2026', at), level('Innovator', 2, '2026', at)]).title, 'Innovator');
  });

  // Entries that aren't usable (not objects, no title, no real date) are skipped, not fatal
  test('skips entries without a title or a real earned date', () => {
    const junk = [null, 7, 'x', { title: '', completedAt: '2026-05-01T00:00:00Z' }, { title: 'Legend', level: 3, completedAt: 'not a date' }, { level: 3, completedAt: '2026-09-01T00:00:00Z' }];
    assert.deepEqual(latestAgentblazer([...junk, ...INNOVATOR_EARNED]), INNOVATOR_2026);
    assert.equal(latestAgentblazer(junk), null);
  });

  // Anything that isn't a list means no usable data
  test('a value that is not a list gives null', () => {
    for (const v of [null, undefined, {}, 'Champion']) assert.equal(latestAgentblazer(v), null);
  });
});

describe('Agentblazer status in the lookup', () => {
  // The certifications query and the Agentblazer query go to the same API; tell them apart by the query text
  const isAgentblazerQuery = (init) => JSON.parse(init.body).query.includes('learnerStatusLevels');
  const withLevels = (levels) => jsonReply({ data: { profile: { __typename: 'PublicProfile', trailheadStats: { learnerStatusLevels: levels } } } });
  const stub = (agentblazer) => stubFetch({
    api: (url, init) => (isAgentblazerQuery(init) ? agentblazer(url, init) : jsonReply(publicProfile({ credential: { certifications: [cert('Admin')] } }))),
    page: () => profilePage(pageFields),
  });

  // The latest earned level comes back on the result, alongside the certifications
  test('adds the latest earned level to the result', async () => {
    stub(() => withLevels(INNOVATOR_EARNED));
    const r = await lookup('ada');
    assert.deepEqual(r.agentblazer, INNOVATOR_2026);
    assert.equal(r.certs.length, 1);
    const q = calls.filter((c) => c.url.includes(API_HOST) && isAgentblazerQuery(c.init));
    assert.equal(q.length, 1);
    assert.equal(JSON.parse(q[0].init.body).variables.slug, 'ada');
  });

  // A profile with no earned level says so with null, which the page shows as blank
  test('no earned level comes back as null', async () => {
    stub(() => withLevels([level('Champion', 1, '2025', null)]));
    assert.equal((await lookup('ada')).agentblazer, null);
  });

  // If the Agentblazer answer can't be used, the certifications still come back and the field is left out
  for (const [label, reply] of [
    ['network failure', () => { throw new TypeError('fetch failed'); }],
    ['HTTP 500', () => htmlReply('error', 500)],
    ['not JSON', () => htmlReply('<html>maintenance</html>')],
    ['GraphQL errors', () => jsonReply({ errors: [{ message: "Field 'trailheadStats' doesn't exist" }] })],
    ['private profile', () => jsonReply({ data: { profile: { __typename: 'PrivateProfile' } } })],
    ['no trailheadStats', () => jsonReply(publicProfile())],
  ]) {
    test(`${label} leaves the certifications intact and the status out`, async () => {
      stub(reply);
      const r = await lookup('ada');
      assert.equal(r.error, undefined);
      assert.equal(r.certs.length, 1);
      assert.ok(!('agentblazer' in r), 'agentblazer should be left out');
    });
  }

  // A slow Agentblazer answer is abandoned at the same 15 seconds, without holding back the certifications' error-free result
  test('gives up on the Agentblazer status after 15 seconds and still returns the certifications', { timeout: 2000 }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    stub(hang);
    const result = lookup('ada');
    t.mock.timers.tick(15000);
    const r = await result;
    assert.equal(r.certs.length, 1);
    assert.ok(!('agentblazer' in r));
  });
});
