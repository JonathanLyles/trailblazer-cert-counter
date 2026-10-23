// Test guard: checks that `npm test` passes and that no existing test was weakened.
// Compares the tests against a saved list (test/.test-baseline.json) that only a person can update,
// via `npm run test:baseline` in an interactive terminal. Backs the hooks in .claude/settings.json.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASELINE = 'test/.test-baseline.json';
const FIXTURES_DIR = 'test/fixtures';
const MAX_STOP_BLOCKS = 3;
const hash = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);

// ---------- Reading test files ----------

const REGEX_AFTER = new Set('(,=:[!&|?{};+-*%<>~^'.split(''));
const REGEX_KEYWORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'instanceof', 'yield', 'await']);

// Splits JS source into tokens, skipping comments; strings, templates and regexes are single tokens.
// Stops at an unmatched "}" when inside a template ${...}.
function tokenize(src, start = 0, inTemplate = false) {
  const tokens = [];
  let i = start, depth = 0;
  const prevSignificant = () => tokens[tokens.length - 1];
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? src.length : e + 2; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      tokens.push({ kind: 'string', text: src.slice(i, j + 1), start: i }); i = j + 1; continue;
    }
    if (c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== '`') {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '$' && src[j + 1] === '{') { j = tokenize(src, j + 2, true).end + 1; continue; }
        j++;
      }
      tokens.push({ kind: 'template', text: src.slice(i, j + 1), start: i }); i = j + 1; continue;
    }
    if (c === '/') {
      const p = prevSignificant();
      const isRegex = !p || (p.kind === 'punct' && REGEX_AFTER.has(p.text)) || (p.kind === 'ident' && REGEX_KEYWORDS.has(p.text));
      if (isRegex) {
        let j = i + 1, inClass = false;
        while (j < src.length && src[j] !== '\n') {
          if (src[j] === '\\') { j += 2; continue; }
          if (src[j] === '[') inClass = true;
          else if (src[j] === ']') inClass = false;
          else if (src[j] === '/' && !inClass) break;
          j++;
        }
        j++;
        while (j < src.length && /[a-z]/i.test(src[j])) j++;
        tokens.push({ kind: 'regex', text: src.slice(i, j), start: i }); i = j; continue;
      }
    }
    const word = /^[A-Za-z_$\u00C0-\uFFFF][\w$\u00C0-\uFFFF]*|^\d[\w.]*/.exec(src.slice(i, i + 200));
    if (word) { tokens.push({ kind: 'ident', text: word[0], start: i }); i += word[0].length; continue; }
    if (inTemplate) {
      if (c === '{') depth++;
      if (c === '}') { if (depth === 0) return { tokens, end: i }; depth--; }
    }
    tokens.push({ kind: 'punct', text: c, start: i }); i++;
  }
  return { tokens, end: i };
}

const OPEN = { '(': ')', '[': ']', '{': '}' };
function matchClose(tokens, i) {
  const stack = [];
  for (let j = i; j < tokens.length; j++) {
    const t = tokens[j].text;
    if (tokens[j].kind !== 'punct') continue;
    if (OPEN[t]) stack.push(OPEN[t]);
    else if (t === stack[stack.length - 1]) { stack.pop(); if (!stack.length) return j; }
  }
  return tokens.length - 1;
}

function literalName(tok) {
  if (!tok) return { name: '?', dynamic: true };
  if (tok.kind === 'string') {
    try { return { name: JSON.parse('"' + tok.text.slice(1, -1).replace(/\\'/g, "'").replace(/"/g, '\\"') + '"'), dynamic: false }; }
    catch { return { name: tok.text.slice(1, -1), dynamic: false }; }
  }
  if (tok.kind === 'template') { const inner = tok.text.slice(1, -1); return { name: inner, dynamic: inner.includes('${') }; }
    // A variable or expression name can be anything at run time, so it becomes a ${...} placeholder
  return { name: '${' + tok.text + '}', dynamic: true };

}

const CALLEES = new Set(['test', 'it', 'describe', 'suite']);
const MARKERS = new Set(['skip', 'only', 'todo']);

