// Page logic with no DOM access, shared by index.html and the tests in test/page.test.js.

export const API = "/api/profile";
export const LOOKUP_TIMEOUT_MS = 45000;  // the Worker allows 15s for each upstream call

// Accept bare handles and the usual profile URL shapes
export function normalizeHandle(raw) {
  let s = String(raw || "").trim().replace(/^["']|["']$/g, "");
  if (!s) return "";
  const m = s.match(/trailblazer\/([^\/?#\s]+)/i) || s.match(/trailblazer\.me\/id\/([^\/?#\s]+)/i) || s.match(/trailhead\.com\/me\/([^\/?#\s]+)/i);
  if (m) s = m[1];
  s = s.replace(/^@/, "");
  return /^[A-Za-z0-9._-]{1,80}$/.test(s) ? s : "";
}

export function parseCsv(text) {
  const out = []; let row = []; let cell = ""; let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === "," || ch === ";" || ch === "\t") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); out.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); out.push(row); }
  return out.filter((r) => r.some((c) => c.trim()));
}

export function handlesFromFile(text) {
  const { list, skipped } = peopleFromTable(parseCsv(String(text || "").replace(/^﻿/, "")));
  return { list: list.map((p) => p.handle), skipped };
}

// Extra fields an uploaded list can bring along with each handle (Name is kept separately as a fallback)
export const LIST_FIELDS = ["leader", "bu", "email"];
export const LIST_COLUMNS = [{ key: "leader", label: "LDR" }, { key: "bu", label: "BU" }, { key: "email", label: "Email" }];
const LIST_HEADERS = {
  name: /^(full[ _-]?)?name$/, leader: /^(team[ _-]?)?leader$|^ldr$|^manager$/,
  bu: /^(bu|business[ _-]?unit)$/, email: /^e-?mail([ _-]?address)?$/,
};

// People from a table of cells (a parsed CSV or an Excel sheet): the handle column is found by its header,
// or is the first column; Name, Leader, BU and email come along when their headers are there
export function peopleFromTable(rows) {
  let table = (rows || []).filter((r) => r.some((c) => String(c ?? "").trim())).map((r) => r.map((c) => String(c ?? "")));
  if (!table.length) return { list: [], skipped: 0 };
  // A single line like "a, b, c" is a list of handles, not a header row
  if (table.length === 1) table = table[0].filter((c) => c.trim()).map((c) => [c]);
  const header = table[0].map((h) => h.trim().toLowerCase());
  let col = header.findIndex((h) => /^(trailhead[ _-]?|profile[ _-]?)?(handle|slug|username|id)s?$/.test(h));
  if (col < 0) col = header.findIndex((h) => /handle|slug|trailhead|trailblazer|profile|url/.test(h));
  let body = table;
  const extra = {};
  if (col >= 0) {
    body = table.slice(1);
    for (const [field, re] of Object.entries(LIST_HEADERS)) { const i = header.findIndex((h, j) => j !== col && re.test(h)); if (i >= 0) extra[field] = i; }
  } else { col = 0; if (!normalizeHandle(table[0][0])) body = table.slice(1); }
  const seen = new Set(); const list = []; let skipped = 0;
  const cell = (r, field) => (extra[field] === undefined ? null : String(r[extra[field]] ?? "").trim() || null);
  for (const r of body) {
    const h = normalizeHandle(r[col]);
    if (!h) { skipped++; continue; }
    if (seen.has(h.toLowerCase())) continue;
    seen.add(h.toLowerCase());
    list.push({ handle: h, name: cell(r, "name"), leader: cell(r, "leader"), bu: cell(r, "bu"), email: cell(r, "email") });
  }
  return { list, skipped };
}

// The list fields at least one row has, in their usual order
export function listFieldsPresent(rows) {
  return LIST_FIELDS.filter((f) => rows.some((r) => r[f]));
}

export async function fetchProfile(handle) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LOOKUP_TIMEOUT_MS);
  try {
    const res = await fetch(API + "?handle=" + encodeURIComponent(handle), { signal: ctrl.signal });
    const data = await res.json().catch(() => null);
    return cleanResult(handle, data) || { handle, error: "The lookup service sent an unexpected reply (HTTP " + res.status + ")" };
  } catch (e) {
    if (e && e.name === "AbortError") return { handle, error: "The lookup took too long. Try this handle again." };
    return { handle, error: "Could not reach the lookup service. Check your connection and try again." };
  } finally {
    clearTimeout(timer);
  }
}

