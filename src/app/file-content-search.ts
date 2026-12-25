import { downloadForInspection, openTextPackage, packagePath, parseOfficeDocument, parsePackageXml } from './office-document';

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TEXT = 400_000;
interface Extraction { text: string; partial: boolean }
export interface EbookPreview {
  sectionCount: number;
  sectionLabel: 'Chapter' | 'Page';
  partial: boolean;
  readSection(index: number): Promise<Extraction>;
}
const unsupported = () => new Error('This file has no supported searchable text.');

export async function extractSearchText(url: string, name: string, signal: AbortSignal): Promise<Extraction> {
  const ext = name.split('.').at(-1)?.toLowerCase();
  const file = await downloadForInspection(url, MAX_FILE_BYTES, signal);
  if (ext === 'pdf') return pdfText(file, signal);
  if (ext === 'epub') return epubText(file, signal);
  if (ext === 'mobi') return mobiText(new Uint8Array(await file.arrayBuffer()), signal);
  if (ext === 'docx' || ext === 'xlsx') return officeText(file, ext, signal);
  throw unsupported();
}

async function officeText(file: Blob, format: 'docx' | 'xlsx', signal: AbortSignal): Promise<Extraction> {
  const office = await parseOfficeDocument(file, format, signal);
  if (office.kind === 'docx') {
    const text = office.blocks.map(block => 'text' in block ? block.text : block.rows.map(row => row.join(' ')).join('\n')).join('\n');
    return { text: text.slice(0, MAX_TEXT), partial: office.truncated || text.length > MAX_TEXT };
  }
  let text = '', partial = office.truncated || office.sheets.length > 16;
  for (let i = 0; i < Math.min(16, office.sheets.length); i++) {
    signal.throwIfAborted();
    const sheet = await office.loadSheet(i);
    text += `\n${office.sheets[i]}\n${sheet.rows.map(row => row.join(' ')).join('\n')}`;
    partial ||= sheet.truncated;
    if (text.length >= MAX_TEXT) return { text: text.slice(0, MAX_TEXT), partial: true };
  }
  return { text, partial };
}

async function pdfText(file: Blob, signal: AbortSignal): Promise<Extraction> {
  const pdfjs = await import('pdfjs-dist');
  signal.throwIfAborted();
  pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';
  const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), disableFontFace: true, useWorkerFetch: false, useWasm: false, enableXfa: false });
  const cancel = () => { void task.destroy().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    const doc = await task.promise;
    let text = '';
    for (let n = 1; n <= Math.min(50, doc.numPages); n++) {
      signal.throwIfAborted();
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      text += content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('') + '\n';
      page.cleanup();
      if (text.length >= MAX_TEXT) return { text: text.slice(0, MAX_TEXT), partial: true };
    }
    if (!text.trim()) throw unsupported();
    return { text, partial: doc.numPages > 50 };
  } finally {
    signal.removeEventListener('abort', cancel);
    await task.destroy().catch(() => {});
  }
}

function descendants(root: Element, name: string) { return Array.from(root.getElementsByTagNameNS('*', name)); }
const ignoredBookElements = new Set(['head', 'title', 'base', 'link', 'meta', 'script', 'style', 'noscript', 'template', 'iframe', 'object', 'svg', 'video', 'audio']);
const bookBreaks = new Set(['p', 'div', 'section', 'article', 'blockquote', 'pre', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'br', 'mbp:pagebreak']);
function inertText(root: Node): Extraction {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      const name = (node as Element).localName.toLowerCase();
      if (ignoredBookElements.has(name)) return NodeFilter.FILTER_REJECT;
      return bookBreaks.has(name) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  const parts: string[] = [];
  let length = 0, separator = '';
  while (walker.nextNode()) {
    if (walker.currentNode.nodeType === Node.ELEMENT_NODE) {
      if (length) separator = (walker.currentNode as Element).localName === 'br' ? '\n' : '\n\n';
      continue;
    }
    let text = (walker.currentNode.nodeValue ?? '').replace(/\s+/g, ' ');
    if (separator || !length) text = text.trimStart();
    if (!text) continue;
    const part = separator + text;
    parts.push(part.slice(0, MAX_TEXT - length));
    length += part.length;
    separator = '';
    if (length >= MAX_TEXT) break;
  }
  return { text: parts.join('').replace(/ *\n */g, '\n').replace(/ {2,}/g, ' ').trim(), partial: length >= MAX_TEXT };
}

