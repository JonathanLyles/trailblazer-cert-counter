// Tests for the built-in Excel reader in public/xlsx.js. Workbooks are built in memory by
// test/xlsx-build.mjs in the layout Excel saves, plus hand-written parts for the odd cases.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readXlsx } from '../public/xlsx.js';
import { buildXlsx, zip, PEOPLE } from './xlsx-build.mjs';

const WB = (sheets) => `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets}</sheets></workbook>`;
const RELS = (rels) => `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`;
const SHEET = (rows) => `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
// A one-sheet workbook from raw sheet XML, with optional shared strings
const raw = (sheetRows, sst) => zip({
  'xl/workbook.xml': WB('<sheet name="S" sheetId="1" r:id="rId1"/>'),
  'xl/_rels/workbook.xml.rels': RELS('<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'),
  'xl/worksheets/sheet1.xml': SHEET(sheetRows),
  ...(sst ? { 'xl/sharedStrings.xml': `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${sst}</sst>` } : {}),
});

describe('readXlsx', () => {
  // The user story's table comes back exactly as typed, blanks included
  test('reads the people table from the first sheet', async () => {
    const rows = await readXlsx(buildXlsx([{ name: 'People', rows: PEOPLE }]));
    assert.deepEqual(rows, PEOPLE);
  });

  // Excel compresses each part; some tools store them uncompressed. Both read the same
  test('reads stored (uncompressed) entries too', async () => {
    assert.deepEqual(await readXlsx(buildXlsx([{ name: 'People', rows: PEOPLE }], { store: true })), PEOPLE);
  });

  // The first sheet in the workbook's own order wins, found through the rels file, not by file name
  test('uses the first sheet listed in the workbook, wherever its file is', async () => {
    const bytes = zip({
      'xl/workbook.xml': WB('<sheet name="Wanted" sheetId="2" r:id="rId7"/><sheet name="Other" sheetId="1" r:id="rId3"/>'),
      'xl/_rels/workbook.xml.rels': RELS('<Relationship Id="rId3" Target="worksheets/sheet1.xml"/><Relationship Id="rId7" Target="/xl/worksheets/sheet9.xml"/>'),
      'xl/worksheets/sheet1.xml': SHEET('<row r="1"><c r="A1" t="inlineStr"><is><t>wrong</t></is></c></row>'),
      'xl/worksheets/sheet9.xml': SHEET('<row r="1"><c r="A1" t="inlineStr"><is><t>right</t></is></c></row>'),
    });
    assert.deepEqual(await readXlsx(bytes), [['right']]);
  });

  // Cells Excel leaves out (empty ones) are filled in by their reference, so columns stay lined up
  test('fills skipped cells and rows from the cell references', async () => {
    const rows = await readXlsx(raw('<row r="1"><c r="A1" t="inlineStr"><is><t>a</t></is></c><c r="C1" t="inlineStr"><is><t>c</t></is></c></row>'
      + '<row r="3"><c r="B3"><v>42</v></c></row>'));
    assert.deepEqual(rows, [['a', '', 'c'], ['', '42']]);
  });

  // Shared strings with formatting runs, inline strings, numbers, booleans, formulas' cached text, entities
  test('reads every kind of cell as text', async () => {
    const sst = '<si><t>plain</t></si><si><r><rPr><b/></rPr><t>Bold</t></r><r><t xml:space="preserve"> part</t></r></si><si><t>Data &amp; AI &lt;x&gt; &#233;&#x20AC;</t></si>';
    const rows = await readXlsx(raw('<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c>'
      + '<c r="D1"><v>3.5</v></c><c r="E1" t="b"><v>1</v></c><c r="F1" t="str"><f>A1</f><v>calc</v></c><c r="G1" t="inlineStr"><is><t>in</t></is></c></row>', sst));
    assert.deepEqual(rows, [['plain', 'Bold part', 'Data & AI <x> é€', '3.5', 'TRUE', 'calc', 'in']]);
  });

  // Not a zip at all: an old .xls, a CSV renamed to .xlsx, or a password-protected workbook
  test('a file that is not an .xlsx workbook is rejected with a readable message', async () => {
    for (const bytes of [Buffer.from('Name,profileId\nA,ada\n'), Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]), Buffer.alloc(0)]) {
      await assert.rejects(readXlsx(bytes), /not an Excel \.xlsx file/);
    }
  });

  // A zip that isn't a workbook, or whose sheet is missing
  test('a zip without a readable sheet is rejected', async () => {
    await assert.rejects(readXlsx(zip({ 'readme.txt': 'hi' })), /no worksheet/);
    await assert.rejects(readXlsx(zip({
      'xl/workbook.xml': WB('<sheet name="S" sheetId="1" r:id="rId1"/>'),
      'xl/_rels/workbook.xml.rels': RELS('<Relationship Id="rId1" Target="worksheets/sheet1.xml"/>'),
    })), /no worksheet/);
  });

  // Size limits: a huge upload, or a small zip that inflates to something enormous, is refused
  test('refuses files over 10 MB and parts that inflate past 50 MB', async () => {
    await assert.rejects(readXlsx(new Uint8Array(10 * 1024 * 1024 + 1)), /too large/);
    const bomb = zip({ 'xl/workbook.xml': WB('<sheet name="S" sheetId="1" r:id="rId1"/>'), 'xl/_rels/workbook.xml.rels': RELS('<Relationship Id="rId1" Target="worksheets/sheet1.xml"/>'), 'xl/worksheets/sheet1.xml': Buffer.alloc(51 * 1024 * 1024, 32) });
    assert.ok(bomb.length < 1024 * 1024, 'the test zip itself should be small');
    await assert.rejects(readXlsx(bomb), /too large/);
  });

  // An ArrayBuffer (what FileReader gives the page) works as well as a Uint8Array
  test('accepts an ArrayBuffer', async () => {
    const b = buildXlsx([{ name: 'People', rows: PEOPLE }]);
    assert.deepEqual(await readXlsx(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)), PEOPLE);
  });
});