// Keep only the fields the table uses, in the shapes it expects, so a bad reply
// shows as an error on its row instead of breaking the whole table
export function cleanResult(handle, data) {
  if (!data || typeof data !== "object") return null;
  const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
  if (str(data.error)) return { handle, error: str(data.error) };
  if (!Array.isArray(data.certs)) return null;
  const out = {
    handle, name: str(data.name), employer: str(data.employer), role: str(data.role), relationship: str(data.relationship),
    certs: data.certs.filter((c) => c && typeof c === "object").map((c) => ({
      title: str(c.title) || "Unnamed certification", status: str(c.status), expired: c.expired === true,
      dateCompleted: str(c.dateCompleted), maintenanceDueDate: str(c.maintenanceDueDate),
    })),
  };
  // The latest earned Agentblazer level, kept only if usable; without it the column is blank
  const a = data.agentblazer;
  if (a && typeof a === "object" && str(a.title) && str(a.completedAt)) {
    out.agentblazer = { title: str(a.title), level: Number.isFinite(a.level) ? a.level : null, edition: str(a.edition), completedAt: str(a.completedAt) };
  }
  return out;
}

// "Innovator 2026": the level and the yearly edition it was earned in; "" for none
export function agentblazerText(a) {
  return a ? (a.edition ? a.title + " " + a.edition : a.title) : "";
}

// Maintenance dates. Trailhead sends them like "2027-4-16". `today` is a parameter
// (defaulting to now) so tests can fix the date; days are counted between calendar
// dates in the viewer's time zone, so the time of day doesn't matter.
const DAY_MS = 86400000;
const MAINTENANCE_DUE = "Maintenance Due";
export const DUE_SOON_DAYS = 7;

// The date as a UTC timestamp, or null if it isn't a real calendar date
function parseDay(s) {
  const m = typeof s === "string" && s.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = Date.UTC(y, mo - 1, d);
  const back = new Date(t);  // rejects dates like 2027-2-30 that Date.UTC would roll over
  return back.getUTCFullYear() === y && back.getUTCMonth() === mo - 1 && back.getUTCDate() === d ? t : null;
}

// Whole days from today to the date: 0 = today, negative = past, null = not a date
export function daysUntil(dateStr, today = new Date()) {
  const t = parseDay(dateStr);
  if (t === null) return null;
  // Anything but a real Date means now: rows.map(certCounts) passes an index here
  if (!(today instanceof Date) || isNaN(today)) today = new Date();
  return Math.round((t - Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())) / DAY_MS);
}

