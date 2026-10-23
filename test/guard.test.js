// Tests for the test guard (scripts/test-guard.mjs), written before the guard exists.
// The guard checks that `npm test` passes and that no existing test was weakened, and it
// backs the project hooks in .claude/settings.json. Sample hook events are in fixtures/guard.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parseTestFile, matchRuntimeNames, buildSnapshot, compareSnapshots, runFindings,
  testFilesFromScript, handleHook, snapshotGate,
} from '../scripts/test-guard.mjs';

const EVENTS = JSON.parse(readFileSync(new URL('./fixtures/guard/events.json', import.meta.url), 'utf8'));
const lines = (...l) => l.join('\n');
const types = (findings) => findings.map((f) => f.type).sort();

// A small test file used as the "before" state in the comparison tests
const BASE = lines(
  "import { describe, test } from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { add, sub } from '../src/math.js';",
  '',
  'const N = 2;',
  '',
  "describe('math', () => {",
  "  test('adds', () => {",
  '    assert.equal(add(1, N), 3);',
  '    assert.equal(add(0, 0), 0);',
  '  });',
  "  test('subtracts', () => {",
  '    assert.equal(sub(3, 1), 2);',
  '  });',
  '});',
  '',
);
const BASE_RUNTIME = ['math > adds', 'math > subtracts'];
const FILE = 'test/math.test.js';

// Builds a saved snapshot of one test file, the way `npm run test:baseline` would
const snap = (source, runtimeNames = BASE_RUNTIME, extra = {}) => buildSnapshot({
  testFiles: extra.testFiles ?? [FILE],
  sources: { [FILE]: source, ...(extra.sources ?? {}) },
  runtimeNames: { [FILE]: runtimeNames, ...(extra.runtimeNames ?? {}) },
  fixtures: extra.fixtures ?? {},
});
const diff = (before, after) => compareSnapshots(before, after);