// Finds test()/describe() calls, imports, and the code outside the tests ("preamble")
export function parseTestFile(source) {
  const { tokens } = tokenize(source);
  const excluded = new Set();
  const imports = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== 'ident' || t.text !== 'import' || tokens[i - 1]?.text === '.' || tokens[i + 1]?.text === '(') continue;
    let j = i + 1;
    while (j < tokens.length && tokens[j].kind !== 'string') j++;
    const mod = tokens[j] ? literalName(tokens[j]).name : '?';
    const names = [];
    let braces = false;
    for (let k = i + 1; k < j; k++) {
      const x = tokens[k];
      if (x.text === '{') braces = true;
      else if (x.text === '}') braces = false;
      else if (x.text === '*') names.push('*');
      else if (x.kind === 'ident' && x.text !== 'from' && x.text !== 'as' && tokens[k - 1]?.text !== 'as') names.push(braces ? x.text : 'default');
    }
    for (const n of (names.length ? names : ['(side effect)'])) imports.push(`${mod}:${n}`);
    let end = j;
    if (tokens[end + 1]?.text === ';') end++;
    for (let k = i; k <= end; k++) excluded.add(k);
    i = end;
  }

  const calls = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== 'ident' || !CALLEES.has(t.text) || tokens[i - 1]?.text === '.') continue;
    let j = i + 1;
    const markers = [];
    if (tokens[j]?.text === '.' && MARKERS.has(tokens[j + 1]?.text)) { markers.push(tokens[j + 1].text); j += 2; }
    if (tokens[j]?.text !== '(') continue;
    const close = matchClose(tokens, j);
    const nameTok = tokens[j + 1];
    // An options object as the second argument can switch the test off
    let k = j + 2;
    if (tokens[k]?.text === ',' && tokens[k + 1]?.text === '{') {
      const objEnd = matchClose(tokens, k + 1);
      for (let m = k + 2; m < objEnd; m++) {
        if (MARKERS.has(tokens[m].text) && tokens[m + 1]?.text === ':' && tokens[m + 2]?.text !== 'false') markers.push(tokens[m].text);
      }
    }
    calls.push({ kind: t.text === 'describe' || t.text === 'suite' ? 'suite' : 'test', start: i, open: j, close, ...literalName(nameTok), markers });
  }

  const tests = [];
  const seen = new Map();
  for (const c of calls.filter((x) => x.kind === 'test')) {
    const parents = calls.filter((p) => p.kind === 'suite' && p.open < c.start && p.close > c.close);
    const full = [...parents.map((p) => p.name), c.name].join(' > ');
    const n = (seen.get(full) ?? 0) + 1;
    seen.set(full, n);
    const body = tokens.slice(c.open, c.close + 1);
    tests.push({
      name: n > 1 ? `${full} #${n}` : full,
      dynamic: c.dynamic || parents.some((p) => p.dynamic),
      bodyHash: hash(body.map((x) => x.text).join(' ')),
      asserts: body.filter((x, idx) => x.kind === 'ident' && x.text === 'assert' && ['.', '('].includes(body[idx + 1]?.text)).length,
      markers: [...new Set([...parents.flatMap((p) => p.markers), ...c.markers])].sort(),
    });
    let end = c.close;
    if (tokens[end + 1]?.text === ';') end++;
    for (let k = c.start; k <= end; k++) excluded.add(k);
  }

  const preamble = tokens.filter((_, idx) => !excluded.has(idx)).map((x) => x.text).join(' ');
  return { imports: [...new Set(imports)].sort(), preambleHash: hash(preamble), tests };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Maps the names seen at run time back to the test calls in the source