export function formatDate(dateStr) {
  const t = parseDay(dateStr);
  return t === null ? null : new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

// A Maintenance Due certification whose date has passed has effectively expired,
// even if Trailhead hasn't marked it yet
export function isLapsed(c, today = new Date()) {
  if (!c || c.expired === true || c.status !== MAINTENANCE_DUE) return false;
  const days = daysUntil(c.maintenanceDueDate, today);
  return days !== null && days < 0;
}

export function isExpired(c, today = new Date()) { return c.expired === true || isLapsed(c, today); }

export function certStatus(c, today = new Date()) { return isLapsed(c, today) ? "Expired" : c.status; }

// The earliest upcoming maintenance date among Maintenance Due certifications, with how
// many are due that day, or null if none are due
export function nextMaintenance(r, today = new Date()) {
  if (!r || r.pending || !Array.isArray(r.certs)) return null;
  let next = null;
  for (const c of r.certs) {
    if (!c || c.expired === true || c.status !== MAINTENANCE_DUE) continue;
    const days = daysUntil(c.maintenanceDueDate, today);
    if (days === null || days < 0) continue;
    if (!next || days < next.days) next = { date: c.maintenanceDueDate, days, count: 1 };
    else if (days === next.days) next.count++;
  }
  return next && { ...next, soon: next.days < DUE_SOON_DAYS };
}

export function dueText(next) {
  const when = next.days === 0 ? "today" : next.days === 1 ? "tomorrow" : "in " + next.days + " days";
  return "Next maintenance due " + formatDate(next.date) + " (" + when + ")" +
    (next.count > 1 ? " · " + next.count + " certifications" : "");
}

export function activeCount(r, today = new Date()) { return r.certs ? r.certs.filter((c) => !isExpired(c, today)).length : 0; }

// One person's counts, or null for a row that is still pending or failed.
// The table, the totals line and the CSV all use this, so they can't disagree.
export function certCounts(r, today = new Date()) {
  if (!r || r.pending || !Array.isArray(r.certs)) return null;
  return { total: r.certs.length, active: activeCount(r, today) };
}

// The totals line: every row is a profile; only rows with counts add to the sums
export function summarize(rows, today = new Date()) {
  const s = { profiles: rows.length, found: 0, certs: 0, active: 0 };
  for (const r of rows) {
    const k = certCounts(r, today);
    if (!k) continue;
    s.found++; s.certs += k.total; s.active += k.active;
  }
  return s;
}

export const DEFAULT_SORT = { key: "total", dir: "desc" };
export const SORT_KEYS = ["name", "leader", "bu", "email", "employer", "role", "relationship", "total", "active", "agentblazer"];
export const FILTER_FIELDS = ["employer", "role", "relationship"];
export const LIST_FILTER_FIELDS = ["leader", "bu"];  // dropdowns shown only when the uploaded list has them

// The name to show: Trailhead's, else the Name from the uploaded file (a failed lookup), else the handle
export function displayName(r) { return r.name || r.fileName || null; }
export const NOT_SET = "__not_set__";  // dropdown value for "(not set)"; also used as an <option> value

// Ignores case and accents, and puts "user2" before "user10"
const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

// Lowercase without accents, so typing "emile" or "ÉMILE" finds "Émile"
function fold(s) { return String(s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase(); }

function sortValue(r, key) {
  if (key === "name") return displayName(r) || r.handle;
  if (key === "total" || key === "active") { const k = certCounts(r); return k ? k[key] : null; }
  // Level first (Legend > Innovator > Champion), then when it was earned
  if (key === "agentblazer") { const a = r.agentblazer, t = a && Date.parse(a.completedAt); return t ? (a.level || 0) * 1e13 + t : null; }
  return r[key] || null;
}

// Found profiles first, then errors, then rows still loading
function rowGroup(r) { return r.pending ? 2 : r.error ? 1 : 0; }

// Sorts found profiles by the chosen column. Blank values go last and ties are broken
// by name, in either direction. Errors and loading rows stay below, in their own order.
export function sortRows(rows, sort) {
  const valid = sort && SORT_KEYS.includes(sort.key) && (sort.dir === "asc" || sort.dir === "desc");
  const { key, dir } = valid ? sort : DEFAULT_SORT;
  const sign = dir === "asc" ? 1 : -1;
  const byName = (a, b) => collator.compare(displayName(a) || a.handle, displayName(b) || b.handle);
  return rows.map((r, i) => ({ r, i })).sort((x, y) => {
    const a = x.r, b = y.r;
    const group = rowGroup(a) - rowGroup(b);
    if (group) return group;
    if (rowGroup(a)) return x.i - y.i;
    const va = sortValue(a, key), vb = sortValue(b, key);
    if (va == null || vb == null) {
      if (va != null) return -1;
      if (vb != null) return 1;
      return byName(a, b) || x.i - y.i;
    }
    const c = typeof va === "number" ? va - vb : collator.compare(va, vb);
    return c * sign || byName(a, b) || x.i - y.i;
  }).map((x) => x.r);
}

// Keeps rows that match every filter, in their original order. Each dropdown matches
// its exact value ("" = any, NOT_SET = blank); every word typed must appear somewhere.
export function filterRows(rows, filters = {}) {
  const words = fold(filters.text || "").split(/\s+/).filter(Boolean);
  return rows.filter((r) => {
    for (const f of [...FILTER_FIELDS, ...LIST_FILTER_FIELDS]) {
      const want = filters[f];
      if (!want) continue;
      if (want === NOT_SET ? r[f] : r[f] !== want) return false;
    }
    for (const q of filters.quick || []) if (QUICK_FILTERS[q] && !QUICK_FILTERS[q](r, filters.today)) return false;
    const certs = filters.certs || [];
    if (certs.length) {
      const held = heldTitles(r, filters.activeOnly);
      const ok = filters.certMode === "all" ? certs.every((t) => held.has(t)) : certs.some((t) => held.has(t));
      if (!ok) return false;
    }
    if (!words.length) return true;
    // Joined with newlines so a word can't match across two fields
    const haystack = fold([r.name, r.handle, r.employer, r.role, r.relationship].filter(Boolean).join("\n"));
    return words.every((w) => haystack.includes(w));
  });
}

// The choices for each dropdown: distinct values with counts, and whether any row is blank
export function filterOptions(rows, fields = FILTER_FIELDS) {
  const out = {};
  for (const f of fields) {
    const counts = new Map();
    let blank = false;
    for (const r of rows) {
      if (r.pending) continue;
      if (r[f]) counts.set(r[f], (counts.get(r[f]) || 0) + 1);
      else blank = true;
    }
    const values = [...counts].map(([value, count]) => ({ value, count }));
    out[f] = { values: values.sort((a, b) => collator.compare(a.value, b.value)), blank };
  }
  return out;
}

// The cert titles a person holds; with activeOnly, expired ones don't count
function heldTitles(r, activeOnly) {
  return new Set((r.certs || []).filter((c) => c.title && !(activeOnly && isExpired(c))).map((c) => c.title));
}

// Every cert title seen, with how many people hold it, most-held first
export function certOptions(rows, { activeOnly = false } = {}) {
  const counts = new Map();
  for (const r of rows) {
    if (r.pending || !Array.isArray(r.certs)) continue;
    for (const t of heldTitles(r, activeOnly)) counts.set(t, (counts.get(t) || 0) + 1);
  }
  return [...counts].map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || collator.compare(a.value, b.value));
}

// The cert picker's search: every word typed must appear, ignoring case and accents
export function certTitleMatches(title, query) {
  const t = fold(title);
  return fold(query || "").split(/\s+/).filter(Boolean).every((w) => t.includes(w));
}

// Semicolons are quoted too: Excel in some locales (and parseCsv) treat them as separators.
// Text starting with = + - @ tab or CR is prefixed with ' so a spreadsheet won't run it as a formula;
// numbers are left alone.
function csvCell(v) {
  let s = v == null ? "" : String(v);
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",;\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

export function toCsv(rows, today = new Date()) {
  const esc = csvCell;
  // Leader, BU and Email only when the uploaded list brought them, so other exports are unchanged
  const list = rows.some((r) => !r.pending && LIST_FIELDS.some((f) => r[f]));
  const lines = [["Handle", "Name", ...(list ? ["LDR", "BU", "Email"] : []), "Employer", "Role", "RelationshipToSalesforce", "TotalCerts", "ActiveCerts", "AgentblazerStatus", "Certs", "Error"].join(",")];
  for (const r of rows) {
    if (r.pending) continue;
    const c = r.certs || [];
    const k = certCounts(r, today);
    lines.push([r.handle, displayName(r) || "", ...(list ? LIST_FIELDS.map((f) => r[f] || "") : []), r.employer || "", r.role || "", r.relationship || "", k ? k.total : "", k ? k.active : "", agentblazerText(r.agentblazer),
      c.map((x) => { const st = certStatus(x, today); return x.title + (st ? " (" + st + ")" : ""); }).join("; "), r.error || ""].map(esc).join(","));
  }
  return lines.join("\r\n");
}

// Short names used as column headings, explained by the legends above the table and below the CSV data
export const LEGEND = [
  { short: "LDR", meaning: "Leader", col: "leader" },
  { short: "BU", meaning: "Business Unit", col: "bu" },
  { short: "Certs", meaning: "Certifications", col: "total" },
];

// The CSV legend, after one blank line: LDR and BU only when the CSV has those columns (same rule as toCsv,
// or recentCsv when certs is false, which has no Certs column). Nothing to explain gives no legend at all.
export function csvLegend(rows, { certs = true } = {}) {
  const list = rows.some((r) => !r.pending && (certs ? LIST_FIELDS : ["leader", "bu"]).some((f) => r[f]));
  const entries = LEGEND.filter((e) => (e.col === "total" ? certs : list));
  return entries.length ? "\r\n\r\nLegend" + entries.map((e) => "\r\n" + e.short + "," + e.meaning).join("") : "";
}

// ---------- Recent certs view ----------

export const RECENT_PAGE_SIZE = 10;

// Every certification earned by the given people, newest first (same day: by name, then title).
// Only found rows and certs with a real earned date count; expired certs are still earned.
export function recentCerts(rows) {
  const out = [];
  for (const r of rows) {
    if (r.pending || r.error || !Array.isArray(r.certs)) continue;
    for (const c of r.certs) {
      const t = parseDay(c.dateCompleted);
      if (t === null) continue;
      out.push({ t, entry: { handle: r.handle, name: displayName(r) || r.handle, leader: r.leader || null, bu: r.bu || null,
        title: c.title, dateCompleted: c.dateCompleted, status: certStatus(c) } });
    }
  }
  return out.sort((a, b) => b.t - a.t || collator.compare(a.entry.name, b.entry.name) || collator.compare(a.entry.title, b.entry.title))
    .map((x) => x.entry);
}

// One page of a list, with the page number kept in range and the 1-based positions shown
export function pageOf(list, page, size = RECENT_PAGE_SIZE) {
  const pages = Math.max(1, Math.ceil(list.length / size));
  const p = Math.min(Math.max(1, Math.floor(page) || 1), pages);
  const items = list.slice((p - 1) * size, p * size);
  return { items, page: p, pages, from: items.length ? (p - 1) * size + 1 : 0, to: (p - 1) * size + items.length, total: list.length };
}

// "Oct 20, 2026 · 3 days ago" (today, yesterday); a future date gets just the date; not a date gives ""
export function earnedText(dateStr, today = new Date()) {
  const when = formatDate(dateStr);
  if (!when) return "";
  const ago = -daysUntil(dateStr, today);
  if (ago < 0) return when;
  return when + " · " + (ago === 0 ? "today" : ago === 1 ? "yesterday" : ago + " days ago");
}

// The recent certs list as CSV: LDR and BU only when some entry has them
export function recentCsv(list) {
  const esc = csvCell;
  const team = list.some((e) => e.leader || e.bu);
  const lines = [["Handle", "Name", ...(team ? ["LDR", "BU"] : []), "Certification", "DateEarned", "Status"].join(",")];
  for (const e of list) lines.push([e.handle, e.name, ...(team ? [e.leader, e.bu] : []), e.title, e.dateCompleted, e.status].map(esc).join(","));
  return lines.join("\r\n");
}

// Excel assumes a legacy encoding for CSV files unless they start with a byte order mark
export function csvFile(rows, today = new Date()) { return "﻿" + toCsv(rows, today); }

// Light/dark theme. A saved "light" or "dark" wins; anything else falls back to the device setting.
// The inline script in index.html's <head> applies the same rule before the first paint.
export const THEME_KEY = "theme";
export function currentTheme(saved, systemDark) {
  return saved === "light" || saved === "dark" ? saved : systemDark ? "dark" : "light";
}
export function otherTheme(theme) { return theme === "dark" ? "light" : "dark"; }

// Columns the viewer can hide (all but Trailblazer), in table order. Keys match the data-col attributes.
// The inline script in index.html's <head> applies a saved choice before the first paint.
export const COLUMNS = [
  { key: "employer", label: "Employer" }, { key: "role", label: "Role" },
  { key: "relationship", label: "Relationship to Salesforce" }, { key: "total", label: "Certs" },
  { key: "active", label: "Active" }, { key: "agentblazer", label: "Agentblazer" }, { key: "details", label: "Details" },
];
export const COLUMNS_KEY = "hiddenColumns";

// The saved list of hidden columns: known keys only, in table order; anything unreadable hides nothing
export function hiddenColumns(saved) {
  let list;
  try { list = JSON.parse(saved); } catch { return []; }
  if (!Array.isArray(list)) return [];
  return [...LIST_COLUMNS, ...COLUMNS].map((c) => c.key).filter((k) => list.includes(k));
}

// Saved list (issue #1). The last uploaded list is kept in this browser's localStorage, which
// only stores text: the page saves JSON.stringify(record) and reads it back with readSavedList.
// These helpers never touch storage themselves, so the page decides when to save and handles errors.
export const MAX_HANDLES = 500;  // the most people one list may check, from an upload or by adding
export const SAVED_LIST_KEY = "savedList";
const SAVED_FIELDS = ["name", ...LIST_FIELDS];

// One person as saved: a valid handle plus any of name/leader/bu/email that are non-empty text
function savedPerson(p) {
  if (!p || typeof p !== "object") return null;
  const handle = normalizeHandle(typeof p.handle === "string" ? p.handle : "");
  if (!handle) return null;
  const out = { handle };
  for (const f of SAVED_FIELDS) if (typeof p[f] === "string" && p[f].trim()) out[f] = p[f].trim();
  return out;
}

// Clean people in order, dropping bad entries and repeated handles (ignoring case)
function savedPeople(list) {
  const seen = new Set();
  const out = [];
  for (const p of list) {
    const person = savedPerson(p);
    if (!person || seen.has(person.handle.toLowerCase())) continue;
    seen.add(person.handle.toLowerCase());
    out.push(person);
  }
  return out;
}

const dayString = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

// What gets saved after an upload: the file name, the day, and each person's handle and list fields
export function savedListRecord(people, fileName, today = new Date()) {
  return { v: 1, fileName: String(fileName || "saved list"), savedOn: dayString(today), people: savedPeople(people || []) };
}

// The saved text read back as a record, or null. Storage can hold anything (an older version,
// a hand edit), so nothing is trusted and this never throws.
export function readSavedList(saved) {
  let r;
  try { r = JSON.parse(saved); } catch { return null; }
  if (!r || typeof r !== "object" || r.v !== 1 || !Array.isArray(r.people)) return null;
  const people = savedPeople(r.people);
  if (!people.length) return null;
  return {
    v: 1,
    fileName: typeof r.fileName === "string" && r.fileName.trim() ? r.fileName : "saved list",
    savedOn: typeof r.savedOn === "string" ? r.savedOn : "",
    people,
  };
}

// The panel's summary line: "team.csv · 10 people · saved Dec 12, 2026"
export function savedListText(record) {
  const n = record.people.length;
  const when = formatDate(record.savedOn);
  return [record.fileName, n + (n === 1 ? " person" : " people"), when && "saved " + when].filter(Boolean).join(" · ");
}

// Add one person. Returns { record } (a new record; the one passed in is left as it was)
// or { error: "invalid" | "duplicate" | "full" } for the page to explain.
export function addToSavedList(record, person, max = MAX_HANDLES) {
  const p = savedPerson(person);
  if (!p) return { error: "invalid" };
  if (record.people.some((q) => q.handle.toLowerCase() === p.handle.toLowerCase())) return { error: "duplicate" };
  if (record.people.length >= max) return { error: "full" };
  return { record: { ...record, people: [...record.people, p] } };
}

// Remove one person by handle, ignoring case. Returns a new record, or null when nobody is left.
export function removeFromSavedList(record, handle) {
  const h = String(handle || "").toLowerCase();
  const people = record.people.filter((p) => p.handle.toLowerCase() !== h);
  return people.length ? { ...record, people } : null;
}

// ---------- Badge parade: cert families, the hex mountain and the Fresh badges wall ----------

// Every cert belongs to one family, which gives it its colour. The first rule that matches wins,
// so "B2C Commerce Architect" is an Architect and "Data Cloud Consultant" a Consultant.
// Anything no rule names (Administrator, App Builder, Associate, Business Analyst...) is Admin.
export const FAMILIES = [
  { key: "admin", label: "Admin" },
  { key: "developer", label: "Developer" },
  { key: "consultant", label: "Consultant" },
  { key: "ai", label: "AI & Agentforce" },
  { key: "architect", label: "Architect" },
];
const FAMILY_RULES = [
  ["architect", /architect/i],
  ["ai", /\bai\b|agentforce|einstein/i],
  ["consultant", /consultant/i],
  ["developer", /developer|javascript|devops|designer|mulesoft|heroku|omnistudio/i],
];
export function certFamily(title) {
  const t = String(title || "");
  for (const [key, re] of FAMILY_RULES) if (re.test(t)) return key;
  return "admin";
}

export const FRESH_DAYS = 30;

// Earned in the last 30 days (today included); certs with no real earned date never are
export function isFresh(c, today = new Date()) {
  const d = c && daysUntil(c.dateCompleted, today);
  return d !== null && d !== undefined && d <= 0 && d > -FRESH_DAYS;
}

// The quick filters behind the Filter button's chips. Pending and failed rows match none of them.
export const QUICK_FILTERS = {
  agentblazer: (r) => Boolean(r.agentblazer) && !r.pending && !r.error,
  recent: (r, today) => Boolean(certCounts(r)) && r.certs.some((c) => isFresh(c, today || new Date())),
  has: (r) => Boolean(certCounts(r)) && r.certs.length > 0,
  none: (r) => Boolean(certCounts(r)) && r.certs.length === 0,
};

// The team summary over found rows: every cert held (expired too, like the Certs column),
// people with at least one, Agentblazers, certs earned in the last 30 days, and certs per family
export function teamStats(rows, today = new Date()) {
  const s = { people: 0, found: 0, certs: 0, certified: 0, agentblazers: 0, fresh: 0, families: {}, freshFamilies: {} };
  for (const f of FAMILIES) { s.families[f.key] = 0; s.freshFamilies[f.key] = 0; }
  for (const r of rows) {
    s.people++;
    if (!certCounts(r, today)) continue;
    s.found++;
    if (r.agentblazer) s.agentblazers++;
    if (r.certs.length) s.certified++;
    for (const c of r.certs) {
      const fam = certFamily(c.title);
      s.certs++; s.families[fam]++;
      if (isFresh(c, today)) { s.fresh++; s.freshFamilies[fam]++; }
    }
  }
  return s;
}

// Shares `slots` out in proportion to `counts` (largest remainder), giving every non-zero count at least one
function shareOut(counts, slots) {
  const total = counts.reduce((a, b) => a + b, 0);
  if (!total || slots <= 0) return counts.map(() => 0);
  const exact = counts.map((c) => (c / total) * slots);
  const out = exact.map(Math.floor);
  let left = slots - out.reduce((a, b) => a + b, 0);
  const order = exact.map((e, i) => i).sort((a, b) => (exact[b] - out[b]) - (exact[a] - out[a]) || counts[b] - counts[a]);
  for (const i of order) { if (left <= 0) break; out[i]++; left--; }
  // A family that holds certs always shows: take a hex from the biggest share to give it one
  for (let i = 0; i < counts.length; i++) {
    if (counts[i] && !out[i]) {
      const big = out.indexOf(Math.max(...out));
      if (out[big] > 1) { out[big]--; out[i]++; }
    }
  }
  return out;
}

export const TREE_SLOTS = 78;  // 12 rows of 1 to 12: the mountain never grows past this, whatever the team's size

// The hex mountain. Up to 78 certs, one hex each; past that, always 78 hexes, each a slice of the team's certs.
// Families are stacked biggest at the base; within a family the fresh hexes come last, so they sit higher.
// Returns { hexes: [{ row, col, rowLength, family, fresh }], perHex, exact } with rows counted from the peak (0).
export function hexTree(stats) {
  const fams = FAMILIES.map((f) => ({ key: f.key, n: stats.families[f.key] || 0, fresh: stats.freshFamilies[f.key] || 0 }))
    .filter((f) => f.n > 0).sort((a, b) => b.n - a.n);
  const total = fams.reduce((a, f) => a + f.n, 0);
  if (!total) return { hexes: [], perHex: 0, exact: true };
  const slots = Math.min(total, TREE_SLOTS);
  const share = shareOut(fams.map((f) => f.n), slots);
  // Base first: the sequence fills the bottom row, then upwards
  const seq = [];
  fams.forEach((f, i) => {
    const freshHexes = f.fresh ? Math.min(share[i], Math.max(1, Math.round((f.fresh / f.n) * share[i]))) : 0;
    for (let j = 0; j < share[i]; j++) seq.push({ family: f.key, fresh: j >= share[i] - freshHexes });
  });
  // Row lengths from the peak: 1, 2, 3...; a partial last row (fewer than 78 certs) is the base
  const rows = [];
  for (let left = slots, len = 1; left > 0; len++) { rows.push(Math.min(len, left)); left -= len; }
  const hexes = [];
  let n = 0;
  for (let row = rows.length - 1; row >= 0; row--) {
    for (let col = 0; col < rows[row]; col++) hexes.push({ row, col, rowLength: rows[row], ...seq[n++] });
  }
  return { hexes, perHex: total / slots, exact: total <= TREE_SLOTS };
}

// Round-number certs worth a party: 5th, 10th, 20th... 50th, then every 25th
export function isMilestone(n) { return n === 5 || (n % 10 === 0 && n <= 50) || (n > 50 && n % 25 === 0); }
function ordinal(n) {
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th";
  return n + s;
}

// The Fresh badges wall: every cert earned in the last 30 days, newest first, each with its
// special moments. "First cert ever" and "Nth cert" need every one of the person's certs to have
// an earned date (otherwise the order is unknown); "First on the team" means nobody on the list
// earned that cert before this person (the same day counts as a tie: both are first).
export function freshBadges(rows, today = new Date()) {
  const firstOnTeam = new Map();
  for (const r of rows) {
    if (!certCounts(r, today)) continue;
    for (const c of r.certs) {
      const t = parseDay(c.dateCompleted);
      if (t !== null && (!firstOnTeam.has(c.title) || t < firstOnTeam.get(c.title))) firstOnTeam.set(c.title, t);
    }
  }
  const out = [];
  for (const r of rows) {
    if (!certCounts(r, today)) continue;
    const dated = r.certs.map((c, i) => ({ c, i, t: parseDay(c.dateCompleted) }));
    const allDated = dated.every((d) => d.t !== null);
    const order = allDated ? [...dated].sort((a, b) => a.t - b.t || a.i - b.i) : [];
    for (const d of dated) {
      if (!isFresh(d.c, today)) continue;
      const moments = [];
      if (allDated) {
        const n = order.indexOf(d) + 1;
        if (n === 1) moments.push("First cert ever");
        else if (isMilestone(n)) moments.push(ordinal(n) + " cert");
      }
      if (firstOnTeam.get(d.c.title) === d.t && rows.length > 1) moments.push("First on the team");
      out.push({ handle: r.handle, name: displayName(r) || r.handle, title: d.c.title, family: certFamily(d.c.title),
        dateCompleted: d.c.dateCompleted, t: d.t, moments });
    }
  }
  return out.sort((a, b) => b.t - a.t || b.moments.length - a.moments.length || collator.compare(a.name, b.name) || collator.compare(a.title, b.title))
    .map(({ t, ...e }) => e);
}