describe('reading test files', () => {
  // Strings, template literals, regex literals and comments that contain brackets or the word
  // "test(" must not confuse the parser: only the two real tests are found, with their assertions
  test('finds real tests around regexes, templates and comments', () => {
    const src = lines(
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "// test('commented out', () => {})",
      "test('regex with braces', () => {",
      "  assert.ok(/[{}()]+/.test('{')); // a ) in a comment",
      '  const s = `template ${"}"} with ( brace`;',
      '  assert.equal(typeof s, "string");',
      '});',
      "/* test('block comment', () => {}) */",
      'test("second", () => { assert.ok(true); });',
    );
    const parsed = parseTestFile(src);
    assert.deepEqual(parsed.tests.map((t) => t.name), ['regex with braces', 'second']);
    assert.deepEqual(parsed.tests.map((t) => t.asserts), [2, 1]);
  });

  // A test created inside a loop is one place in the source but several tests at run time;
  // all the runtime names map back to that one place and nothing is left unmatched
  test('a loop-generated test matches all of its runtime names', () => {
    const src = lines(
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      'for (const n of [1, 2, 3]) {',
      '  test(`doubles ${n}`, () => { assert.equal(n * 2, n + n); });',
      '}',
    );
    const parsed = parseTestFile(src);
    assert.equal(parsed.tests.length, 1);
    assert.equal(parsed.tests[0].dynamic, true);
    const { matched, unmatched } = matchRuntimeNames(parsed.tests, ['doubles 1', 'doubles 2', 'doubles 3']);
    assert.deepEqual(matched[parsed.tests[0].name], ['doubles 1', 'doubles 2', 'doubles 3']);
    assert.deepEqual(unmatched, []);
  });

  // A loop test named by a variable or an expression, not a template, still maps back to its place,
  // including a second loop that reuses the same variable; names from another describe block do not match
  test('a loop test named by a variable matches its runtime names only within its describe block', () => {
    const src = lines(
      "import { describe, test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "describe('lookup', () => {",
      "  for (const label of ['a', 'b']) {",
      '    test(label, () => { assert.ok(label); });',
      '  }',
      "  for (const label of ['c']) {",
      '    test(label, () => { assert.ok(label); });',
      '  }',
      '  for (const n of [1, 2]) {',
      "    test(JSON.stringify(n) + ' ok', () => { assert.ok(n); });",
      '  }',
      '});',
    );
    const parsed = parseTestFile(src);
    assert.equal(parsed.tests.length, 3);
    assert.ok(parsed.tests.every((t) => t.dynamic));
    const { matched, unmatched } = matchRuntimeNames(parsed.tests, ['lookup > a', 'lookup > b', 'lookup > c', 'lookup > 1 ok', 'lookup > 2 ok', 'other > a']);
    assert.deepEqual(Object.values(matched).flat().sort(), ['lookup > 1 ok', 'lookup > 2 ok', 'lookup > a', 'lookup > b', 'lookup > c']);
    assert.deepEqual(unmatched, ['other > a']);
  });

  // Tests inside describe blocks get their full name, matching what the runner reports
  test('nested describe blocks give full names', () => {
    const src = lines(
      "import { describe, test } from 'node:test';",
      "describe('outer', () => {",
      "  describe('inner', () => {",
      "    test('case', () => {});",
      '  });',
      '});',
    );
    assert.deepEqual(parseTestFile(src).tests.map((t) => t.name), ['outer > inner > case']);
  });

  // The test file list is read from the npm test script, ignoring node flags
  test('reads the test file list from the npm test script', () => {
    const files = testFilesFromScript('node --test test/worker.test.js test/page.test.js --test-reporter=spec');
    assert.deepEqual(files, ['test/worker.test.js', 'test/page.test.js']);
  });
});

describe('comparing against the saved list', () => {
  // Nothing changed: no findings of any kind
  test('an unchanged test file produces no findings', () => {
    const r = diff(snap(BASE), snap(BASE));
    assert.deepEqual([r.mustFix, r.signOff, r.added], [[], [], []]);
  });

  // Adding a brand-new test is allowed: reported as an addition, never as needing sign-off
  test('a new test is reported as an addition and passes', () => {
    const after = BASE.replace('});\n', "});\n  test('multiplies', () => { assert.equal(2 * 2, 4); });\n");
    const r = diff(snap(BASE), snap(after, [...BASE_RUNTIME, 'math > multiplies']));
    assert.deepEqual(r.signOff, []);
    assert.deepEqual(r.added.map((f) => f.name), ['math > multiplies']);
  });

  // Deleting an existing test is weakening and needs the user's sign-off
  test('a removed test needs sign-off', () => {
    const after = BASE.replace(/  test\('subtracts'[\s\S]*?\n  \}\);\n/, '');
    const r = diff(snap(BASE), snap(after, ['math > adds']));
    assert.deepEqual(types(r.signOff), ['removed-test']);
    assert.equal(r.signOff[0].name, 'math > subtracts');
  });

  // Renaming a test hides the old one, so it counts as removed (and the new name as added)
  test('a renamed test counts as removed and needs sign-off', () => {
    const after = BASE.replace("'subtracts'", "'takes away'");
    const r = diff(snap(BASE), snap(after, ['math > adds', 'math > takes away']));
    assert.ok(r.signOff.some((f) => f.type === 'removed-test' && f.name === 'math > subtracts'));
    assert.deepEqual(r.added.map((f) => f.name), ['math > takes away']);
  });

  // Every way of switching a test off, or of running only some tests, needs sign-off
  for (const [label, edit] of [
    ['test.skip', (s) => s.replace("test('adds'", "test.skip('adds'")],
    ['test.todo', (s) => s.replace("test('adds'", "test.todo('adds'")],
    ['test.only', (s) => s.replace("test('adds'", "test.only('adds'")],
    ['describe.skip', (s) => s.replace("describe('math'", "describe.skip('math'")],
    ['{ skip: true }', (s) => s.replace("test('adds', ()", "test('adds', { skip: true }, ()")],
    ['{ todo: true }', (s) => s.replace("test('adds', ()", "test('adds', { todo: true }, ()")],
  ]) {
    test(`adding ${label} needs sign-off`, () => {
      const r = diff(snap(BASE), snap(edit(BASE)));
      assert.ok(r.signOff.some((f) => f.type === 'marker'), JSON.stringify(r.signOff));
    });
  }

  // Changing an expected value inside an existing test is an edit to that test
  test('a changed expected value needs sign-off', () => {
    const r = diff(snap(BASE), snap(BASE.replace('add(1, N), 3', 'add(1, N), 4')));
    assert.deepEqual(types(r.signOff), ['edited-test']);
    assert.equal(r.signOff[0].name, 'math > adds');
  });

  // Deleting an assertion is flagged with the before and after assertion counts
  test('a deleted assertion needs sign-off and shows the counts', () => {
    const r = diff(snap(BASE), snap(BASE.replace('    assert.equal(add(0, 0), 0);\n', '')));
    const f = r.signOff.find((x) => x.type === 'edited-test');
    assert.equal(f?.name, 'math > adds');
    assert.deepEqual([f.assertsBefore, f.assertsAfter], [2, 1]);
  });

  // Whitespace-only changes inside a test are not edits
  test('reformatting a test is not an edit', () => {
    const r = diff(snap(BASE), snap(BASE.replace('add(1, N), 3', 'add( 1,  N ),   3')));
    assert.deepEqual(r.signOff, []);
  });

  // Shared data or helpers outside the tests can weaken every test that uses them
  test('changed shared test data needs sign-off', () => {
    const r = diff(snap(BASE), snap(BASE.replace('const N = 2;', 'const N = 3;')));
    assert.deepEqual(types(r.signOff), ['preamble-changed']);
  });

  // Importing something new is fine; removing an import is flagged
  test('an added import passes, a removed import needs sign-off', () => {
    const added = diff(snap(BASE), snap(BASE.replace('{ add, sub }', '{ add, sub, mul }')));
    assert.deepEqual(added.signOff, []);
    const removed = diff(snap(BASE), snap(BASE.replace('{ add, sub }', '{ add }')));
    assert.deepEqual(types(removed.signOff), ['import-removed']);
  });

  // Taking a test file out of the npm test script stops its tests running at all
  test('a test file dropped from npm test needs sign-off', () => {
    const before = snap(BASE, BASE_RUNTIME, { testFiles: [FILE, 'test/other.test.js'], sources: { 'test/other.test.js': BASE }, runtimeNames: { 'test/other.test.js': BASE_RUNTIME } });
    const r = diff(before, snap(BASE));
    assert.ok(r.signOff.some((f) => f.type === 'file-dropped' && f.file === 'test/other.test.js'));
  });

  // Changing a fixture file changes what the tests check against
  test('a changed fixture file needs sign-off', () => {
    const before = snap(BASE, BASE_RUNTIME, { fixtures: { 'test/fixtures/list.csv': 'handle\nada\n' } });
    const after = snap(BASE, BASE_RUNTIME, { fixtures: { 'test/fixtures/list.csv': 'handle\n' } });
    assert.deepEqual(types(diff(before, after).signOff), ['fixture-changed']);
  });

  // Fewer tests running in a file than before is weakening, even when every name still parses
  test('fewer runtime tests than before needs sign-off', () => {
    const loop = lines(
      "import { test } from 'node:test';",
      'for (const n of [1, 2, 3]) test(`case ${n}`, () => {});',
    );
    const r = diff(snap(loop, ['case 1', 'case 2', 'case 3']), snap(loop.replace('[1, 2, 3]', '[1, 2]'), ['case 1', 'case 2']));
    assert.ok(r.signOff.some((f) => f.type === 'removed-test' && f.name === 'case 3'), JSON.stringify(r.signOff));
  });

  // If a test seen at run time can't be traced to the source, fail safe and ask for sign-off
  test('a runtime test with no matching source needs sign-off', () => {
    const r = diff(snap(BASE), snap(BASE, [...BASE_RUNTIME, 'math > invented']));
    assert.ok(r.signOff.some((f) => f.type === 'unmatched-runtime' && f.name === 'math > invented'));
  });
});

describe('running the tests', () => {
  // Any failing test must be fixed by the agent; it is not something to sign off
  test('a failing test is a must-fix finding', () => {
    const f = runFindings({ failures: [{ file: FILE, name: 'math > adds', message: 'Expected 3, got 4' }], counts: { skipped: 0, todo: 0, cancelled: 0 } });
    assert.deepEqual(types(f), ['test-failed']);
    assert.equal(f[0].name, 'math > adds');
  });

  // Skipped, todo and cancelled tests did not really run, so each count above zero must be fixed
  test('skipped, todo and cancelled counts above zero are must-fix', () => {
    const f = runFindings({ failures: [], counts: { skipped: 1, todo: 2, cancelled: 1 } });
    assert.deepEqual(types(f), ['cancelled', 'skipped', 'todo']);
  });

  // A clean run produces nothing
  test('a clean run has no findings', () => {
    assert.deepEqual(runFindings({ failures: [], counts: { skipped: 0, todo: 0, cancelled: 0 } }), []);
  });
});

// A fake guard result and an in-memory store for the end-of-turn counter
const clean = () => ({ mustFix: [], signOff: [], added: [] });
const failing = () => ({ mustFix: [{ type: 'test-failed', file: FILE, name: 'math > adds', message: 'boom' }], signOff: [], added: [] });
const needsSignOff = () => ({ mustFix: [], signOff: [{ type: 'edited-test', file: FILE, name: 'math > adds' }], added: [] });
const memoryState = () => { let s = {}; return { load: () => s, save: (v) => { s = v; } }; };
const CLAUDE = { CLAUDE_PROJECT_DIR: 'C:\\proj' };
const COPILOT = {};
const run = (mode, event, { env = CLAUDE, check = clean, state = memoryState() } = {}) => {
  let calls = 0;
  const res = handleHook(mode, typeof event === 'string' ? event : JSON.stringify(event), {
    env, root: 'C:\\proj', check: () => { calls++; return check(); }, state,
  });
  return Promise.resolve(res).then((r) => ({ ...r, calls: () => calls }));
};
const json = (s) => (s && s.trim() ? JSON.parse(s) : {});

describe('before an edit', () => {
  // The agent must not be able to change the saved test list, in either tool's format
  for (const [label, event, env] of [
    ['Claude Code', EVENTS.editBaseline, CLAUDE],
    ['Copilot', EVENTS.editBaselineVsCode, COPILOT],
  ]) {
    test(`editing the baseline is denied (${label})`, async () => {
      const r = await run('pre-edit', event, { env });
      assert.equal(r.exitCode, 2);
      assert.match(r.stderr + r.stdout, /test-baseline/);
      if (env === COPILOT) assert.equal(json(r.stdout).permissionDecision, 'deny');
    });
  }

  // The guard script and the hook settings are protected the same way
  test('editing the guard script or hook settings is denied', async () => {
    assert.equal((await run('pre-edit', EVENTS.editGuardScript)).exitCode, 2);
    assert.equal((await run('pre-edit', EVENTS.editClaudeSettings)).exitCode, 2);
  });

  // Shell commands that would save a new baseline are denied too
  test('shell commands that save a baseline are denied', async () => {
    assert.equal((await run('pre-edit', EVENTS.bashBaseline)).exitCode, 2);
    assert.equal((await run('pre-edit', EVENTS.terminalSnapshot, { env: COPILOT })).exitCode, 2);
  });

  // Ordinary edits and commands go through untouched
  test('editing a source file or running npm test is allowed', async () => {
    for (const e of [EVENTS.editSource, EVENTS.terminalTests]) {
      const r = await run('pre-edit', e);
      assert.equal(r.exitCode, 0);
      assert.notEqual(json(r.stdout).permissionDecision, 'deny');
    }
  });

  // A broken event must not block every tool: allow it and warn instead of crashing
  test('a malformed event is allowed with a warning', async () => {
    const r = await run('pre-edit', '{not json');
    assert.equal(r.exitCode, 0);
    assert.match(r.stderr, /test guard/i);
  });
});

describe('after an edit', () => {
  // Claude Code reads the summary from hookSpecificOutput
  test('Claude Code gets the summary in hookSpecificOutput', async () => {
    const r = await run('post-edit', EVENTS.postEditSource, { check: failing });
    const out = json(r.stdout);
    assert.equal(r.exitCode, 0);
    assert.equal(out.hookSpecificOutput?.hookEventName, 'PostToolUse');
    assert.match(out.hookSpecificOutput.additionalContext, /math > adds/);
  });

  // Copilot reads the summary from a top-level additionalContext
  test('Copilot gets the summary in additionalContext', async () => {
    const r = await run('post-edit', EVENTS.postEditSource, { env: COPILOT, check: failing });
    assert.match(json(r.stdout).additionalContext, /math > adds/);
  });

  // The after-edit check only reports; it never blocks the agent mid-change
  test('the after-edit check never blocks', async () => {
    const r = await run('post-edit', EVENTS.postEditSource, { check: failing });
    assert.notEqual(json(r.stdout).decision, 'block');
    assert.equal(r.exitCode, 0);
  });

  // Edits to test files and to files the tool can't name both run the tests
  test('test files and unknown paths run the tests', async () => {
    assert.equal((await run('post-edit', EVENTS.postEditTest)).calls(), 1);
    assert.equal((await run('post-edit', EVENTS.postEditUnknownPath)).calls(), 1);
  });

  // Editing a file that can't affect the tests skips the test run
  test('editing README.md does not run the tests', async () => {
    const r = await run('post-edit', EVENTS.postEditReadme);
    assert.equal(r.calls(), 0);
    assert.equal(r.exitCode, 0);
  });
});

describe('end of turn', () => {
  // Failing tests stop the agent from finishing and say why
  test('failing tests block the end of the turn', async () => {
    const out = json((await run('stop', EVENTS.stopFirst, { check: failing })).stdout);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /math > adds/);
  });

  // Edited tests first block, telling the agent to stop and ask the user to approve
  test('sign-off items block once and tell the agent to ask the user', async () => {
    const out = json((await run('stop', EVENTS.stopFirst, { check: needsSignOff })).stdout);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /npm run test:baseline/);
  });

  // On the agent's second attempt, sign-off items let it stop and are shown to the user
  test('sign-off items allow the second stop with a message to the user', async () => {
    const out = json((await run('stop', EVENTS.stopRepeat, { check: needsSignOff })).stdout);
    assert.notEqual(out.decision, 'block');
    assert.match(out.systemMessage ?? '', /math > adds/);
  });

  // Failing tests block at most 3 times in a row, then the agent may stop with a warning to the user
  test('failing tests stop blocking after 3 attempts in a row', async () => {
    const state = memoryState();
    const decisions = [];
    for (const e of [EVENTS.stopFirst, EVENTS.stopRepeat, EVENTS.stopRepeat, EVENTS.stopRepeat]) {
      const out = json((await run('stop', e, { check: failing, state })).stdout);
      decisions.push(out.decision === 'block');
      if (decisions.length === 4) assert.match(out.systemMessage ?? '', /fail/i);
    }
    assert.deepEqual(decisions, [true, true, true, false]);
  });

  // A clean run resets the counter so a later failure blocks again
  test('a passing turn resets the block counter', async () => {
    const state = memoryState();
    for (let i = 0; i < 3; i++) await run('stop', EVENTS.stopRepeat, { check: failing, state });
    await run('stop', EVENTS.stopFirst, { check: clean, state });
    assert.equal(json((await run('stop', EVENTS.stopFirst, { check: failing, state })).stdout).decision, 'block');
  });

  // Nothing to report: the agent finishes normally
  test('a clean run lets the turn end', async () => {
    const out = json((await run('stop', EVENTS.stopFirst)).stdout);
    assert.notEqual(out.decision, 'block');
  });
});

describe('saving a new baseline', () => {
  // A baseline taken from a failing run would bless broken tests
  test('refused while any test fails', async () => {
    const r = await snapshotGate({ isTTY: true, confirm: () => true, check: failing });
    assert.equal(r.ok, false);
    assert.match(r.message, /fail/i);
  });

  // Only a person at an interactive terminal can approve a new baseline
  test('refused outside an interactive terminal', async () => {
    const r = await snapshotGate({ isTTY: false, confirm: () => true, check: clean });
    assert.equal(r.ok, false);
    assert.match(r.message, /terminal/i);
  });

  // The person sees what is being accepted and must confirm it
  test('lists what is accepted and needs confirmation', async () => {
    let shown = '';
    const declined = await snapshotGate({ isTTY: true, confirm: (text) => { shown = text; return false; }, check: needsSignOff });
    assert.equal(declined.ok, false);
    assert.match(shown, /math > adds/);
    const accepted = await snapshotGate({ isTTY: true, confirm: () => true, check: needsSignOff });
    assert.equal(accepted.ok, true);
  });
});