function bookMarkupText(markup: string) {
  // A detached template handles HTML entities and legacy markup without
  // executing scripts or loading resources. Only text leaves this template.
  const template = document.createElement('template');
  template.innerHTML = markup;
  return inertText(template.content);
}

export async function openEpubPreview(file: Blob | Uint8Array, signal: AbortSignal): Promise<EbookPreview> {
  const archive = await openTextPackage(file, signal);
  if (archive.has('META-INF/encryption.xml') || archive.has('META-INF/rights.xml')) throw unsupported();
  const container = parsePackageXml(await archive.readText('META-INF/container.xml'));
  const opfPath = packagePath('', descendants(container, 'rootfile')[0]?.getAttribute('full-path') ?? '');
  const opf = parsePackageXml(await archive.readText(opfPath));
  const manifest = descendants(opf, 'manifest')[0], spine = descendants(opf, 'spine')[0];
  if (!manifest || !spine) throw unsupported();
  const items = new Map(descendants(manifest, 'item').filter(item => item.getAttribute('media-type') === 'application/xhtml+xml')
    .map(item => [item.getAttribute('id'), item.getAttribute('href')]));
  const spineItems = descendants(spine, 'itemref');
  const chapters: string[] = [];
  let partial = false;
  for (const chapter of spineItems) {
    signal.throwIfAborted();
    if (chapters.length >= 160) { partial = true; break; }
    const href = items.get(chapter.getAttribute('idref'));
    if (!href) { partial = true; continue; }
    try {
      const path = packagePath(opfPath, href.split('#')[0]);
      if (archive.has(path)) chapters.push(path);
      else partial = true;
    } catch { partial = true; }
  }
  if (!chapters.length) throw unsupported();
  return {
    sectionCount: chapters.length, sectionLabel: 'Chapter', partial,
    async readSection(index) {
      signal.throwIfAborted();
      if (!Number.isInteger(index) || index < 0 || index >= chapters.length) throw unsupported();
      const raw = await archive.readText(chapters[index]);
      return bookMarkupText(raw);
    },
  };
}

export async function epubText(file: Blob | Uint8Array, signal: AbortSignal): Promise<Extraction> {
  const book = await openEpubPreview(file, signal);
  let text = '', partial = book.partial || book.sectionCount > 48;
  for (let i = 0; i < Math.min(48, book.sectionCount); i++) {
    signal.throwIfAborted();
    try {
      const section = await book.readSection(i);
      text += `\n${section.text}`;
      partial ||= section.partial;
      if (text.length >= MAX_TEXT) return { text: text.slice(0, MAX_TEXT), partial: true };
    } catch { signal.throwIfAborted(); partial = true; }
  }
  if (!text.trim()) throw unsupported();
  return { text, partial };
}

export async function loadEbookPreview(url: string, format: 'epub' | 'mobi', signal: AbortSignal): Promise<EbookPreview> {
  const file = await downloadForInspection(url, 24 * 1024 * 1024, signal);
  if (format === 'epub') return openEpubPreview(file, signal);
  const extracted = mobiText(new Uint8Array(await file.arrayBuffer()), signal);
  const pages: string[] = [];
  for (let start = 0; start < extracted.text.length;) {
    let end = Math.min(start + 10_000, extracted.text.length);
    if (end < extracted.text.length) {
      const paragraph = extracted.text.lastIndexOf('\n\n', end);
      const space = extracted.text.lastIndexOf(' ', end);
      if (paragraph > start + 5_000) end = paragraph;
      else if (space > start + 5_000) end = space;
      else if (/^[\uDC00-\uDFFF]$/.test(extracted.text[end])) end--;
    }
    pages.push(extracted.text.slice(start, end).trim());
    start = end;
  }
  return {
    sectionCount: pages.length, sectionLabel: 'Page', partial: extracted.partial,
    async readSection(index) {
      signal.throwIfAborted();
      if (!Number.isInteger(index) || index < 0 || index >= pages.length) throw unsupported();
      return { text: pages[index], partial: false };
    },
  };
}

