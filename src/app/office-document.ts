import { BlobReader, Uint8ArrayReader, ZipReader, type FileEntry } from '@zip.js/zip.js/index-native.js';

export const MAX_OFFICE_BYTES = 24 * 1024 * 1024;
const MAX_PART_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 4000;
const MAX_ROWS = 200;
const MAX_COLUMNS = 30;
const MAX_CELL_TEXT = 2000;
type OfficeKind = 'docx' | 'xlsx';
type WordBlock = { text: string } | { rows: string[][] };
export type OfficeDocument =
  | { kind: 'docx'; blocks: WordBlock[]; truncated: boolean }
  | { kind: 'xlsx'; sheets: string[]; loadSheet: (index: number) => Promise<SheetPreview>; truncated: boolean };
export interface SheetPreview { rows: string[][]; truncated: boolean }

const invalid = () => new Error('This Office file could not be previewed. It may be damaged, encrypted, or in an unsupported format.');
const tooLarge = () => new Error('This Office file is too large to preview. Download it instead.');
const children = (node: Element, name: string) => Array.from(node.children).filter(el => el.localName === name && el.namespaceURI === node.namespaceURI);
const child = (node: Element, name: string) => children(node, name)[0];

export async function fetchOfficeDocument(url: string, kind: OfficeKind, signal: AbortSignal): Promise<OfficeDocument> {
  return parseOfficeDocument(await downloadForInspection(url, MAX_OFFICE_BYTES, signal), kind, signal);
}

export async function downloadForInspection(url: string, maxBytes: number, signal: AbortSignal): Promise<Blob> {
  const downloadTooLarge = () => new Error('This file is too large to preview. Download it instead.');
  const target = new URL(url, window.location.href);
  if (target.origin !== window.location.origin || target.pathname !== '/api/download') throw new Error('Could not retrieve this file for preview.');
  const response = await fetch(target, { credentials: 'same-origin', redirect: 'error', signal });
  if (!response.ok || !response.body) throw new Error('Could not retrieve this file for preview.');
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body.cancel();
    throw downloadTooLarge();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel(); throw downloadTooLarge(); }
      chunks.push(new Uint8Array(value));
    }
  } finally { reader.releaseLock(); }
  return new Blob(chunks);
}

export async function openTextPackage(file: Blob | Uint8Array, signal?: AbortSignal) {
  if ((file instanceof Blob ? file.size : file.byteLength) > MAX_OFFICE_BYTES) throw tooLarge();
  const reader = new ZipReader(file instanceof Blob ? new BlobReader(file) : new Uint8ArrayReader(file), { useWebWorkers: false });
  const files = new Map<string, FileEntry>();
  try {
    let count = 0;
    for await (const entry of reader.getEntriesGenerator()) {
      signal?.throwIfAborted();
      if (++count > MAX_ENTRIES) throw tooLarge();
      if (entry.directory) continue;
      if (files.has(entry.filename)) throw invalid();
      files.set(entry.filename, entry);
    }
  } finally { await reader.close(); }

  const readText = async (path: string) => {
    signal?.throwIfAborted();
    const entry = files.get(path);
    if (!entry || entry.encrypted) throw invalid();
    if (entry.uncompressedSize > MAX_PART_BYTES) throw tooLarge();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const text: string[] = [];
    let length = 0;
    await entry.getData(new WritableStream<Uint8Array>({ write(chunk) {
      length += chunk.byteLength;
      if (length > MAX_PART_BYTES) throw tooLarge();
      text.push(decoder.decode(chunk, { stream: true }));
    } }), { signal, useWebWorkers: false, checkSignature: true });
    text.push(decoder.decode());
    return text.join('');
  };
  return { readText, has: (path: string) => files.has(path) };
}

export function parsePackageXml(xml: string) {
  // Refuse DTDs/entities and never import document nodes into the live DOM.
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw invalid();
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagNameNS('*', 'parsererror').length || !doc.documentElement) throw invalid();
  return doc.documentElement;
}

/** Read package XML only. Do not render embedded HTML, follow external links, or execute Office content. */
export async function parseOfficeDocument(file: Blob | Uint8Array, kind: OfficeKind, signal?: AbortSignal): Promise<OfficeDocument> {
  const archive = await openTextPackage(file, signal);
  const readXml = async (path: string) => parsePackageXml(await archive.readText(path));
  const relationships = async (part = '') => {
    const slash = part.lastIndexOf('/') + 1;
    const relPath = part ? `${part.slice(0, slash)}_rels/${part.slice(slash)}.rels` : '_rels/.rels';
    const root = await readXml(relPath);
    if (root.localName !== 'Relationships') throw invalid();
    return children(root, 'Relationship').filter(rel => (rel.getAttribute('TargetMode') ?? 'Internal') === 'Internal').map(rel => ({
      id: rel.getAttribute('Id'), type: rel.getAttribute('Type') ?? '', target: rel.getAttribute('Target') ?? '',
    }));
  };
  const main = (await relationships()).find(rel => rel.type.endsWith('/officeDocument'));
  if (!main) throw invalid();
  const path = packagePath('', main.target);
  const root = await readXml(path);
  if (kind === 'docx') return readWord(root);
  if (root.localName !== 'workbook') throw invalid();
  const sheetsElement = child(root, 'sheets');
  if (!sheetsElement) throw invalid();
  const rels = await relationships(path);
  const sheetRels = new Map(rels.filter(rel => rel.type.endsWith('/worksheet')).map(rel => [rel.id, rel.target]));
  const sheets = children(sheetsElement, 'sheet').flatMap(element => {
    if (['hidden', 'veryHidden'].includes(element.getAttribute('state') ?? '')) return [];
    const id = element.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id') ??
      element.getAttributeNS('http://purl.oclc.org/ooxml/officeDocument/relationships', 'id');
    const target = sheetRels.get(id);
    return target ? [{ name: (element.getAttribute('name') ?? 'Sheet').slice(0, 80), path: packagePath(path, target) }] : [];
  });
  if (!sheets.length) throw invalid();
  const sharedRel = rels.find(rel => rel.type.endsWith('/sharedStrings'));
  let shared: string[] = [];
  if (sharedRel) {
    const sst = await readXml(packagePath(path, sharedRel.target));
    if (sst.localName !== 'sst') throw invalid();
    shared = children(sst, 'si').map(spreadsheetText);
  }
  return {
    kind, sheets: sheets.slice(0, 64).map(sheet => sheet.name), truncated: sheets.length > 64,
    async loadSheet(index) {
      if (!Number.isInteger(index) || index < 0 || index >= Math.min(sheets.length, 64)) throw invalid();
      return readSheet(await readXml(sheets[index].path), shared);
    },
  };
}

