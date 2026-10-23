// Reads the first worksheet of an Excel .xlsx/.xlsm file into rows of text, with no library.
// An .xlsx file is a zip of XML parts; parts are inflated with the built-in DecompressionStream
// (browsers and Node 18+). No DOM use, so the tests in test/xlsx.test.js run the same code.

const MAX_FILE = 10 * 1024 * 1024;  // bigger uploads are refused outright
const MAX_PART = 50 * 1024 * 1024;  // and so is any part that inflates past this (a "zip bomb")
const NOT_XLSX = "This is not an Excel .xlsx file. Save it as .xlsx or CSV and try again.";
const TOO_LARGE = "The file is too large to read here. Save a smaller copy, or save it as CSV.";
const NO_SHEET = "The workbook has no worksheet to read.";

export async function readXlsx(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length > MAX_FILE) throw new Error(TOO_LARGE);
  const entries = zipEntries(bytes);
  const read = async (name) => (entries.has(name) ? text(await unpack(bytes, entries.get(name))) : null);

  const sheetPath = firstSheetPath(await read("xl/workbook.xml"), await read("xl/_rels/workbook.xml.rels"));
  const sheet = sheetPath && (await read(sheetPath));
  if (!sheet) throw new Error(NO_SHEET);
  return sheetRows(sheet, sharedStrings(await read("xl/sharedStrings.xml")));
}

// ---------- Zip ----------

// Name -> { method, size, offset } from the central directory at the end of the file
function zipEntries(b) {
  const u16 = (i) => b[i] | (b[i + 1] << 8);
  const u32 = (i) => (u16(i) | (u16(i + 2) << 16)) >>> 0;
  let end = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) {
    if (u32(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error(NOT_XLSX);
  const entries = new Map();
  const names = new TextDecoder();
  for (let i = u32(end + 16), n = u16(end + 10); n > 0 && i + 46 <= b.length && u32(i) === 0x02014b50; n--) {
    const nameLen = u16(i + 28), extraLen = u16(i + 30), commentLen = u16(i + 32);
    entries.set(names.decode(b.subarray(i + 46, i + 46 + nameLen)), {
      method: u16(i + 10), packed: u32(i + 20), size: u32(i + 24), local: u32(i + 42),
    });
    i += 46 + nameLen + extraLen + commentLen;
  }
  if (!entries.size) throw new Error(NOT_XLSX);
  return entries;
}

async function unpack(b, e) {
  if (e.size > MAX_PART) throw new Error(TOO_LARGE);
  const u16 = (i) => b[i] | (b[i + 1] << 8);
  const start = e.local + 30 + u16(e.local + 26) + u16(e.local + 28);
  const data = b.subarray(start, start + e.packed);
  if (e.method === 0) return data;
  if (e.method !== 8) throw new Error(NOT_XLSX);
  // Inflate in chunks and stop as soon as the size limit is passed (the header's size can lie)
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const parts = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_PART) { reader.cancel().catch(() => {}); throw new Error(TOO_LARGE); }
      parts.push(value);
    }
  } catch (err) {
    throw err.message === TOO_LARGE ? err : new Error(NOT_XLSX);
  }
  const out = new Uint8Array(size); let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

const text = (bytes) => new TextDecoder().decode(bytes);

// ---------- Workbook XML ----------

// &amp; &#233; &#x20AC; and Excel's own _x000D_ escapes
function decode(s) {
  return s
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
      const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[e.toLowerCase()];
      if (named) return named;
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    })
    .replace(/_x([0-9A-F]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)) out[m[1]] = decode(m[2]);
  return out;
}

// The file of the first sheet in the workbook's own order, found through its relationship id
function firstSheetPath(workbook, rels) {
  if (!workbook || !rels) return null;
  const sheet = workbook.match(/<(?:\w+:)?sheet\b[^>]*>/);
  if (!sheet) return null;
  const a = attrs(sheet[0]);
  const id = Object.keys(a).find((k) => /^(\w+:)?id$/.test(k) && k !== "sheetId");
  if (!id) return null;
  for (const m of rels.matchAll(/<(?:\w+:)?Relationship\b[^>]*>/g)) {
    const r = attrs(m[0]);
    if (r.Id === a[id] && r.Target) {
      return r.Target.startsWith("/") ? r.Target.slice(1) : "xl/" + r.Target.replace(/^\.\//, "");
    }
  }
  return null;
}

// All the text in a string item or inline string: plain <t>, or rich-text runs, minus phonetic hints
function itemText(xml) {
  return [...xml.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, "").matchAll(/<(?:\w+:)?t\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?t>)/g)]
    .map((m) => decode(m[1] || "")).join("");
}

function sharedStrings(xml) {
  return xml ? [...xml.matchAll(/<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g)].map((m) => itemText(m[1])) : [];
}

const colIndex = (ref) => [...ref.replace(/\d+$/, "").toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

// Rows of text, with cells Excel left out (empty ones) filled in from the cell references
function sheetRows(xml, shared) {
  const rows = [];
  for (const row of xml.matchAll(/<(?:\w+:)?row\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g)) {
    const cells = []; let next = 0;
    for (const c of (row[1] || "").matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
      const a = attrs(c[1]), body = c[2] || "";
      const col = a.r ? colIndex(a.r) : next;
      const v = body.match(/<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/);
      const raw = v ? decode(v[1]) : "";
      let value;
      if (a.t === "s") value = shared[Number(raw)] ?? "";
      else if (a.t === "inlineStr") value = itemText(body.replace(/<(?:\w+:)?f\b[\s\S]*?<\/(?:\w+:)?f>/g, ""));
      else if (a.t === "b") value = raw === "1" ? "TRUE" : raw === "0" ? "FALSE" : raw;
      else value = raw;
      while (cells.length < col) cells.push("");
      cells[col] = value;
      next = col + 1;
    }
    rows.push(cells);
  }
  return rows.filter((r) => r.length);
}
