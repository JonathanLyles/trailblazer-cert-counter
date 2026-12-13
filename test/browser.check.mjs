// End-to-end check of the real page in headless Edge (or Chrome) over the DevTools protocol:
// uploads the handle-list fixture, waits for the real lookups, then sorts, filters, downloads
// the CSV and checks it against the table, and checks the layout at phone width.
// Not part of `npm test`: it needs a browser, the network, and a running site.
//   npm run dev   (in another terminal)
//   npm run test:browser                               checks http://localhost:8787
//   $env:BASE_URL = 'https://...workers.dev'; npm run test:browser
// Set BROWSER_PATH if Edge isn't in the usual place. Screenshots go to the temp folder.
import { spawn } from 'node:child_process';
import { readFile, readdir, mkdir, rm } from 'node:fs/promises';
import { buildXlsx, PEOPLE } from './xlsx-build.mjs';
import { parseCsv } from '../public/core.js';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const url = (process.env.BASE_URL || 'http://localhost:8787').replace(/\/?$/, '/');
const listFile = fileURLToPath(new URL('./fixtures/trailheadprofiles.csv', import.meta.url));
const workDir = path.join(os.tmpdir(), 'trailblazer-browser-check');
const EDGE = process.env.BROWSER_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 9333;
const downloads = path.join(workDir, 'downloads');
await rm(workDir, { recursive: true, force: true });
await mkdir(downloads, { recursive: true });

const edge = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(workDir, 'profile')}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target;
for (let i = 0; i < 50 && !target; i++) {
  await sleep(200);
  try { target = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page'); } catch {}
}
if (!target) throw new Error('Edge did not start');

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let nextId = 1; const pending = new Map(); const problems = [];
// Replies for faked lookups, by handle (see the maintenance section below)
const fakeReplies = new Map();
function onPaused({ requestId, request }) {
  const handle = new URL(request.url).searchParams.get('handle');
  const body = fakeReplies.get(handle);
  if (body === undefined) { send('Fetch.continueRequest', { requestId }); return; }
  send('Fetch.fulfillRequest', {
    requestId, responseCode: 200,
    responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
    body: Buffer.from(JSON.stringify(body)).toString('base64'),
  });
}
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Runtime.exceptionThrown') problems.push('exception: ' + m.params.exceptionDetails.exception?.description);
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') problems.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description).join(' '));
  if (m.method === 'Fetch.requestPaused') onPaused(m.params);
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') problems.push('log: ' + m.params.entry.text + ' [' + m.params.entry.url + ']');
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++; pending.set(id, (m) => (m.error ? reject(new Error(method + ': ' + m.error.message)) : resolve(m.result)));
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('page error: ' + r.exceptionDetails.exception?.description);
  return r.result.value;
};

let failures = 0;
const check = (ok, label, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail ? '  — ' + detail : '')); if (!ok) failures++; };

// Reads the table as the user sees it
const TABLE = `(() => [...document.querySelectorAll('#tbody tr')].map((tr) => {
  const td = tr.querySelectorAll('td');
  if (td.length < 8) return { message: tr.textContent.trim() };
  // Cells by column name, so inserting a column doesn't shift what each field reads
  const cell = (k) => tr.querySelector('td[data-col="' + k + '"]');
  const who = cell('name'), det = cell('details'), ab = cell('agentblazer');
  return { handle: who.querySelector('.handle').textContent, name: who.querySelector('.name').textContent,
    employer: cell('employer').textContent, role: cell('role').textContent,
    relationship: cell('relationship').textContent, total: cell('total').textContent, active: cell('active').textContent,
    agentblazer: ab.textContent, agentblazerTitle: ab.title, details: det.textContent,
    leader: cell('leader')?.textContent ?? null, bu: cell('bu')?.textContent ?? null, email: cell('email')?.textContent ?? null,
    due: det.querySelector('.due')?.textContent ?? null, dueSoon: Boolean(det.querySelector('.due.due-soon')),
    pills: [...det.querySelectorAll('.pill')].map((p) => p.textContent) };
}))()`;
const table = () => evaluate(TABLE);
// A downloaded CSV is the data, then a blank line and a legend; these split the two (and drop the byte order mark)
const csvData = (text) => text.replace(/^﻿/, '').split('\r\n\r\nLegend\r\n')[0];
const csvLegendRows = (text) => (text.split('\r\n\r\nLegend\r\n')[1] ?? '').split('\r\n').filter(Boolean);
const summary = () => evaluate(`document.getElementById('summary').textContent`);
const num = (s) => (/^\d+$/.test(s) ? Number(s) : null);
// Expected due line for the faked cert due in 3 days
const dueText3 = () => {
  const d = new Date(); d.setDate(d.getDate() + 3);
  return `Next maintenance due ${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })} (in 3 days)`;
};
// Compare CSS colours written as hex or rgb()
const cssColor = (c) => {
  const hex = c.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  if (hex) return hex.slice(1).map((h) => parseInt(h, 16)).join(',');
  return (c.match(/\d+/g) || []).slice(0, 3).join(',');
};