export function packagePath(base: string, target: string): string {
  const decoded = decodeURIComponent(target);
  if (!decoded || /[\\:?#\u0000-\u001f]/.test(decoded) || decoded.startsWith('//')) throw invalid();
  const parts = decoded.startsWith('/') ? [] : base.split('/').slice(0, -1);
  for (const segment of decoded.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') { if (!parts.length) throw invalid(); parts.pop(); }
    else parts.push(segment);
  }
  if (!parts.length) throw invalid();
  return parts.join('/');
}

function readWord(root: Element): OfficeDocument {
  const body = root.localName === 'document' && child(root, 'body');
  if (!body) throw invalid();
  const blocks: WordBlock[] = [];
  let budget = 160_000, cells = 2500, truncated = false;
  const take = (text: string, max: number) => {
    const value = text.slice(0, Math.min(max, budget));
    if (value.length < text.length) truncated = true;
    budget -= value.length;
    return value;
  };
  const textOf = (node: Element) => Array.from(node.getElementsByTagNameNS(node.namespaceURI, '*'), el =>
    el.localName === 't' ? el.textContent ?? '' : el.localName === 'tab' ? '\t' : ['br', 'cr'].includes(el.localName) ? '\n' : '').join('');
  for (const block of Array.from(body.children)) {
    if (blocks.length >= 300 || budget <= 0 || cells <= 0) { truncated = true; break; }
    if (block.namespaceURI !== body.namespaceURI) continue;
    if (block.localName === 'p') blocks.push({ text: take(textOf(block), 12_000) });
    if (block.localName === 'tbl') {
      const rows: string[][] = [];
      const source = children(block, 'tr');
      if (source.length > 100) truncated = true;
      for (const row of source.slice(0, 100)) {
        if (cells <= 0 || budget <= 0) { truncated = true; break; }
        const rowCells = children(row, 'tc');
        const shown = rowCells.slice(0, Math.min(MAX_COLUMNS, cells));
        if (shown.length < rowCells.length) truncated = true;
        cells -= shown.length;
        rows.push(shown.map(cell => take(children(cell, 'p').map(textOf).join('\n'), MAX_CELL_TEXT)));
      }
      blocks.push({ rows });
    }
  }
  return { kind: 'docx', blocks, truncated };
}

function spreadsheetText(node: Element): string {
  return Array.from(node.getElementsByTagNameNS(node.namespaceURI, 't'))
    .filter(text => text.parentElement === node || text.parentElement?.localName === 'r')
    .map(text => text.textContent ?? '').join('');
}

function readSheet(root: Element, shared: readonly string[]): SheetPreview {
  const data = root.localName === 'worksheet' && child(root, 'sheetData');
  if (!data) throw invalid();
  const rows: string[][] = [];
  let truncated = false, width = 0, nextRow = 0, textBudget = 160_000;
  for (const row of children(data, 'row')) {
    const offset = Number(row.getAttribute('r') ?? nextRow + 1) - 1;
    if (!Number.isInteger(offset) || offset < 0) continue;
    nextRow = offset + 1;
    if (offset >= MAX_ROWS || textBudget <= 0) { truncated = true; break; }
    const values = rows[offset] ??= [];
    let nextColumn = 0;
    for (const cell of children(row, 'c')) {
      const ref = cell.getAttribute('r');
      const letters = ref?.match(/^([A-Z]{1,3})[1-9]\d*$/)?.[1];
      if (ref && !letters) continue;
      const column = letters ? Array.from(letters).reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1 : nextColumn;
      nextColumn = column + 1;
      if (column >= MAX_COLUMNS) { truncated = true; continue; }
      const raw = child(cell, 'v')?.textContent ?? '';
      const type = cell.getAttribute('t');
      const inline = child(cell, 'is');
      const value = type === 's' ? (/^\d+$/.test(raw) ? shared[Number(raw)] ?? '' : '') :
        type === 'inlineStr' && inline ? spreadsheetText(inline) : type === 'b' ? (raw === '1' ? 'TRUE' : raw === '0' ? 'FALSE' : raw) : raw;
      values[column] = value.slice(0, Math.min(MAX_CELL_TEXT, textBudget));
      textBudget -= values[column].length;
      if (values[column].length < value.length) truncated = true;
      width = Math.max(width, column + 1);
    }
  }
  return { rows: Array.from(rows, row => Array.from({ length: width }, (_, index) => row?.[index] ?? '')), truncated };
}