/** Unencrypted classic MOBI (raw or PalmDOC). Never attempt to decode DRM or KF8. */
export function mobiText(bytes: Uint8Array, signal: AbortSignal): Extraction {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = (offset: number, expected: string) => [...expected].every((c, i) => bytes[offset + i] === c.charCodeAt(0));
  if (bytes.length < 86 || !magic(60, 'BOOKMOBI')) throw unsupported();
  const count = view.getUint16(76), tableEnd = 78 + 8 * count;
  if (count < 2 || count > 8192 || tableEnd > bytes.length) throw unsupported();
  const offsets = Array.from({ length: count }, (_, i) => view.getUint32(78 + i * 8));
  offsets.push(bytes.length);
  if (offsets.some((offset, index) => (index === 0 ? offset < tableEnd : offset < offsets[index - 1]) || offset > bytes.length)) throw unsupported();
  const start = offsets[0];
  if (offsets[1] - start < 40 || !magic(start + 16, 'MOBI') || view.getUint16(start + 12) !== 0) throw unsupported();
  const compression = view.getUint16(start), version = view.getUint32(start + 36);
  const countText = view.getUint16(start + 8), encoding = view.getUint32(start + 28);
  const headerSize = view.getUint32(start + 20);
  if (![1, 2].includes(compression) || version >= 8 || countText < 1 || countText >= count || ![1252, 65001].includes(encoding)) throw unsupported();
  const trailing = headerSize >= 228 && offsets[1] - start >= 244 ? view.getUint32(start + 240) : 0;
  const decoder = new TextDecoder(encoding === 1252 ? 'windows-1252' : 'utf-8');
  const parts: string[] = [];
  let length = 0, partial = false;
  for (let i = 1; i <= countText; i++) {
    signal.throwIfAborted();
    const record = stripMobiExtra(bytes.subarray(offsets[i], offsets[i + 1]), trailing);
    const raw = compression === 2 ? palmRecord(record) : record;
    const text = decoder.decode(raw, { stream: true });
    parts.push(text.slice(0, MAX_TEXT - length));
    length += text.length;
    if (length >= MAX_TEXT) { partial = true; break; }
  }
  if (!partial) parts.push(decoder.decode());
  const extracted = bookMarkupText(parts.join(''));
  if (!extracted.text) throw unsupported();
  return { text: extracted.text, partial: partial || extracted.partial };
}

function stripMobiExtra(record: Uint8Array, flags: number) {
  let end = record.length;
  for (let remaining = flags >>> 1; remaining; remaining >>>= 1) if (remaining & 1) {
    let length = 0, stop = false;
    for (let i = 0; i < 4 && i < end; i++) {
      const value = record[end - i - 1];
      length += (value & 127) * (128 ** i);
      if (value & 128) { stop = true; break; }
    }
    if (!stop || !length || length > end) throw unsupported();
    end -= length;
  }
  if (flags & 1) { if (!end) throw unsupported(); end -= (record[end - 1] & 3) + 1; }
  if (end < 0 || end > 65_536) throw unsupported();
  return record.subarray(0, end);
}

function palmRecord(record: Uint8Array) {
  const out = new Uint8Array(65_536);
  let size = 0;
  const add = (value: number) => { if (size >= out.length) throw unsupported(); out[size++] = value; };
  for (let i = 0; i < record.length; i++) {
    const code = record[i];
    if (code >= 1 && code <= 8) {
      if (i + code >= record.length) throw unsupported();
      for (let j = 0; j < code; j++) add(record[++i]);
    } else if (code < 128) add(code);
    else if (code >= 192) { add(32); add(code ^ 128); }
    else {
      if (i + 1 >= record.length) throw unsupported();
      const pair = ((code & 63) << 8) | record[++i];
      const distance = pair >>> 3, length = (pair & 7) + 3;
      if (!distance || distance > size) throw unsupported();
      for (let j = 0; j < length; j++) add(out[size - distance]);
    }
  }
  return out.subarray(0, size);
}