try {
  await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
  await send('Page.navigate', { url });
  for (let i = 0; i < 50 && (await evaluate('document.readyState')) !== 'complete'; i++) await sleep(100);
  check((await table())[0]?.message?.startsWith('Results show up here'), 'page loads with the empty message');
  check(await evaluate(`document.getElementById('filters').hidden`), 'filter bar hidden before any results');
  // The empty page shows every column, LDR, BU and Email included, with the legend explaining the short names
  const colShown = (col) => evaluate(`(() => { const th = document.querySelector('th[data-col=${col}]'); return Boolean(th) && th.offsetParent !== null; })()`);
  const emptyLegend = await evaluate(`(() => { const l = document.getElementById('legend'); return l && l.offsetParent ? [...l.querySelectorAll('b')].map((b) => b.textContent + ' ' + b.nextSibling.textContent.trim()) : null; })()`);
  check(await colShown('leader') && await colShown('bu') && await colShown('email'), 'the empty page shows the LDR, BU and Email columns');
  check(JSON.stringify(emptyLegend) === JSON.stringify(['LDR Leader', 'BU Business Unit', 'Certs Certifications']), 'the empty page shows the legend for LDR, BU and Certs', JSON.stringify(emptyLegend));
  const emptyPicker = await evaluate(`(() => { const p = document.getElementById('colPick'); p.open = true; const v = [...p.querySelectorAll('li')].filter((li) => li.offsetParent).map((li) => li.querySelector('input').value); p.open = false; return v; })()`);
  check(emptyPicker.length === 11 && ['leader', 'bu', 'email'].every((k) => emptyPicker.includes(k)), 'on the empty page the Columns picker lists all 11 columns', emptyPicker.join(','));
  check(await evaluate(`document.getElementById('viewToggle')?.disabled === true`), 'the Recent certs button is disabled before there are results');

  // Drop the handle-list file on the drop zone
  const list = await readFile(listFile, 'utf8');
  const N = list.split(',').filter((h) => h.trim()).length;  // how many people the fixture lists
  await evaluate(`(() => { const dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(list)}], 'trailheadprofiles.csv', { type: 'text/csv' }));
    document.getElementById('drop').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); })()`);
  const t0 = Date.now();
  let rows;
  while (Date.now() - t0 < 180000) {
    await sleep(1000);
    rows = await table();
    const busy = await evaluate(`!document.getElementById('stopBtn').hidden`);
    if (!busy && rows.length && !rows.some((r) => r.details === 'Checking')) break;
  }
  console.log(`run finished in ${Math.round((Date.now() - t0) / 1000)}s: ${await summary()}`);
  check(rows.length === N, `${N} rows shown`, `got ${rows.length}`);
  check(!(await evaluate(`document.getElementById('filters').hidden`)), 'filter bar shown after results');
  // The filters live in a panel behind the Filter button; open it for the checks that measure or use them
  check(await evaluate(`document.getElementById('filterToggle').disabled === false && !document.getElementById('filters').classList.contains('open')`), 'Filter button enabled after results, panel closed');
  await evaluate(`document.getElementById('filterToggle').click()`);
  await sleep(500); // let the panel's 0.45s pop animation finish: mid-animation it is scaled up to 1.05, so it measures wider than the table
  check(await evaluate(`document.getElementById('filters').classList.contains('open') && document.getElementById('filterToggle').getAttribute('aria-expanded') === 'true'`), 'the Filter button opens the filter panel');
  check(!(await colShown('leader')) && !(await colShown('bu')) && !(await colShown('email')), 'a handles-only list hides the LDR, BU and Email columns again');

  const found = rows.filter((r) => num(r.total) !== null);
  const sumTotal = found.reduce((n, r) => n + num(r.total), 0);
  const sumActive = found.reduce((n, r) => n + num(r.active), 0);
  const s = await summary();
  check(s.includes(`${found.length} of ${N} profiles found`) && s.includes(`${sumTotal} certifications`) && s.includes(`${sumActive} active`),
    'totals line equals the sum of the table rows', s);

  // Default sort: most certifications first
  const totals = found.map((r) => num(r.total));
  check(totals.every((v, i) => i === 0 || totals[i - 1] >= v), 'default order is most certifications first');
  check(await evaluate(`document.querySelector('th[data-sort=total]').getAttribute('aria-sort')`) === 'descending', 'Certifications header marked as sorted');

  // Short column names: LDR and Certs headers (full name on hover), explained by a legend above the table
  const legendShorts = () => evaluate(`(() => { const l = document.getElementById('legend'); return l && l.offsetParent ? [...l.querySelectorAll('b')].map((b) => b.textContent + ' ' + b.nextSibling.textContent.trim()) : null; })()`);
  const headerText = (col) => evaluate(`(() => { const a = document.querySelector('th[data-col=${col}] abbr'); return a ? a.textContent + '|' + a.title : document.querySelector('th[data-col=${col}]').textContent; })()`);
  check(await headerText('total') === 'Certs|Certifications', 'the Certifications column is headed "Certs", with the full name on hover', await headerText('total'));
  check(await headerText('leader') === 'LDR|Leader', 'the Leader column is headed "LDR", with the full name on hover', await headerText('leader'));
  check(JSON.stringify(await legendShorts()) === JSON.stringify(['Certs Certifications']), 'legend above the table explains Certs (no LDR or BU for a handles-only list)', JSON.stringify(await legendShorts()));
  check(await evaluate(`document.getElementById('legend').compareDocumentPosition(document.querySelector('.table-box')) & Node.DOCUMENT_POSITION_FOLLOWING`) > 0, 'the legend sits above the table');

  // Page width follows the table: it widens just enough that no column is cut off (up to the screen),
  // never drops below 1120px, and every block lines up with the table box on both sides
  const layout = () => evaluate(`(() => {
    const box = document.querySelector('.table-box'), wrap = document.querySelector('.wrap').getBoundingClientRect();
    const edges = {};
    for (const sel of ['.title-row', '.hero', '.inputs', '.results-head', '.filters', '.table-box']) {
      const r = document.querySelector(sel).getBoundingClientRect(); edges[sel] = [Math.round(r.left), Math.round(r.right)];
    }
    return { view: document.documentElement.clientWidth, doc: document.documentElement.scrollWidth,
      wrapW: Math.round(wrap.width), gutL: Math.round(wrap.left), gutR: Math.round(document.documentElement.clientWidth - wrap.right),
      boxClient: box.clientWidth, boxScroll: box.scrollWidth, tableW: Math.round(document.querySelector('.table-box table').getBoundingClientRect().width), edges };
  })()`);
  const aligned = (l) => Object.values(l.edges).every(([a, b]) => Math.abs(a - l.edges['.table-box'][0]) <= 1 && Math.abs(b - l.edges['.table-box'][1]) <= 1);
  const atSize = async (width, height) => { await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }); await sleep(300); return layout(); };

  let lay = await atSize(1280, 900);
  check(lay.boxScroll <= lay.boxClient + 1, 'at 1280px wide no table column is cut off', `table needs ${lay.boxScroll}, box shows ${lay.boxClient}`);
  check(lay.wrapW >= 1120 && lay.wrapW <= lay.view - 32, 'at 1280px the page is at least 1120px and fits the screen with its gutters', JSON.stringify({ wrap: lay.wrapW, view: lay.view }));
  check(aligned(lay), 'at 1280px the title, input cards, results header and filters line up with the table', JSON.stringify(lay.edges));
  check(Math.abs(lay.gutL - lay.gutR) <= 1, 'at 1280px the page is centred', `${lay.gutL} / ${lay.gutR}`);

  lay = await atSize(1920, 1000);
  check(lay.boxScroll <= lay.boxClient + 1 && aligned(lay), 'at 1920px nothing is cut off and everything lines up with the table', JSON.stringify({ need: lay.boxScroll, shows: lay.boxClient }));
  check(lay.wrapW < lay.view - 32, 'at 1920px the page is only as wide as the table needs, not the full screen', `${lay.wrapW} of ${lay.view}`);
  check(Math.abs(lay.gutL - lay.gutR) <= 1, 'at 1920px the page is centred', `${lay.gutL} / ${lay.gutR}`);

  // With columns hidden the table needs less room: the page keeps its usual 1120px and the table fills it
  await atSize(1280, 900);
  await evaluate(`document.querySelector('#colPick summary').click()`);
  for (const k of ['role', 'relationship', 'agentblazer', 'details']) await evaluate(`document.querySelector('#colPick input[value=${k}]').click()`);
  await evaluate(`document.querySelector('#colPick summary').click()`);
  lay = await layout();
  check(lay.wrapW === 1120 && Math.abs(lay.tableW - lay.boxClient) <= 1 && aligned(lay), 'with 4 columns hidden the page stays 1120px, the table fills its box and everything lines up',
    JSON.stringify({ wrap: lay.wrapW, table: lay.tableW, box: lay.boxClient }));
  await evaluate(`document.getElementById('colShowAll').click()`);

  // A window narrower than the table needs: the page fits the window, the table scrolls inside its box, and blocks still line up
  lay = await atSize(1000, 800);
  check(lay.doc <= lay.view && lay.wrapW <= lay.view - 32, 'at 1000px the page fits the window with no sideways page scroll', JSON.stringify({ doc: lay.doc, view: lay.view, wrap: lay.wrapW }));
  check(lay.boxScroll > lay.boxClient && aligned(lay), 'at 1000px the table scrolls inside its box and the other blocks still line up', JSON.stringify(lay.edges));
  await send('Emulation.clearDeviceMetricsOverride');

  // Click headers
  const click = (key) => evaluate(`document.querySelector('th[data-sort=${key}] button').click()`);
  const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
  const nonBlank = (rs, f) => rs.filter((r) => num(r.total) !== null).map((r) => r[f]).filter((v) => v !== '–');
  const isSorted = (vals, cmp) => vals.every((v, i) => i === 0 || cmp(vals[i - 1], v) <= 0);

  await click('active');
  let t = await table(); let act = t.filter((r) => num(r.active) !== null).map((r) => num(r.active));
  check(isSorted(act, (a, b) => b - a), 'Active: highest first on first click');
  await click('active');
  t = await table(); act = t.filter((r) => num(r.active) !== null).map((r) => num(r.active));
  check(isSorted(act, (a, b) => a - b), 'Active: lowest first on second click');
  check(await evaluate(`document.querySelector('th[data-sort=active]').getAttribute('aria-sort')`) === 'ascending', 'Active header marked ascending');

  // Agentblazer column: every found person shows a level (with its year) or a dash
  const AB = /^(Champion|Innovator|Legend)( \d{4})?$/;
  const abFound = (rs) => rs.filter((r) => num(r.total) !== null);
  check(abFound(t).every((r) => r.agentblazer === '–' || AB.test(r.agentblazer)), 'Agentblazer cells show a level and year, or a dash',
    [...new Set(abFound(t).map((r) => r.agentblazer))].join(' | '));
  check(abFound(t).some((r) => AB.test(r.agentblazer)), 'some people in the real list have an Agentblazer status');
  // Sorting: first click puts the highest level first, people with no status after everyone with one
  const rank = (v) => ({ Champion: 1, Innovator: 2, Legend: 3 })[v.split(' ')[0]] ?? 0;
  await click('agentblazer');
  t = await table();
  check(await evaluate(`document.querySelector('th[data-sort=agentblazer]').getAttribute('aria-sort')`) === 'descending', 'Agentblazer header marked descending on first click');
  let abRanks = abFound(t).map((r) => rank(r.agentblazer));
  check(isSorted(abRanks.filter((v) => v > 0), (a, b) => b - a), 'Agentblazer: highest level first on first click', abRanks.join(','));
  check(abRanks.indexOf(0) === -1 || abRanks.slice(abRanks.indexOf(0)).every((v) => v === 0), 'Agentblazer: no status after everyone with one');
  await click('agentblazer');
  t = await table();
  abRanks = abFound(t).map((r) => rank(r.agentblazer));
  check(isSorted(abRanks.filter((v) => v > 0), (a, b) => a - b), 'Agentblazer: lowest level first on second click', abRanks.join(','));
  check(abRanks.indexOf(0) === -1 || abRanks.slice(abRanks.indexOf(0)).every((v) => v === 0), 'Agentblazer: no status still last when ascending');

  for (const key of ['employer', 'role', 'relationship']) {
    await click(key);
    t = await table();
    const vals = nonBlank(t, key);
    check(isSorted(vals, (a, b) => collator.compare(a, b)), `${key}: A to Z`);
    const firstBlank = t.findIndex((r) => num(r.total) !== null && r[key] === '–');
    const lastValue = t.map((r) => num(r.total) !== null && r[key] !== '–').lastIndexOf(true);
    check(firstBlank === -1 || firstBlank > lastValue, `${key}: blanks after values`);
    await click(key);
    t = await table();
    check(isSorted(nonBlank(t, key), (a, b) => collator.compare(b, a)), `${key}: Z to A`);
  }
  t = await table();
  const errIdx = t.map((r, i) => (num(r.total) === null ? i : -1)).filter((i) => i >= 0);
  check(errIdx.every((i, k) => i === t.length - errIdx.length + k), 'error rows stay at the bottom', `${errIdx.length} error rows`);

  // Dropdown filter
  const options = await evaluate(`[...document.getElementById('filterRelationship').options].map((o) => o.textContent)`);
  console.log('relationship options:', options.join(' | '));
  const partnerOpt = options.find((o) => o.startsWith('Partner ('));
  check(Boolean(partnerOpt), 'Relationship dropdown lists Partner with a count');
  const partnerCount = Number(partnerOpt?.match(/\((\d+)\)/)?.[1]);
  await evaluate(`(() => { const s = document.getElementById('filterRelationship'); s.value = 'Partner'; s.dispatchEvent(new Event('change')); })()`);
  t = await table();
  check(t.length === partnerCount && t.every((r) => r.relationship === 'Partner'), 'Relationship = Partner shows only partners', `${t.length} rows, option said ${partnerCount}`);
  let sm = await summary();
  const pTotal = t.reduce((n, r) => n + (num(r.total) ?? 0), 0);
  const pActive = t.reduce((n, r) => n + (num(r.active) ?? 0), 0);
  check(sm.includes(`${t.length} of ${N} shown`) && sm.includes(`${pTotal} certifications`) && sm.includes(`${pActive} active`), 'totals line follows the filter', sm);

  // CSV download matches the visible rows, in order
  await evaluate(`document.getElementById('downloadCsv').click()`);
  let csvFile;
  for (let i = 0; i < 50 && !csvFile; i++) { await sleep(200); csvFile = (await readdir(downloads)).find((f) => f.endsWith('.csv')); }
  check(Boolean(csvFile), 'CSV downloaded');
  if (csvFile) {
    const text = await readFile(path.join(downloads, csvFile), 'utf8');
    check(text.charCodeAt(0) === 0xfeff, 'CSV starts with a byte order mark');
    const lines = csvData(text).split('\r\n'); const header = lines[0].split(',');
    const body = lines.slice(1).map((l) => l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((c) => c.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"')));
    const col = (n) => header.indexOf(n);
    check(JSON.stringify(body.map((r) => r[col('Handle')])) === JSON.stringify(t.map((r) => r.handle)), 'CSV rows match the table rows, in order', `${body.length} CSV rows`);
    check(body.reduce((n, r) => n + Number(r[col('TotalCerts')] || 0), 0) === pTotal, 'CSV TotalCerts sum matches the totals line');
    check(body.reduce((n, r) => n + Number(r[col('ActiveCerts')] || 0), 0) === pActive, 'CSV ActiveCerts sum matches the totals line');
    // Short names: Certs in the CSV header, explained in a legend after one blank line
    check(header.includes('Certs') && !header.includes('Certifications'), 'CSV calls the certification list column Certs', header.join(','));
    check(/\r\n\r\nLegend\r\n/.test(text) && JSON.stringify(csvLegendRows(text)) === JSON.stringify(['Certs,Certifications']), 'CSV ends with a blank line and a legend explaining Certs', JSON.stringify(csvLegendRows(text)));
    // The CSV's Agentblazer column matches the table, row by row (a dash in the table is blank in the CSV)
    check(col('AgentblazerStatus') > -1 && JSON.stringify(body.map((r) => r[col('AgentblazerStatus')])) === JSON.stringify(t.map((r) => (r.agentblazer === '–' ? '' : r.agentblazer))),
      'CSV AgentblazerStatus column matches the table');
  }
  console.log('status after download:', await evaluate(`document.getElementById('status').textContent`));

  // Recent certs view: every certification earned by the people shown (filters apply), newest first, ten a page
  const recentState = () => evaluate(`(() => {
    const vis = (e) => Boolean(e) && e.offsetParent !== null, b = document.getElementById('viewToggle');
    return { toggle: b?.textContent.trim(), pressed: b?.getAttribute('aria-pressed'),
      recentShown: vis(document.getElementById('recentBox')), mainShown: vis(document.querySelector('.table-box:not(#recentBox)')), pickerShown: vis(document.getElementById('colPick')),
      rows: [...document.querySelectorAll('#recentBody tr[data-earned]')].map((tr) => ({ handle: tr.dataset.handle, earned: tr.dataset.earned,
        cert: tr.querySelector('td[data-col=cert]')?.textContent, when: tr.querySelector('td[data-col=earned]')?.textContent })),
      pager: document.getElementById('recentPager')?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
      newer: document.getElementById('recentNewer')?.disabled, older: document.getElementById('recentOlder')?.disabled };
  })()`);
  const day = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  const newestFirst = (rs) => rs.every((r, i) => i === 0 || day(rs[i - 1].earned) >= day(r.earned));
  await evaluate(`document.getElementById('viewToggle').click()`);
  let rv = await recentState();
  check(rv.recentShown && !rv.mainShown && !rv.pickerShown, 'Recent certs: the button swaps the table for the recent certs list (and hides the Columns picker)', JSON.stringify({ recent: rv.recentShown, main: rv.mainShown, picker: rv.pickerShown }));
  check(rv.pressed === 'true' && rv.toggle === 'All results', 'Recent certs: the button is pressed and now reads "All results"', `${rv.pressed} / ${rv.toggle}`);
  const totalRecent = Number((rv.pager.match(/of (\d+)$/) || [])[1]);
  check(rv.rows.length === Math.min(10, totalRecent) && newestFirst(rv.rows), 'Recent certs: first page shows the ten most recent, newest first', `${rv.rows.length} rows, ${rv.rows.map((r) => r.earned).join(' ')}`);
  check(/^Page 1 of \d+ · 1–\d+ of \d+$/.test(rv.pager) && rv.newer === true, 'Recent certs: page 1 of N, with "Newer" disabled', rv.pager);
  check(rv.rows.every((r) => r.cert && /\d{4}/.test(r.when)), 'Recent certs: each row names the certification and the date earned', JSON.stringify(rv.rows[0]));
  // Page through to the end: order carries on across pages, and "Older" stops at the last page
  let lastOfPage = rv.rows[rv.rows.length - 1], ordered = true, pagesSeen = 1;
  while (!rv.older && pagesSeen < 100) {
    await evaluate(`document.getElementById('recentOlder').click()`);
    rv = await recentState(); pagesSeen++;
    if (!newestFirst([lastOfPage, ...rv.rows])) ordered = false;
    lastOfPage = rv.rows[rv.rows.length - 1];
  }
  check(ordered && pagesSeen === Math.ceil(totalRecent / 10) && rv.older === true && rv.newer === false, 'Recent certs: paging carries the newest-first order through to the last page', `${pagesSeen} pages for ${totalRecent} certs; ${rv.pager}`);
  // The CSV in this view is the whole recent list (every page), newest first
  for (const f of await readdir(downloads)) if (f.endsWith('.csv')) await rm(path.join(downloads, f));
  await evaluate(`document.getElementById('downloadCsv').click()`);
  let recentCsvFile;
  for (let i = 0; i < 50 && !recentCsvFile; i++) { await sleep(200); recentCsvFile = (await readdir(downloads)).find((f) => f.endsWith('.csv')); }
  if (recentCsvFile) {
    const [rh, ...rb] = parseCsv(csvData(await readFile(path.join(downloads, recentCsvFile), 'utf8')));
    check(rh.join(',') === 'Handle,Name,Certification,DateEarned,Status' && rb.length === totalRecent && newestFirst(rb.map((l) => ({ earned: l[3] }))),
      'Recent certs: the CSV lists every recent cert (all pages), newest first', `${rh.join(',')} / ${rb.length} rows of ${totalRecent}`);
  } else check(false, 'Recent certs: CSV downloaded');
  // Phone width in this view: no sideways page scroll
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 800, deviceScaleFactor: 2, mobile: true });
  await sleep(300);
  const rw = await evaluate(`({ doc: document.documentElement.scrollWidth, view: window.innerWidth })`);
  check(rw.doc <= rw.view, 'Recent certs: no sideways page scroll at 390px wide', JSON.stringify(rw));
  await send('Emulation.clearDeviceMetricsOverride');
  // Back to the usual results
  await evaluate(`document.getElementById('viewToggle').click()`);
  rv = await recentState();
  check(!rv.recentShown && rv.mainShown && rv.pickerShown && rv.pressed === 'false' && rv.toggle === 'Recent certs', 'Recent certs: pressing again brings back the usual results', JSON.stringify({ recent: rv.recentShown, main: rv.mainShown, label: rv.toggle }));

  // Search box on top of the dropdown
  await evaluate(`(() => { const i = document.getElementById('filterText'); i.value = 'architect'; i.dispatchEvent(new Event('input')); })()`);
  t = await table();
  check(t.every((r) => r.message || (r.relationship === 'Partner' && /architect/i.test(JSON.stringify(r)))), 'search + dropdown both apply', `${t.length} rows`);

  // A search that matches nothing
  await evaluate(`(() => { const i = document.getElementById('filterText'); i.value = 'zzzz-nothing'; i.dispatchEvent(new Event('input')); })()`);
  t = await table();
  check(t.length === 1 && t[0].message?.startsWith('No results match the filters'), 'no-match message shown');

  // Clear filters
  await evaluate(`document.getElementById('clearFilters').click()`);
  t = await table(); sm = await summary();
  check(t.length === N && !sm.includes('shown'), `Clear filters shows all ${N} again`, sm);
  check(await evaluate(`document.getElementById('filterRelationship').value === '' && document.getElementById('filterText').value === ''`), 'filter controls reset');

  // Cert filter: the picker lists every cert with how many people hold it, most held first
  const pickerOpen = () => evaluate(`document.getElementById('certPick').open`);
  const openPicker = async () => { if (!(await pickerOpen())) await evaluate(`document.querySelector('#certPick summary').click()`); };
  const certOpts = () => evaluate(`[...document.querySelectorAll('#certList li')].filter((li) => li.querySelector('input')).map((li) => ({
    title: li.querySelector('input').value, count: Number(li.textContent.match(/(\\d+) (person|people)/)?.[1]), checked: li.querySelector('input').checked, hidden: li.hidden }))`);
  const tick = (title) => evaluate(`[...document.querySelectorAll('#certList input[type=checkbox]')].find((c) => c.value === ${JSON.stringify(title)}).click()`);
  const setMode = (mode) => evaluate(`(() => { const r = document.querySelector('input[name=certMode][value=${mode}]'); r.click(); })()`);
  const sumOf = (rs, k) => rs.reduce((n, r) => n + (num(r[k]) ?? 0), 0);
  await openPicker();
  check(await pickerOpen(), 'cert picker opens');
  const opts = await certOpts();
  console.log(`cert picker: ${opts.length} certifications, most held: ${opts[0]?.title} (${opts[0]?.count})`);
  check(opts.length > 0 && opts.every((o) => Number.isInteger(o.count) && o.count > 0), 'every cert in the picker shows a count of people');
  check(opts.every((o, i) => i === 0 || opts[i - 1].count >= o.count), 'picker lists the most-held certs first');

  // Choosing the most-held cert shows exactly the people who hold it
  const first = opts[0], second = opts[1];
  await tick(first.title);
  t = await table();
  check(t.length === first.count, 'choosing a cert shows as many rows as its count', `${t.length} rows, count said ${first.count}`);
  check(t.every((r) => r.details.includes(first.title)), 'every row shown holds the chosen cert');
  sm = await summary();
  check(sm.includes(`${t.length} of ${N} shown`) && sm.includes(`${sumOf(t, 'total')} certifications`) && sm.includes(`${sumOf(t, 'active')} active`), 'totals line follows the cert filter', sm);

  // The CSV covers the same rows, and the status message mentions the cert filter
  // The download reuses the same file name, so remove the earlier one first
  for (const f of await readdir(downloads)) if (f.endsWith('.csv')) await rm(path.join(downloads, f));
  await evaluate(`document.getElementById('downloadCsv').click()`);
  let certCsv;
  for (let i = 0; i < 50 && !certCsv; i++) { await sleep(200); certCsv = (await readdir(downloads)).find((f) => f.endsWith('.csv')); }
  check(Boolean(certCsv), 'CSV downloaded with a cert filter on');
  if (certCsv) {
    const text = await readFile(path.join(downloads, certCsv), 'utf8');
    const lines = csvData(text).split('\r\n').filter(Boolean);
    check(lines.length - 1 === t.length, 'CSV has one row per row shown', `${lines.length - 1} CSV rows, ${t.length} shown`);
  }
  check(/certification/i.test(await evaluate(`document.getElementById('status').textContent`)), 'download message mentions the cert filter');

  // A second cert: All mode shows a subset of Any mode, and each row holds both
  await tick(second.title);
  const anyRows = (await table()).filter((r) => !r.message).map((r) => r.handle);
  check(anyRows.length >= first.count, 'Any mode with two certs shows at least the first cert\'s holders', `${anyRows.length} rows`);
  await setMode('all');
  t = (await table()).filter((r) => !r.message);
  check(t.every((r) => anyRows.includes(r.handle)), 'All mode shows a subset of Any mode', `${t.length} of ${anyRows.length}`);
  check(t.every((r) => r.details.includes(first.title) && r.details.includes(second.title)), 'All mode rows hold both certs');

  // Active only never shows more rows than the same filter without it
  const allCount = t.length;
  await evaluate(`document.getElementById('certActiveOnly').click()`);
  t = (await table()).filter((r) => !r.message);
  check(t.length <= allCount, 'Active only shows no more rows than without it', `${t.length} vs ${allCount}`);
  await evaluate(`document.getElementById('certActiveOnly').click()`);
  await setMode('any');

  // The chosen certs show as tags, and clicking a tag removes that cert
  let chips = await evaluate(`[...document.querySelectorAll('#certChips .chip')].map((c) => c.textContent.trim())`);
  check(chips.length === 2 && chips.includes(first.title) && chips.includes(second.title), 'a tag for each chosen cert', chips.join(' | '));
  await evaluate(`document.querySelector('#certChips .chip').click()`);
  chips = await evaluate(`[...document.querySelectorAll('#certChips .chip')].map((c) => c.textContent.trim())`);
  check(chips.length === 1, 'clicking a tag removes that cert', chips.join(' | '));

  // Searching inside the picker narrows the list, and a search with no match says so
  await openPicker();
  await evaluate(`(() => { const i = document.getElementById('certSearch'); i.value = 'zzzz-no-such-cert'; i.dispatchEvent(new Event('input')); })()`);
  check((await certOpts()).every((o) => o.hidden), 'a search with no match hides every cert');
  check(await evaluate(`[...document.querySelectorAll('#certList li')].some((li) => !li.hidden && /no certifications match/i.test(li.textContent))`), 'a search with no match says so');
  const word = first.title.split(' ').pop().toUpperCase();
  await evaluate(`(() => { const i = document.getElementById('certSearch'); i.value = ${JSON.stringify(word)}; i.dispatchEvent(new Event('input')); })()`);
  check((await certOpts()).some((o) => o.title === first.title && !o.hidden), 'picker search ignores case', word);

  // Escape and a click outside both close the panel
  await evaluate(`document.getElementById('certSearch').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  check(!(await pickerOpen()), 'Escape closes the picker');
  await openPicker();
  await evaluate(`document.querySelector('header h1').click()`);
  check(!(await pickerOpen()), 'a click outside closes the picker');

  // Clear filters also resets the cert picker
  await evaluate(`document.getElementById('clearFilters').click()`);
  t = await table(); sm = await summary();
  check(t.length === N && !sm.includes('shown'), `Clear filters shows all ${N} again after a cert filter`, sm);
  check(await evaluate(`![...document.querySelectorAll('#certList input[type=checkbox]')].some((c) => c.checked) && document.getElementById('certChips').hidden && !document.getElementById('certActiveOnly').checked && document.querySelector('input[name=certMode]:checked').value === 'any'`), 'cert picker reset by Clear filters');

  // Maintenance due line on the real data
  t = await table();
  const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
  const dueDays = (text) => {
    const m = text.match(/^Next maintenance due (\w{3} \d{1,2}, \d{4}) \((today|tomorrow|in (\d+) days)\)( · \d+ certifications)?$/);
    if (!m) return null;
    const stated = m[2] === 'today' ? 0 : m[2] === 'tomorrow' ? 1 : Number(m[3]);
    const fromDate = Math.round((new Date(m[1] + ' 00:00') - startOfToday) / 86400000);
    return { stated, fromDate };
  };
  const withPill = t.filter((r) => r.pills.includes('Maintenance Due'));
  const withDue = t.filter((r) => r.due);
  console.log(`maintenance: ${withPill.length} people with Maintenance Due certs, ${withDue.length} due lines, ${withDue.filter((r) => r.dueSoon).length} due within 7 days`);
  check(withPill.length > 0, 'real data has people with Maintenance Due certifications');
  check(JSON.stringify(withPill.map((r) => r.handle)) === JSON.stringify(withDue.map((r) => r.handle)), 'a due line appears exactly for people with a Maintenance Due certification');
  const parsed = withDue.map((r) => ({ r, d: dueDays(r.due) }));
  check(parsed.every((p) => p.d), 'every due line reads correctly', parsed.filter((p) => !p.d).map((p) => p.r.due).join(' / '));
  check(parsed.every((p) => !p.d || p.d.stated === p.d.fromDate), 'days in each due line match its date');
  check(parsed.every((p) => !p.d || p.d.stated >= 0), 'no due line shows a past date');
  check(parsed.every((p) => !p.d || p.r.dueSoon === (p.d.stated < 7)), 'bold red exactly when due in under 7 days');

  // A faked person, to see the under-7-days style and a lapsed certification in the real page
  const ymd = (offset) => { const d = new Date(); d.setDate(d.getDate() + offset); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
  const fakeCert = (title, status, due) => ({ title, status, expired: false, dateCompleted: '2024-1-1', maintenanceDueDate: due });
  fakeReplies.set('duesoon-test', {
    handle: 'duesoon-test', name: 'Due Soon Test', employer: 'Test Co', role: 'Developer', relationship: 'Partner',
    certs: [fakeCert('Platform Developer', 'Maintenance Due', ymd(3)), fakeCert('Platform Administrator', 'Maintenance Due', ymd(-2)), fakeCert('Data Architect', 'Active', ymd(90))],
    agentblazer: { title: 'Innovator', level: 2, edition: '2026', completedAt: '2026-06-09T23:03:33+00:00' },
  });
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/api/profile?handle=duesoon-test*' }] });
  await evaluate(`(() => { document.getElementById('handleInput').value = 'duesoon-test'; document.getElementById('singleForm').requestSubmit(); })()`);
  for (let i = 0; i < 50; i++) { await sleep(100); if ((await table())[0]?.handle === 'duesoon-test') break; }
  await send('Fetch.disable');
  const fake = (await table())[0];
  check(fake?.handle === 'duesoon-test', 'faked lookup shown');
  check(fake?.due === dueText3(), 'due line for a cert due in 3 days', fake?.due);
  check(fake?.dueSoon, 'that due line is marked due-soon');
  const style = await evaluate(`(() => { const s = getComputedStyle(document.querySelector('#tbody .due')); return { weight: s.fontWeight, color: s.color, bad: getComputedStyle(document.documentElement).getPropertyValue('--bad').trim() }; })()`);
  check(Number(style.weight) >= 700, 'due-soon line is bold', style.weight);
  check(cssColor(style.color) === cssColor(style.bad), 'due-soon line is red (the --bad colour)', `${style.color} vs ${style.bad}`);
  check(JSON.stringify(fake?.pills) === JSON.stringify(['Maintenance Due', 'Expired', 'Active']), 'the lapsed certification shows as Expired', JSON.stringify(fake?.pills));
  check(fake?.total === '3' && fake?.active === '2', 'the lapsed certification is not counted as active', `${fake?.total} total, ${fake?.active} active`);
  check(/maintenance was due /.test(fake?.details ?? ''), 'the lapsed certification says when maintenance was due');
  // The faked person's Agentblazer status, with the date it was earned on hover
  check(fake?.agentblazer === 'Innovator 2026' && fake?.agentblazerTitle === 'Earned Jun 9, 2026', 'Agentblazer cell shows "Innovator 2026", earned date on hover',
    `${fake?.agentblazer} / ${fake?.agentblazerTitle}`);
  await evaluate(`document.querySelector('#tbody details').open = true`);
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await evaluate(`document.querySelector('.results-head').scrollIntoView()`);
  await sleep(200);
  await send('Page.captureScreenshot', { format: 'png' }).then(async (r) => {
    await (await import('node:fs/promises')).writeFile(path.join(workDir, 'due-soon.png'), Buffer.from(r.data, 'base64'));
  });

  // Phone width: the page itself must not scroll sideways
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 800, deviceScaleFactor: 2, mobile: true });
  await sleep(300);
  const widths = await evaluate(`({ doc: document.documentElement.scrollWidth, view: window.innerWidth })`);
  check(widths.doc <= widths.view, 'no sideways page scroll at 390px wide', JSON.stringify(widths));
  // The cert picker panel must fit on a phone screen too
  await evaluate(`document.querySelector('#certPick summary').click()`);
  await sleep(200);
  const panel = await evaluate(`(() => { const r = document.querySelector('#certPick .certpanel').getBoundingClientRect(); return { left: r.left, right: r.right, view: window.innerWidth, doc: document.documentElement.scrollWidth }; })()`);
  check(panel.doc <= panel.view && panel.left >= 0 && panel.right <= panel.view, 'cert picker fits at 390px wide with no sideways scroll', JSON.stringify(panel));
  await evaluate(`document.querySelector('#certPick summary').click()`);
  await send('Page.captureScreenshot', { format: 'png' }).then(async (r) => {
    await (await import('node:fs/promises')).writeFile(path.join(workDir, 'phone.png'), Buffer.from(r.data, 'base64'));
  });
  await send('Emulation.clearDeviceMetricsOverride');
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await evaluate(`(() => { const s = document.getElementById('filterRelationship'); s.value = 'Partner'; s.dispatchEvent(new Event('change')); })()`);
  await send('Page.captureScreenshot', { format: 'png' }).then(async (r) => {
    await (await import('node:fs/promises')).writeFile(path.join(workDir, 'desktop.png'), Buffer.from(r.data, 'base64'));
  });

  // Light/dark toggle. Each reload records data-theme as soon as <body> exists: only the inline <head>
  // script can have set it by then, so a saved dark choice is in place before the first paint (no light flash)
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `new MutationObserver((_, o) => { if (document.body) { window.__themeAtBody = document.documentElement.dataset.theme ?? null; o.disconnect(); } }).observe(document, { childList: true, subtree: true });` });
  const reload = async () => {
    await send('Page.reload'); await sleep(300);
    for (let i = 0; i < 50 && (await evaluate('document.readyState')) !== 'complete'; i++) await sleep(100);
  };
  const theme = () => evaluate(`(() => { const b = document.getElementById('themeToggle'); return {
    exists: Boolean(b), text: b ? b.textContent.trim() : '', pressed: b?.getAttribute('aria-pressed'),
    icons: b ? [...b.querySelectorAll('svg')].filter((s) => getComputedStyle(s).display !== 'none').map((s) => s.id) : [],
    attr: document.documentElement.dataset.theme ?? null, atBody: window.__themeAtBody ?? null,
    bg: getComputedStyle(document.body).backgroundColor }; })()`);
  const LIGHT_BG = '#ffffff', DARK_BG = '#081327';
  const setDevice = (value) => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] });

  // On a light device with nothing saved: the page is light and the button offers dark mode
  await setDevice('light');
  await evaluate(`localStorage.removeItem('theme')`);
  await reload();
  let th = await theme();
  check(th.exists, 'theme toggle is on the page');
  check(th.text === 'Dark mode' && th.pressed === 'false', 'on a light device the toggle offers "Dark mode" and is not pressed', JSON.stringify(th));
  check(cssColor(th.bg) === cssColor(LIGHT_BG), 'page starts light on a light device', th.bg);
  // The icon matches the label: a moon next to "Dark mode", a sun next to "Light mode"
  check(JSON.stringify(th.icons) === '["themeMoon"]', 'on a light page the toggle shows only the moon icon', JSON.stringify(th.icons));

  // Clicking switches to dark: attribute set, dark background, button now offers light mode
  await evaluate(`document.getElementById('themeToggle').click()`);
  await sleep(100);
  th = await theme();
  check(th.attr === 'dark' && cssColor(th.bg) === cssColor(DARK_BG), 'clicking the toggle switches the page to dark', JSON.stringify(th));
  check(th.text === 'Light mode' && th.pressed === 'true', 'after switching to dark the toggle offers "Light mode" and is pressed', JSON.stringify(th));
  check(JSON.stringify(th.icons) === '["themeSun"]', 'on a dark page the toggle shows only the sun icon', JSON.stringify(th.icons));

  // The choice survives a reload and is applied before the page body is drawn
  await reload();
  th = await theme();
  check(th.attr === 'dark' && cssColor(th.bg) === cssColor(DARK_BG), 'dark choice is remembered after a reload', JSON.stringify(th));
  check(th.atBody === 'dark', 'saved dark theme is applied before the page body is drawn (no light flash)', String(th.atBody));

  // Clicking again goes back to light, and that is remembered too
  await evaluate(`document.getElementById('themeToggle').click()`);
  await reload();
  th = await theme();
  check(th.attr === 'light' && cssColor(th.bg) === cssColor(LIGHT_BG) && th.text === 'Dark mode', 'clicking again switches back to light, remembered after a reload', JSON.stringify(th));

  // A saved light choice wins over a dark device
  await setDevice('dark');
  await reload();
  th = await theme();
  check(cssColor(th.bg) === cssColor(LIGHT_BG), 'a saved light choice wins over a dark device', th.bg);

  // On a dark device with nothing saved: the page is dark and the button offers light mode
  await evaluate(`localStorage.removeItem('theme')`);
  await reload();
  th = await theme();
  check(cssColor(th.bg) === cssColor(DARK_BG) && th.text === 'Light mode' && th.pressed === 'true', 'on a dark device with nothing saved the page is dark and the toggle offers "Light mode"', JSON.stringify(th));

  // At phone width the toggle sits on the title row and the page still doesn't scroll sideways
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 800, deviceScaleFactor: 2, mobile: true });
  await sleep(300);
  const tg = await evaluate(`(() => { const b = document.getElementById('themeToggle').getBoundingClientRect(), h = document.querySelector('header h1').getBoundingClientRect();
    return { right: b.right, view: window.innerWidth, doc: document.documentElement.scrollWidth, sameRow: b.top < h.bottom && b.bottom > h.top }; })()`);
  check(tg.doc <= tg.view && tg.right <= tg.view && tg.sameRow, 'theme toggle fits on the title row at 390px wide with no sideways scroll', JSON.stringify(tg));
  await send('Page.captureScreenshot', { format: 'png' }).then(async (r) => {
    await (await import('node:fs/promises')).writeFile(path.join(workDir, 'phone-dark.png'), Buffer.from(r.data, 'base64'));
  });
  await send('Emulation.clearDeviceMetricsOverride');
  await send('Emulation.setEmulatedMedia', { features: [] });
  await evaluate(`localStorage.removeItem('theme')`);

  // Placeholder text uses the --muted colour rather than the browser's grey, which fell short of 4.5:1 contrast.
  // The handle box is white in both themes and sets its own --muted, so compare against the input's value, not the page's
  const ph = await evaluate(`(() => ({ color: getComputedStyle(document.getElementById('handleInput'), '::placeholder').color,
    muted: getComputedStyle(document.getElementById('handleInput')).getPropertyValue('--muted').trim() }))()`);
  check(cssColor(ph.color) === cssColor(ph.muted), 'input placeholder uses the --muted text colour', `${ph.color} vs ${ph.muted}`);

  // Choosing columns. Records data-hide-cols as soon as <body> exists, like the theme check above,
  // so a saved choice is shown to apply before the table header is drawn
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `new MutationObserver((_, o) => { if (document.body) { window.__colsAtBody = document.documentElement.dataset.hideCols ?? null; o.disconnect(); } }).observe(document, { childList: true, subtree: true });` });
  await evaluate(`localStorage.removeItem('hiddenColumns')`);
  await reload();
  // A row to look at: the faked person from the maintenance section
  const showFake = async () => {
    await send('Fetch.enable', { patterns: [{ urlPattern: '*/api/profile?handle=duesoon-test*' }] });
    await evaluate(`(() => { document.getElementById('handleInput').value = 'duesoon-test'; document.getElementById('singleForm').requestSubmit(); })()`);
    for (let i = 0; i < 50; i++) { await sleep(100); if ((await table())[0]?.handle === 'duesoon-test') break; }
    await send('Fetch.disable');
  };
  await showFake();
  const cols = () => evaluate(`(() => {
    const shown = (el) => el && getComputedStyle(el).display !== 'none';
    const pick = document.getElementById('colPick');
    const boxes = pick ? [...pick.querySelectorAll('input[type=checkbox]')] : [];
    return {
      exists: Boolean(pick), label: pick ? pick.querySelector('summary').textContent.replace(/\\s+/g, ' ').trim() : '',
      boxes: boxes.map((b) => ({ value: b.value, checked: b.checked, disabled: b.disabled })),
      headers: [...document.querySelectorAll('#mainBox thead th')].filter(shown).map((th) => th.dataset.col),
      cells: [...document.querySelectorAll('#tbody tr:first-child td')].filter(shown).map((td) => td.dataset.col),
      attr: document.documentElement.dataset.hideCols ?? null, atBody: window.__colsAtBody ?? null,
      saved: localStorage.getItem('hiddenColumns') };
  })()`);
  const ALL_COLS = ['name', 'employer', 'role', 'relationship', 'total', 'active', 'agentblazer', 'details'];
  // A real click focuses the box first; a script's .click() doesn't, so do both
  const tickCol = (key) => evaluate(`(() => { const b = document.querySelector('#colPick input[value=${key}]'); b.focus(); b.click(); })()`);
  const openCols = async () => { if (!(await evaluate(`document.getElementById('colPick').open`))) await evaluate(`document.querySelector('#colPick summary').click()`); await sleep(100); };

  let c = await cols();
  check(c.exists && /Columns\s*All/.test(c.label), 'Columns picker is in the results header and reads "All"', c.label);
  check(c.boxes.length === 8 && c.boxes.every((b) => b.checked), 'Columns picker has a ticked box for each of the 8 columns', JSON.stringify(c.boxes.map((b) => b.value)));
  check(c.boxes.find((b) => b.value === 'name')?.disabled && c.boxes.filter((b) => b.disabled).length === 1, 'only the Trailblazer box is locked on');
  check(JSON.stringify(c.headers) === JSON.stringify(ALL_COLS) && JSON.stringify(c.cells) === JSON.stringify(ALL_COLS), 'all 8 columns show by default', JSON.stringify(c.headers));

  // Untick Employer: its header and cells go, everything else stays, focus stays on the box
  await openCols();
  await tickCol('employer');
  c = await cols();
  const noEmployer = ALL_COLS.filter((k) => k !== 'employer');
  check(JSON.stringify(c.headers) === JSON.stringify(noEmployer) && JSON.stringify(c.cells) === JSON.stringify(noEmployer), 'unticking Employer hides its header and cells only', JSON.stringify(c.cells));
  check(/Columns\s*7 of 8/.test(c.label), 'Columns picker then reads "7 of 8"', c.label);
  check(await evaluate(`document.activeElement?.value === 'employer'`), 'focus stays on the box after unticking');
  check(c.saved === '["employer"]', 'the choice is saved in this browser', c.saved);

  // The CSV still has every column, Employer included, with the value from the hidden cell
  for (const f of await readdir(downloads)) if (f.endsWith('.csv')) await rm(path.join(downloads, f));
  await evaluate(`document.getElementById('downloadCsv').click()`);
  let colCsv;
  for (let i = 0; i < 50 && !colCsv; i++) { await sleep(200); colCsv = (await readdir(downloads)).find((f) => f.endsWith('.csv')); }
  if (colCsv) {
    const [hdr, row1] = csvData(await readFile(path.join(downloads, colCsv), 'utf8')).split('\r\n').map((l) => l.split(','));
    check(row1?.[hdr.indexOf('Employer')] === 'Test Co', 'CSV keeps the hidden Employer column, with its value', `${hdr.join(',')} / ${row1?.join(',')}`);
  } else check(false, 'CSV downloaded with a column hidden');

  // Escape closes the picker and returns focus to it
  await evaluate(`document.getElementById('colPick').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  check(!(await evaluate(`document.getElementById('colPick').open`)), 'Escape closes the Columns picker');

  // After a reload the choice is still applied, and was in place before <body> was drawn
  await reload();
  c = await cols();
  check(c.atBody === 'employer' && !c.headers.includes('employer'), 'hidden Employer stays hidden after a reload, applied before the page is drawn', `${c.atBody} / ${JSON.stringify(c.headers)}`);
  check(c.boxes.find((b) => b.value === 'employer')?.checked === false, 'the Employer box is still unticked after a reload');

  // Hide more, then "Show all columns" brings every column back and forgets the choice
  await showFake();
  await openCols();
  for (const k of ['role', 'details']) await tickCol(k);
  c = await cols();
  check(JSON.stringify(c.cells) === JSON.stringify(['name', 'relationship', 'total', 'active', 'agentblazer']) && /5 of 8/.test(c.label), 'hiding three columns leaves five', JSON.stringify(c.cells));
  await evaluate(`document.getElementById('colShowAll').click()`);
  c = await cols();
  check(JSON.stringify(c.cells) === JSON.stringify(ALL_COLS) && /Columns\s*All/.test(c.label) && c.boxes.every((b) => b.checked), '"Show all columns" brings every column back', JSON.stringify(c.cells));
  check(!c.attr && (c.saved === null || c.saved === '[]'), '"Show all columns" clears the saved choice', String(c.saved));

  // Phone width: the open picker fits on screen and the page doesn't scroll sideways
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 800, deviceScaleFactor: 2, mobile: true });
  await sleep(300);
  await openCols();
  const cp = await evaluate(`(() => { const r = document.querySelector('#colPick .certpanel').getBoundingClientRect(); return { left: r.left, right: r.right, view: window.innerWidth, doc: document.documentElement.scrollWidth }; })()`);
  check(cp.doc <= cp.view && cp.left >= 0 && cp.right <= cp.view, 'Columns picker fits at 390px wide with no sideways scroll', JSON.stringify(cp));
  await send('Page.captureScreenshot', { format: 'png' }).then(async (r) => {
    await (await import('node:fs/promises')).writeFile(path.join(workDir, 'phone-columns.png'), Buffer.from(r.data, 'base64'));
  });
  await send('Emulation.clearDeviceMetricsOverride');
  await evaluate(`localStorage.removeItem('hiddenColumns')`);

  // Excel upload: Name, profileId, Leader, BU, email. Only profileId is looked up; Leader, BU and email
  // are shown and exported; Name is only used when Trailhead has none. The file is built like Excel saves it.
  const dropFile = async (name, bytes, type) => {
    await evaluate(`(() => { const b = Uint8Array.from(atob(${JSON.stringify(Buffer.from(bytes).toString('base64'))}), (c) => c.charCodeAt(0));
      const dt = new DataTransfer(); dt.items.add(new File([b], ${JSON.stringify(name)}, { type: ${JSON.stringify(type)} }));
      document.getElementById('drop').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); })()`);
    const start = Date.now();
    while (Date.now() - start < 60000) {
      await sleep(500);
      const rs = await table();
      if (rs.length && !rs.some((r) => r.details === 'Checking') && (await evaluate(`document.getElementById('stopBtn').hidden`))) return rs;
    }
    return table();
  };
  const shown = (sel) => evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return Boolean(e) && e.offsetParent !== null; })()`);
  await reload();
  let xr = await dropFile('people.xlsx', buildXlsx([{ name: 'People', rows: PEOPLE }]), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const byHandle = (h) => xr.find((r) => r.handle === h);
  check(xr.length === 7, 'Excel upload: all 7 people from the sheet are listed', `${xr.length} rows: ${xr.map((r) => r.handle).join(', ')}`);
  for (const [, id, leader, bu, email] of PEOPLE.slice(1)) {
    const h = id.replace(/^.*\//, ''), r = byHandle(h);
    check(r && r.leader === (leader || '–') && r.bu === (bu || '–') && r.email === (email || '–'), `Excel upload: ${h} shows the file's Leader, BU and email`, JSON.stringify(r && [r.leader, r.bu, r.email]));
  }
  check(byHandle('mratkiewicz')?.name === 'Martin Ratkiewicz', 'Excel upload: the name comes from Trailhead, not the file', byHandle('mratkiewicz')?.name);
  // Any failed lookup counts (not found, or Trailhead busy): the point is the Name fallback, not the error text
  check(byHandle('nosuchhandle-xyz123')?.name === 'Pat Example' && byHandle('nosuchhandle-xyz123')?.total === '–',
    'Excel upload: a row whose lookup fails shows the Name from the file', JSON.stringify(byHandle('nosuchhandle-xyz123')));
  const throttled = xr.filter((r) => /HTTP 429/.test(r.details));
  if (throttled.length) console.log(`note: Trailhead rate-limited ${throttled.length} of ${xr.length} Excel-upload lookups (HTTP 429): ${throttled.map((r) => r.handle).join(', ')}`);
  check(await shown('th[data-col=leader]') && await shown('th[data-col=bu]') && await shown('th[data-col=email]'), 'Excel upload: Leader, BU and Email columns are shown');
  // The reload above closed the Filter panel; open it so the dropdowns can be seen
  await evaluate(`document.getElementById('filters').classList.contains('open') || document.getElementById('filterToggle').click()`);
  check(await shown('#filterLeader') && await shown('#filterBU'), 'Excel upload: Leader and BU filter dropdowns are shown');
  // Boxes inside a closed picker are never visible, so open it to look
  const pickerLists = (keys) => evaluate(`(() => { const p = document.getElementById('colPick'); p.open = true;
    const vis = ${JSON.stringify(keys)}.map((k) => p.querySelector('input[value=' + k + ']')?.closest('li')?.offsetParent != null); p.open = false; return vis; })()`);
  check((await pickerLists(['leader', 'bu', 'email'])).every(Boolean), 'Excel upload: the Columns picker lists Leader, BU and Email');
  // The legend follows the columns on show: LDR and BU appear with list data, and a hidden column drops out
  check(JSON.stringify(await legendShorts()) === JSON.stringify(['LDR Leader', 'BU Business Unit', 'Certs Certifications']), 'Excel upload: legend explains LDR, BU and Certs', JSON.stringify(await legendShorts()));
  await evaluate(`(() => { const p = document.getElementById('colPick'); p.open = true; p.querySelector('input[value=total]').click(); p.open = false; })()`);
  check(JSON.stringify(await legendShorts()) === JSON.stringify(['LDR Leader', 'BU Business Unit']), 'hiding the Certs column takes it out of the legend', JSON.stringify(await legendShorts()));
  await evaluate(`document.getElementById('colShowAll').click()`);

  // Filter by Leader, then by BU
  const pickFilter = (id, value) => evaluate(`(() => { const s = document.getElementById(${JSON.stringify(id)}); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change')); })()`);
  await pickFilter('filterLeader', 'Sam Chen');
  let fr = (await table()).map((r) => r.handle).sort();
  check(JSON.stringify(fr) === JSON.stringify(['melissashepard', 'svadd', 'yumiibrahimzade']), 'Leader filter shows only that leader\'s people', fr.join(', '));
  await pickFilter('filterLeader', '');
  await pickFilter('filterBU', 'Data & AI');
  fr = (await table()).map((r) => r.handle).sort();
  check(JSON.stringify(fr) === JSON.stringify(['melissashepard', 'mhumpolec', 'yumiibrahimzade']), 'BU filter shows only that business unit', fr.join(', '));
  // Recent certs follows the filter, and shows LDR and BU for a list that has them
  await evaluate(`document.getElementById('viewToggle').click()`);
  const fv = await recentState();
  const fvHandles = [...new Set(fv.rows.map((r) => r.handle))].sort();
  check(fv.rows.length > 0 && fvHandles.every((h) => ['melissashepard', 'mhumpolec', 'yumiibrahimzade'].includes(h)), 'Recent certs follows the BU filter', fvHandles.join(', '));
  check(await shown('#recentBox th[data-col=leader]') && await shown('#recentBox th[data-col=bu]'), 'Recent certs shows LDR and BU for an uploaded list');
  await evaluate(`document.getElementById('viewToggle').click()`);
  await evaluate(`document.getElementById('clearFilters').click()`);

  // The CSV has Leader, BU and Email right after Name, matching the table row by row
  for (const f of await readdir(downloads)) if (f.endsWith('.csv')) await rm(path.join(downloads, f));
  await evaluate(`document.getElementById('downloadCsv').click()`);
  let xCsv;
  for (let i = 0; i < 50 && !xCsv; i++) { await sleep(200); xCsv = (await readdir(downloads)).find((f) => f.endsWith('.csv')); }
  if (xCsv) {
    const xText = await readFile(path.join(downloads, xCsv), 'utf8');
    const [hdr, ...body] = parseCsv(csvData(xText));
    check(hdr.slice(0, 5).join(',') === 'Handle,Name,LDR,BU,Email', 'Excel upload: CSV has LDR, BU and Email after Name', hdr.join(','));
    check(JSON.stringify(csvLegendRows(xText)) === JSON.stringify(['LDR,Leader', 'BU,Business Unit', 'Certs,Certifications']),
      'Excel upload: CSV legend below the data explains LDR, BU and Certs', JSON.stringify(csvLegendRows(xText)));
    xr = await table();
    const dash = (v) => (v === '–' ? '' : v);
    check(JSON.stringify(body.map((l) => l.slice(0, 5))) === JSON.stringify(xr.map((r) => [r.handle, r.name, dash(r.leader), dash(r.bu), dash(r.email)])),
      'Excel upload: CSV Name, Leader, BU and Email match the table');
  } else check(false, 'Excel upload: CSV downloaded');

  // Phone width with the extra columns: the page still doesn't scroll sideways
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 800, deviceScaleFactor: 2, mobile: true });
  await sleep(300);
  const xw = await evaluate(`({ doc: document.documentElement.scrollWidth, view: window.innerWidth })`);
  check(xw.doc <= xw.view, 'Excel upload: no sideways page scroll at 390px wide', JSON.stringify(xw));
  await send('Emulation.clearDeviceMetricsOverride');

  // A plain handle list afterwards: the list columns, their dropdowns and picker boxes go away again
  await dropFile('handles.csv', Buffer.from('handle\ntyvusfdc\n'), 'text/csv');
  check(!(await shown('th[data-col=leader]')) && !(await shown('th[data-col=bu]')) && !(await shown('th[data-col=email]')), 'a handles-only list hides the Leader, BU and Email columns');
  check(!(await shown('#filterLeader')) && !(await shown('#filterBU')), 'a handles-only list hides the Leader and BU dropdowns');
  check(JSON.stringify(await legendShorts()) === JSON.stringify(['Certs Certifications']), 'a handles-only list drops LDR and BU from the legend', JSON.stringify(await legendShorts()));
  check(/Columns\s*All/.test(await evaluate(`document.querySelector('#colPick summary').textContent`)), 'the Columns picker reads "All" again for a handles-only list');
  check(!(await pickerLists(['leader', 'bu', 'email'])).some(Boolean), 'a handles-only list leaves Leader, BU and Email out of the Columns picker');

  // An old binary .xls is refused with a clear message, and nothing is looked up
  await dropFile('old.xls', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), 'application/vnd.ms-excel');
  check(/\.xlsx or CSV/.test(await evaluate(`document.getElementById('status').textContent`)), 'an old .xls file gets a "save it as .xlsx or CSV" message');

  // Saved list (issue #1): the last uploaded list is remembered in this browser, looked up again with a
  // button, edited in the panel, and forgotten. Lookups are faked, so this section is quick and doesn't
  // depend on Trailhead. Its own listener counts the faked lookups and records every request the page makes.
  const fakePerson = (handle, name) => ({ handle, name, employer: 'Test Co', role: 'Developer', relationship: 'Partner', certs: [fakeCert('Platform Developer', 'Active', ymd(90))] });
  for (const [h, n] of [['saved-one', 'Saved One'], ['saved-two', 'Saved Two'], ['saved-three', 'Saved Three'], ['saved-solo', 'Saved Solo']]) fakeReplies.set(h, fakePerson(h, n));
  let lookups = 0; const requests = [];
  const onSavedMessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Fetch.requestPaused') lookups++;
    if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url);
  };
  ws.addEventListener('message', onSavedMessage);
  await send('Network.enable');
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/api/profile?handle=saved-*' }] });
  const TEAM_CSV = 'handle,LDR,BU,email\nsaved-one,Lee,Data & AI,one@example.com\nsaved-two,Kim,Cloud,two@example.com\n';
  const today = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const stored = () => evaluate(`localStorage.getItem('savedList')`);
  const savedPanel = () => evaluate(`(() => { const p = document.getElementById('savedList'); return {
    shown: Boolean(p) && p.offsetParent !== null, text: document.getElementById('savedListText')?.textContent.trim() ?? null,
    lookup: document.getElementById('savedLookup')?.disabled ?? null }; })()`);
  const editorRows = () => evaluate(`[...document.querySelectorAll('#savedPeople li, #savedPeople tr')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim())`);
  const editorMsg = () => evaluate(`document.getElementById('savedAddMsg')?.textContent.trim() ?? ''`);
  const waitRun = async (n) => {
    for (let i = 0; i < 100; i++) {
      await sleep(100);
      const rs = await table();
      if (rs.length >= n && !rs.some((r) => r.details === 'Checking') && (await evaluate(`document.getElementById('stopBtn').hidden`))) return rs;
    }
    return table();
  };
  const addPerson = (handle, leader = '', bu = '', email = '') => evaluate(`(() => {
    const set = (id, v) => { document.getElementById(id).value = v; };
    set('savedAddHandle', ${JSON.stringify(handle)}); set('savedAddLeader', ${JSON.stringify(leader)});
    set('savedAddBU', ${JSON.stringify(bu)}); set('savedAddEmail', ${JSON.stringify(email)});
    document.getElementById('savedAddForm').requestSubmit(); })()`);
  const removePerson = (handle) => evaluate(`document.querySelector('#savedPeople button[aria-label="Remove ${handle} from the saved list"]').click()`);
  const fitsAt390 = async (sel) => {
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 800, deviceScaleFactor: 2, mobile: true });
    await sleep(300);
    const r = await evaluate(`(() => { const b = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
      return { left: b.left, right: b.right, view: window.innerWidth, doc: document.documentElement.scrollWidth }; })()`);
    await send('Emulation.clearDeviceMetricsOverride');
    return r;
  };

  await evaluate(`localStorage.removeItem('savedList')`);
  await reload();
  check(!(await savedPanel()).shown, 'saved list: no panel when nothing is saved');

  // B1. Uploading a list saves it, and the panel says which file, how many people and when
  await dropFile('team.csv', Buffer.from(TEAM_CSV), 'text/csv');
  let sp = await savedPanel();
  check(sp.shown && sp.text === `team.csv · 2 people · saved ${today}`, 'saved list: after an upload the panel shows the file, "2 people" and today\'s date', JSON.stringify(sp));

  // B2. Coming back shows the saved list but looks nothing up by itself
  lookups = 0;
  await reload();
  await sleep(500);
  sp = await savedPanel();
  check(sp.shown && sp.text === `team.csv · 2 people · saved ${today}`, 'saved list: still shown after a reload', JSON.stringify(sp));
  check((await table())[0]?.message?.startsWith('Results show up here') && lookups === 0, 'saved list: nothing is looked up until the button is pressed', `${lookups} lookups`);

  // B9 + B3 + B11. The button runs a fresh lookup of every saved handle; the buttons are off while it runs;
  // and the only requests are the handle lookups, so LDR, BU and email never leave the browser
  lookups = 0; requests.length = 0;
  const busy = await evaluate(`(() => { document.getElementById('savedLookup').click();
    return ['savedLookup', 'savedForget', 'savedEdit'].map((id) => document.getElementById(id).disabled); })()`);
  check(busy.every(Boolean), 'saved list: Look up, Forget and Edit list are disabled during a run', JSON.stringify(busy));
  let sr = await waitRun(2);
  check(lookups === 2 && sr.length === 2, 'saved list: Look up saved list makes exactly 2 fresh lookups and shows 2 rows', `${lookups} lookups, ${sr.length} rows`);
  check(requests.length > 0 && requests.every((u) => /\/api\/profile\?handle=saved-(one|two)$/.test(u)), 'saved list: the only requests are the handle lookups', requests.join(' | '));
  check((await savedPanel()).lookup === false, 'saved list: Look up saved list is enabled again after the run');

  // B4. The rows carry the file's LDR, BU and Email, as after an upload
  const so = sr.find((r) => r.handle === 'saved-one'), st = sr.find((r) => r.handle === 'saved-two');
  check(so?.leader === 'Lee' && so?.bu === 'Data & AI' && so?.email === 'one@example.com' && st?.leader === 'Kim' && st?.bu === 'Cloud' && st?.email === 'two@example.com',
    'saved list: the looked-up rows show the saved LDR, BU and Email', JSON.stringify([so, st].map((r) => r && [r.leader, r.bu, r.email])));

  // B6. Looking up one handle in the search box leaves the saved list alone
  const beforeSolo = await stored();
  await evaluate(`(() => { document.getElementById('handleInput').value = 'saved-solo'; document.getElementById('singleForm').requestSubmit(); })()`);
  await waitRun(1);
  check((await stored()) === beforeSolo && beforeSolo !== null, 'saved list: a single-handle lookup doesn\'t change the saved list');

  // B10. The panel fits on a phone
  let fit = await fitsAt390('#savedList');
  check(fit.doc <= fit.view && fit.left >= 0 && fit.right <= fit.view, 'saved list: the panel fits at 390px wide with no sideways scroll', JSON.stringify(fit));

  // B12. Edit list opens the editor with one row per saved person and their LDR, BU and Email
  await evaluate(`document.getElementById('savedEdit').click()`);
  const open = await evaluate(`({ shown: document.getElementById('savedEditor')?.offsetParent != null, expanded: document.getElementById('savedEdit').getAttribute('aria-expanded') })`);
  let er = await editorRows();
  check(open.shown && open.expanded === 'true', 'saved list: Edit list opens the editor', JSON.stringify(open));
  check(er.length === 2 && /saved-one/.test(er[0]) && /Lee/.test(er[0]) && /Data & AI/.test(er[0]) && /one@example\.com/.test(er[0]) && /saved-two/.test(er[1]),
    'saved list: the editor lists each saved person with their LDR, BU and Email', JSON.stringify(er));

  // B13. Adding a person saves straight away, looks nothing up, and survives a reload
  lookups = 0;
  await addPerson('saved-three', 'Ray', 'Ops', 'three@example.com');
  await sleep(300);
  check(lookups === 0 && (await savedPanel()).text === `team.csv · 3 people · saved ${today}`, 'saved list: adding a person updates the list to 3 people without a lookup', `${lookups} lookups, ${(await savedPanel()).text}`);
  await reload();
  check((await savedPanel()).text === `team.csv · 3 people · saved ${today}` && JSON.parse(await stored()).people.some((p) => p.handle === 'saved-three'),
    'saved list: the added person is still there after a reload');

  // B14. The next lookup includes the added person, with their LDR and BU
  lookups = 0;
  await evaluate(`document.getElementById('savedLookup').click()`);
  sr = await waitRun(3);
  const s3 = sr.find((r) => r.handle === 'saved-three');
  check(lookups === 3 && sr.length === 3 && s3?.leader === 'Ray' && s3?.bu === 'Ops', 'saved list: Look up saved list now checks 3 people, including the added one', `${lookups} lookups, ${JSON.stringify(s3 && [s3.leader, s3.bu])}`);

  // B15. A repeated or invalid handle is refused with a message, and the list doesn't change
  await evaluate(`document.getElementById('savedEdit').click()`);
  const beforeBad = await stored();
  await addPerson('SAVED-ONE');
  await sleep(200);
  check(/already on the list/i.test(await editorMsg()) && (await stored()) === beforeBad, 'saved list: adding a handle already on the list is refused', await editorMsg());
  await addPerson('not valid!');
  await sleep(200);
  check(/isn't a valid handle/i.test(await editorMsg()) && (await stored()) === beforeBad, 'saved list: adding an invalid handle is refused', await editorMsg());

  // B16. Removing a person saves straight away, looks nothing up, and survives a reload
  lookups = 0;
  await removePerson('saved-two');
  await sleep(300);
  er = await editorRows();
  check(lookups === 0 && er.length === 2 && !er.some((r) => /saved-two/.test(r)) && (await savedPanel()).text === `team.csv · 2 people · saved ${today}`,
    'saved list: removing a person updates the list without a lookup', `${lookups} lookups, ${JSON.stringify(er)}`);
  await reload();
  check(!JSON.parse(await stored()).people.some((p) => p.handle === 'saved-two'), 'saved list: the removed person is still gone after a reload');

  // B18. The open editor fits on a phone
  await evaluate(`document.getElementById('savedEdit').click()`);
  fit = await fitsAt390('#savedEditor');
  check(fit.doc <= fit.view && fit.left >= 0 && fit.right <= fit.view, 'saved list: the open editor fits at 390px wide with no sideways scroll', JSON.stringify(fit));

  // B5. Uploading a different file replaces the saved list
  await dropFile('other.csv', Buffer.from('handle\nsaved-solo\n'), 'text/csv');
  await reload();
  check((await savedPanel()).text === `other.csv · 1 person · saved ${today}`, 'saved list: uploading another file replaces the saved list', (await savedPanel()).text);

  // B8. If the browser won't store anything, an upload still shows results and says the list wasn't saved
  await evaluate(`(() => { window.__setItem = Storage.prototype.setItem; Storage.prototype.setItem = () => { throw new DOMException('blocked', 'QuotaExceededError'); }; })()`);
  sr = await dropFile('team.csv', Buffer.from(TEAM_CSV), 'text/csv');
  const blockedStatus = await evaluate(`document.getElementById('status').textContent`);
  await evaluate(`Storage.prototype.setItem = window.__setItem`);
  check(sr.length === 2 && /couldn't be saved/i.test(blockedStatus), 'saved list: with storage blocked, results still show and the status says the list couldn\'t be saved', `${sr.length} rows; ${blockedStatus}`);

  // B17. Removing the last person leaves no saved list
  await reload();
  await evaluate(`document.getElementById('savedEdit').click()`);
  await removePerson('saved-solo');
  await sleep(300);
  check(!(await savedPanel()).shown && (await stored()) === null, 'saved list: removing the last person hides the panel and clears the saved list');

  // B7. Forget saved list clears it, and it stays gone after a reload
  await dropFile('team.csv', Buffer.from(TEAM_CSV), 'text/csv');
  check((await savedPanel()).shown, 'saved list: a new upload brings the panel back');
  await evaluate(`document.getElementById('savedForget').click()`);
  await sleep(200);
  check(!(await savedPanel()).shown && (await stored()) === null, 'saved list: Forget saved list hides the panel and clears the saved list');
  await reload();
  check(!(await savedPanel()).shown, 'saved list: still forgotten after a reload');

  // Clean up so nothing here affects a later run
  ws.removeEventListener('message', onSavedMessage);
  await send('Fetch.disable'); await send('Network.disable');
  for (const h of ['saved-one', 'saved-two', 'saved-three', 'saved-solo']) fakeReplies.delete(h);
  await evaluate(`localStorage.removeItem('savedList')`);

  check(problems.length === 0, 'no JavaScript errors in the page', problems.join(' / '));
} finally {
  ws.close(); edge.kill();
}
console.log(failures ? `${failures} check(s) failed` : 'all browser checks passed');
console.log('screenshots: ' + workDir);
process.exit(failures ? 1 : 0);
