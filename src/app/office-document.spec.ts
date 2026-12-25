import { TextReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js/index-native.js';
import { describe, expect, it } from 'vitest';
import { parseOfficeDocument } from './office-document';

const relationshipsNamespace = 'http://schemas.openxmlformats.org/package/2006/relationships';
const types = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const wordNs = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const sheetNs = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const rels = (content: string) => `<Relationships xmlns="${relationshipsNamespace}">${content}</Relationships>`;
const mainRel = (path: string) => rels(`<Relationship Id="rId1" Type="${types}/officeDocument" Target="${path}"/>`);

async function zip(parts: Record<string, string>) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  for (const [name, text] of Object.entries(parts)) await writer.add(name, new TextReader(text));
  return writer.close();
}

describe('read-only Office preview', () => {
  it('extracts Word paragraphs and table values as text, without resolving external targets', async () => {
    const preview = await parseOfficeDocument(await zip({
      '_rels/.rels': mainRel('word/document.xml'),
      'word/document.xml': `<w:document xmlns:w="${wordNs}"><w:body>
        <w:p><w:r><w:t>Read &amp; review</w:t><w:br/><w:t>&lt;img src=x&gt;</w:t></w:r></w:p>
        <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
      </w:body></w:document>`,
      'word/_rels/document.xml.rels': rels(`<Relationship Id="img" Type="${types}/image" Target="https://example.invalid/image" TargetMode="External"/>`),
    }), 'docx');
    expect(preview).toEqual({ kind: 'docx', truncated: false, blocks: [{ text: 'Read & review\n<img src=x>' }, { rows: [['Cell A']] }] });
  });

  it('opens worksheets by relationship, reads shared and inline strings and uses only cached formula values', async () => {
    const preview = await parseOfficeDocument(await zip({
      '_rels/.rels': mainRel('/xl/workbook.xml'),
      'xl/workbook.xml': `<workbook xmlns="${sheetNs}" xmlns:r="${types}"><sheets>
        <sheet name="Totals" sheetId="1" r:id="totals"/><sheet name="Other" sheetId="2" r:id="other"/>
        <sheet name="Hidden" sheetId="3" state="hidden" r:id="private"/>
      </sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': rels(`
        <Relationship Id="totals" Type="${types}/worksheet" Target="worksheets/totals.xml"/>
        <Relationship Id="other" Type="${types}/worksheet" Target="worksheets/other.xml"/>
        <Relationship Id="private" Type="${types}/worksheet" Target="worksheets/hidden.xml"/>
        <Relationship Id="strings" Type="${types}/sharedStrings" Target="strings.xml"/>
      `),
      'xl/strings.xml': `<sst xmlns="${sheetNs}"><si><r><t>Shared </t></r><r><t>value</t></r></si></sst>`,
      'xl/worksheets/totals.xml': `<worksheet xmlns="${sheetNs}"><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1"><f>SUM(A2:B2)</f><v>12</v></c></row>
        <row r="3"><c r="B3" t="inlineStr"><is><t>Inline text</t></is></c><c r="C3"><f>1+2</f></c></row>
        <row r="250"><c r="A250"><v>42</v></c></row>
      </sheetData></worksheet>`,
      'xl/worksheets/other.xml': `<worksheet xmlns="${sheetNs}"><sheetData><row><c t="b"><v>1</v></c></row></sheetData></worksheet>`,
    }), 'xlsx');
    if (preview.kind !== 'xlsx') throw new Error('Expected spreadsheet preview');
    expect(preview.sheets).toEqual(['Totals', 'Other']);
    await expect(preview.loadSheet(0)).resolves.toEqual({ rows: [['Shared value', '', '12'], ['', '', ''], ['', 'Inline text', '']], truncated: true });
    await expect(preview.loadSheet(1)).resolves.toEqual({ rows: [['TRUE']], truncated: false });
  });

  it('refuses non-Office packages, external main parts, and DTDs', async () => {
    const random = await zip({ 'other.txt': 'not an Office file' });
    await expect(parseOfficeDocument(random, 'docx')).rejects.toThrow(/could not be previewed/);
    const external = await zip({ '_rels/.rels': rels(`<Relationship Id="rId1" Type="${types}/officeDocument" Target="https://example.invalid/word.xml" TargetMode="External"/>`) });
    await expect(parseOfficeDocument(external, 'docx')).rejects.toThrow(/could not be previewed/);
    const dtd = await zip({ '_rels/.rels': mainRel('word/document.xml'), 'word/document.xml': `<!DOCTYPE document><document xmlns="${wordNs}"/>` });
    await expect(parseOfficeDocument(dtd, 'docx')).rejects.toThrow(/could not be previewed/);
  });
});