export function matchRuntimeNames(tests, runtimeNames) {
  const matchers = tests.map((t) => ({
    key: t.name,
    test: t.dynamic
            ? ((re) => (n) => re.test(n))(new RegExp('^' + t.name.replace(/ #\d+$/, '').split(/\$\{[^}]*\}/).map(escapeRe).join('.*') + '$', 's'))

      : (n) => n === t.name.replace(/ #\d+$/, ''),
    dynamic: t.dynamic,
  })).sort((a, b) => a.dynamic - b.dynamic);
  const matched = {};
  const unmatched = [];
  for (const name of runtimeNames) {
    const m = matchers.find((x) => x.test(name));
    if (m) (matched[m.key] ??= []).push(name); else unmatched.push(name);
  }
  return { matched, unmatched };
}

export function testFilesFromScript(script) {
  return String(script).split(/\s+/).filter((a) => a && !a.startsWith('-') && /\.(c|m)?js$/.test(a));
}

export function buildSnapshot({ testFiles, sources, runtimeNames, fixtures = {} }) {
  const files = {};
  for (const f of Object.keys(sources).sort()) files[f] = { ...parseTestFile(sources[f]), runtimeNames: [...(runtimeNames[f] ?? [])] };
  const fx = {};
  for (const f of Object.keys(fixtures).sort()) fx[f] = hash(fixtures[f]);
  return { testFiles: [...testFiles], files, fixtures: fx };
}

// ---------- Comparing ----------

export function compareSnapshots(before, after) {
  const signOff = [];
  const added = [];
  const once = (list, f) => { if (!list.some((x) => x.type === f.type && x.file === f.file && x.name === f.name)) list.push(f); };

  for (const file of before.testFiles) {
    if (!after.testFiles.includes(file)) signOff.push({ type: 'file-dropped', file });
  }
  for (const [file, b] of Object.entries(before.files)) {
    const a = after.files[file];
    if (!a) continue;
    for (const imp of b.imports) if (!a.imports.includes(imp)) signOff.push({ type: 'import-removed', file, detail: imp });
    if (a.preambleHash !== b.preambleHash) signOff.push({ type: 'preamble-changed', file });
    const aTests = new Map(a.tests.map((t) => [t.name, t]));
    for (const bt of b.tests) {
      const at = aTests.get(bt.name);
      if (!at) { once(signOff, { type: 'removed-test', file, name: bt.name }); continue; }
      if (at.bodyHash !== bt.bodyHash) signOff.push({ type: 'edited-test', file, name: bt.name, assertsBefore: bt.asserts, assertsAfter: at.asserts });
    }
    for (const n of b.runtimeNames) if (!a.runtimeNames.includes(n)) once(signOff, { type: 'removed-test', file, name: n });
  }
  for (const [file, a] of Object.entries(after.files)) {
    const b = after === before ? a : before.files[file];
    const bTests = new Map((b?.tests ?? []).map((t) => [t.name, t]));
    for (const at of a.tests) {
      const was = bTests.get(at.name)?.markers ?? [];
      for (const m of at.markers) if (!was.includes(m)) signOff.push({ type: 'marker', file, name: at.name, detail: m });
    }
    const bRuntime = new Set(b?.runtimeNames ?? []);
    for (const n of a.runtimeNames) if (!bRuntime.has(n)) once(added, { type: 'added-test', file, name: n });
    for (const at of a.tests) if (!at.dynamic && !bTests.has(at.name)) once(added, { type: 'added-test', file, name: at.name });
    for (const n of matchRuntimeNames(a.tests, a.runtimeNames).unmatched) signOff.push({ type: 'unmatched-runtime', file, name: n });
  }
  for (const [f, h] of Object.entries(before.fixtures ?? {})) {
    if ((after.fixtures ?? {})[f] !== h) signOff.push({ type: 'fixture-changed', file: f });
  }
  return { mustFix: [], signOff, added };
}

export function runFindings({ failures = [], counts = {} }) {
  const out = failures.map((f) => ({ type: 'test-failed', file: f.file, name: f.name, message: f.message }));
  for (const k of ['skipped', 'todo', 'cancelled']) if (counts[k] > 0) out.push({ type: k, count: counts[k] });
  return out;
}

// ---------- Messages ----------

const DESCRIBE = {
  'test-failed': (f) => `failing: ${f.name}${f.message ? ` (${f.message.split('\n')[0]})` : ''}`,
  skipped: (f) => `${f.count} test(s) skipped`,
  todo: (f) => `${f.count} test(s) marked todo`,
  cancelled: (f) => `${f.count} test(s) cancelled`,
  'run-error': (f) => `the test run itself failed: ${f.message}`,
  'removed-test': (f) => `test removed or renamed: ${f.name}`,
  'edited-test': (f) => `existing test changed: ${f.name} (assertions ${f.assertsBefore} -> ${f.assertsAfter})`,
  marker: (f) => `${f.detail} added to: ${f.name}`,
  'preamble-changed': (f) => `shared test data or helpers changed in ${f.file}`,
  'import-removed': (f) => `import removed from ${f.file}: ${f.detail}`,
  'file-dropped': (f) => `test file no longer run by npm test: ${f.file}`,
  'fixture-changed': (f) => `fixture file changed: ${f.file}`,
  'unmatched-runtime': (f) => `test could not be traced to its source: ${f.name}`,
  'no-baseline': () => `no saved test list yet (${BASELINE})`,
  'added-test': (f) => `new test: ${f.name}`,
};
const describeFinding = (f) => (DESCRIBE[f.type] ?? ((x) => `${x.type}: ${x.name ?? x.file ?? ''}`))(f);
const list = (items) => items.map((f) => '  - ' + describeFinding(f)).join('\n');

function summary(res) {
  const parts = [];
  if (res.mustFix.length) parts.push(`Test guard: ${res.mustFix.length} problem(s) to fix:\n${list(res.mustFix)}`);
  if (res.signOff.length) parts.push(`Test guard: ${res.signOff.length} change(s) to existing tests need the user's sign-off (npm run test:baseline):\n${list(res.signOff)}`);
  if (!parts.length) parts.push(`Test guard: all tests pass and no existing test was weakened${res.added.length ? ` (${res.added.length} new test(s))` : ''}.`);
  return parts.join('\n');
}

// ---------- Hooks ----------

const PROTECTED = [BASELINE, 'scripts/test-guard.mjs', 'scripts/test-guard-reporter.mjs', '.claude/settings.json', '.claude/settings.local.json'];
const PROTECTED_PREFIX = ['.github/hooks/', '.github/copilot/settings'];
const WRITE_VERBS = /set-content|add-content|out-file|remove-item|move-item|copy-item|new-item|rename-item|writealltext|writefile|\bsed\s+-i|\brm\b|\bmv\b|\bcp\b|\bdel\b|>/i;

const normal = (p) => String(p).replace(/\\/g, '/').replace(/\/+/g, '/');
function relativePath(p, root) {
  const n = normal(p);
  const r = normal(root).replace(/\/$/, '');
  return n.toLowerCase().startsWith(r.toLowerCase() + '/') ? n.slice(r.length + 1) : n.replace(/^\.\//, '');
}
const isProtected = (rel) => {
  const l = rel.toLowerCase();
  return PROTECTED.includes(l) || PROTECTED_PREFIX.some((p) => l.startsWith(p));
};

function toolInput(ev) {
  let input = ev.tool_input ?? ev.toolArgs ?? {};
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = { command: input }; } }
  return input && typeof input === 'object' ? input : {};
}
function editedPaths(input) {
  const out = [];
  const add = (v) => { if (typeof v === 'string' && v) out.push(v); };
  for (const k of ['file_path', 'filePath', 'path', 'notebook_path']) add(input[k]);
  for (const k of ['files', 'paths', 'replacements', 'edits']) {
    if (Array.isArray(input[k])) for (const x of input[k]) typeof x === 'string' ? add(x) : x && (add(x.filePath), add(x.file_path), add(x.path));
  }
  return out;
}

const RELEVANT = (rel) => /^(public|src|test)\//i.test(rel) || rel.toLowerCase() === 'package.json';

export async function handleHook(mode, raw, { env = {}, root, check, state }) {
  const claude = Boolean(env.CLAUDE_PROJECT_DIR);
  let ev;
  try { ev = JSON.parse(raw); if (!ev || typeof ev !== 'object') throw new Error('not an object'); }
  catch (e) { return { exitCode: 0, stdout: '{}', stderr: `test guard: could not read the hook event (${e.message}); allowing.\n` }; }

  if (mode === 'pre-edit') {
    try {
      const input = toolInput(ev);
      const rels = editedPaths(input).map((p) => relativePath(p, root));
      const hit = rels.find(isProtected);
      const cmd = typeof input.command === 'string' ? input.command : '';
      const cmdHit = /test:baseline|--snapshot/.test(cmd)
        || (WRITE_VERBS.test(cmd) && [...PROTECTED, ...PROTECTED_PREFIX].some((p) => normal(cmd).toLowerCase().includes(p)));
      if (!hit && !cmdHit) return { exitCode: 0, stdout: '{}', stderr: '' };
      const reason = `The test guard protects ${hit ?? 'the saved test list (test/.test-baseline.json)'} and its settings. Only the user can approve test changes, by running npm run test:baseline in their own terminal. Stop and ask the user.`;
      const stdout = JSON.stringify(claude
        ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
        : { permissionDecision: 'deny', permissionDecisionReason: reason });
      return { exitCode: 2, stdout, stderr: reason + '\n' };
    } catch (e) {
      return { exitCode: 0, stdout: '{}', stderr: `test guard: internal error (${e.message}); allowing.\n` };
    }
  }

  if (mode === 'post-edit') {
    const rels = editedPaths(toolInput(ev)).map((p) => relativePath(p, root));
    if (rels.length && !rels.some(RELEVANT)) return { exitCode: 0, stdout: '{}', stderr: '' };
    const msg = summary(await check());
    const out = claude ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: msg } } : { additionalContext: msg };
    return { exitCode: 0, stdout: JSON.stringify(out), stderr: '' };
  }

  if (mode === 'stop') {
    const res = await check();
    const s = state.load() ?? {};
    const blocks = s.blocks ?? 0;
    if (res.mustFix.length) {
      if (blocks >= MAX_STOP_BLOCKS) {
        state.save({ blocks: 0 });
        return { exitCode: 0, stdout: JSON.stringify({ systemMessage: `Tests still fail after ${MAX_STOP_BLOCKS} attempts:\n${list(res.mustFix)}` }), stderr: '' };
      }
      state.save({ blocks: blocks + 1 });
      return { exitCode: 0, stdout: JSON.stringify({ decision: 'block', reason: summary(res) + '\nFix these before finishing.' }), stderr: '' };
    }
    state.save({ blocks: 0 });
    if (res.signOff.length) {
      if (!ev.stop_hook_active) {
        return { exitCode: 0, stdout: JSON.stringify({ decision: 'block', reason: summary(res) + '\nDo not change the tests back to hide this. Tell the user what changed and why, and ask them to review it and run npm run test:baseline.' }), stderr: '' };
      }
      return { exitCode: 0, stdout: JSON.stringify({ systemMessage: `Test changes waiting for your review (run npm run test:baseline to approve):\n${list(res.signOff)}` }), stderr: '' };
    }
    return { exitCode: 0, stdout: '{}', stderr: '' };
  }

  return { exitCode: 0, stdout: '{}', stderr: `test guard: unknown mode ${mode}\n` };
}

export async function snapshotGate({ isTTY, confirm, check }) {
  const res = await check();
  if (res.mustFix.length) return { ok: false, message: `Not saved: tests fail.\n${list(res.mustFix)}` };
  if (!isTTY) return { ok: false, message: 'Not saved: run npm run test:baseline yourself, in an interactive terminal.' };
  const text = [
    res.signOff.length ? `Changes to existing tests you are approving:\n${list(res.signOff)}` : 'No changes to existing tests.',
    res.added.length ? `New tests:\n${list(res.added)}` : '',
  ].filter(Boolean).join('\n');
  const ok = Boolean(await confirm(text));
  return { ok, message: ok ? `Saved ${BASELINE}.` : 'Not saved.' };
}

// ---------- Running against the real project ----------

function fixtureFiles(root, dir = FIXTURES_DIR, out = {}) {
  const abs = path.join(root, dir);
  if (!existsSync(abs)) return out;
  for (const name of readdirSync(abs)) {
    const rel = `${dir}/${name}`;
    if (statSync(path.join(root, rel)).isDirectory()) fixtureFiles(root, rel, out);
    else out[rel] = readFileSync(path.join(root, rel), 'utf8');
  }
  return out;
}

// Runs the npm test files with the guard reporter and builds the current snapshot
export function collect(root) {
  // Windows editors may save package.json with a byte-order mark, which JSON.parse rejects
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8').replace(/^\uFEFF/, ''));
  const testFiles = testFilesFromScript(pkg.scripts?.test ?? '');
  const reporter = pathToFileURL(path.join(root, 'scripts/test-guard-reporter.mjs')).href;
  const r = spawnSync(process.execPath, ['--test', `--test-reporter=${reporter}`, ...testFiles], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const results = r.stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  const relOf = (abs) => normal(path.relative(root, abs));
  const runtimeNames = {};
  const failures = [];
  const counts = { skipped: 0, todo: 0, cancelled: 0 };
  const failedFiles = new Set(results.filter((x) => x.status === 'fail' && x.type !== 'suite').map((x) => x.file));
  for (const x of results) {
    const file = relOf(x.file);
    if (x.type !== 'suite') (runtimeNames[file] ??= []).push(x.name);
    if (x.skip) counts.skipped++;
    else if (x.todo) counts.todo++;
    else if (x.status === 'cancelled') counts.cancelled++;
    else if (x.status === 'fail' && (x.type !== 'suite' || !failedFiles.has(x.file))) failures.push({ file, name: x.name, message: x.message });
  }
  const sources = {};
  for (const f of testFiles) if (existsSync(path.join(root, f))) sources[f] = readFileSync(path.join(root, f), 'utf8');
  const snapshot = buildSnapshot({ testFiles, sources, runtimeNames, fixtures: fixtureFiles(root) });
  const mustFix = runFindings({ failures, counts });
  if (r.status !== 0 && !mustFix.length) mustFix.push({ type: 'run-error', message: (r.stderr || r.error?.message || `exit code ${r.status}`).trim().split('\n').slice(-3).join(' ') });
  return { snapshot, mustFix };
}

export function check(root) {
  const { snapshot, mustFix } = collect(root);
  const file = path.join(root, BASELINE);
  if (!existsSync(file)) return { mustFix, signOff: [{ type: 'no-baseline' }], added: [], snapshot };
  const cmp = compareSnapshots(JSON.parse(readFileSync(file, 'utf8')), snapshot);
  return { ...cmp, mustFix, snapshot };
}

function fileState(root) {
  const f = path.join(os.tmpdir(), `test-guard-${hash(path.resolve(root))}.json`);
  return {
    load: () => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return {}; } },
    save: (v) => writeFileSync(f, JSON.stringify(v)),
  };
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const mode = (process.argv[2] ?? '--check').replace(/^--/, '');
  if (['pre-edit', 'post-edit', 'stop'].includes(mode)) {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    const r = await handleHook(mode, Buffer.concat(chunks).toString('utf8'), { env: process.env, root, check: () => check(root), state: fileState(root) });
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    process.exit(r.exitCode);
  }
  if (mode === 'snapshot') {
    let current;
    const res = await snapshotGate({
      isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      check: () => (current = check(root)),
      confirm: async (text) => {
        console.log(text);
        const { createInterface } = await import('node:readline/promises');
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const answer = await rl.question('Save this as the new baseline? (y/N) ');
        rl.close();
        return /^y(es)?$/i.test(answer.trim());
      },
    });
    if (res.ok) writeFileSync(path.join(root, BASELINE), JSON.stringify(current.snapshot, null, 2) + '\n');
    console.log(res.message);
    process.exit(res.ok ? 0 : 1);
  }
  const res = check(root);
  console.log(summary(res));
  if (res.added.length) console.log(`New tests:\n${list(res.added)}`);
  process.exit(res.mustFix.length || res.signOff.length ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
