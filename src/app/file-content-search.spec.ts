import { TextReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js/index-native.js';
import { describe, expect, it } from 'vitest';
import { epubText, mobiText, openEpubPreview } from './file-content-search';

const signal = () => new AbortController().signal;

async function epub(extra: Record<string, string> = {}) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  const parts = {
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book/content.opf"/></rootfiles></container>',
    'book/content.opf': '<package><manifest><item id="one" href="text/chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/></spine></package>',
    'book/text/chapter.xhtml': '<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><body><p>Fixture orchard.</p><script>hidden payload</script></body></html>',
    ...extra,
  };
  for (const [name, text] of Object.entries(parts)) await writer.add(name, new TextReader(text));
  return writer.close();
}

function mobi(compression: number, data: Uint8Array, encryption = 0) {
  const header = 96, record = header + 40;
  const bytes = new Uint8Array(record + data.length);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode('BOOKMOBI'), 60);
  view.setUint16(76, 2);
  view.setUint32(78, header);
  view.setUint32(86, record);
  view.setUint16(header, compression);
  view.setUint16(header + 8, 1);
  view.setUint16(header + 12, encryption);
  bytes.set(new TextEncoder().encode('MOBI'), header + 16);
  view.setUint32(header + 20, 24);
  view.setUint32(header + 28, 65001);
  view.setUint32(header + 36, 6);
  bytes.set(data, record);
  return bytes;
}

describe('document content search extraction', () => {
  it('reads the EPUB spine and only the document text', async () => {
    const result = await epubText(await epub(), signal());
    expect(result.text.trim()).toBe('Fixture orchard.');
    expect(result.partial).toBe(false);
  });

  it('reads EPUB chapters on demand in spine order and preserves paragraph breaks', async () => {
    const book = await openEpubPreview(await epub({
      'book/content.opf': '<package><manifest><item id="one" href="text/chapter.xhtml" media-type="application/xhtml+xml"/><item id="two" href="text/next.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="two"/><itemref idref="one"/></spine></package>',
      'book/text/next.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>First <em>paragraph</em>.</p><p>Second paragraph.</p><iframe src="https://example.invalid/preview">Not book text.</iframe></body></html>',
    }), signal());
    expect(book.sectionCount).toBe(2);
    await expect(book.readSection(0)).resolves.toEqual({ text: 'First paragraph.\n\nSecond paragraph.', partial: false });
    await expect(book.readSection(1)).resolves.toEqual({ text: 'Fixture orchard.', partial: false });
    await expect(book.readSection(2)).rejects.toThrow(/no supported/);
  });

  it('does not search protected EPUBs or resolve external spine links', async () => {
    await expect(epubText(await epub({ 'META-INF/encryption.xml': '<encryption/>' }), signal())).rejects.toThrow(/no supported/);
    const outside = '<package><manifest><item id="one" href="https://example.invalid/book" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/></spine></package>';
    await expect(epubText(await epub({ 'book/content.opf': outside }), signal())).rejects.toThrow(/no supported/);
  });

  it('reads classic MOBI text and PalmDOC back-references without interpreting markup', () => {
    const html = new TextEncoder().encode('<p>Ordinary chapter</p><script>not indexed</script>');
    expect(mobiText(mobi(1, html), signal()).text).toBe('Ordinary chapter');
    // "abc" then a distance-3, length-3 reference, then the space+X shorthand.
    expect(mobiText(mobi(2, new Uint8Array([97, 98, 99, 128, 24, 216])), signal()).text).toBe('abcabc X');
    expect(() => mobiText(mobi(1, html, 2), signal())).toThrow(/no supported/);
    expect(() => mobiText(mobi(2, new Uint8Array([128, 24])), signal())).toThrow(/no supported/);
  });
});
