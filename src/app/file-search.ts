import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, inject, input, OnChanges, OnDestroy, output, signal, SimpleChanges } from '@angular/core';
import { DropfilesApi, FileSearchItem, mediaPreviewUrl } from './dropfiles-api';
import { previewType } from './file-preview';

type SearchHit = FileSearchItem & { snippet?: string };
const normalize = (value: string) => value.normalize('NFKC').toLowerCase();

@Component({
  selector: 'app-file-search',
  imports: [DatePipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <form class="file-search" role="search" aria-label="Search files" (submit)="$event.preventDefault(); search()">
      <div class="search-controls">
        <input type="search" aria-label="Search file names and metadata" placeholder="Search files in this destination" maxlength="160" [value]="query()" (input)="query.set($any($event.target).value)">
        <button class="button button-primary" type="submit" [disabled]="query().trim().length < 2">Search</button>
        @if (submitted()) { <button class="button" type="button" (click)="clear()">Clear</button> }
      </div>
      <div class="search-option">
        <label><input type="checkbox" [checked]="includeContents()" (change)="includeContents.set($any($event.target).checked)"> Also search document text</label>
        <span class="format-help" (pointerenter)="$event.pointerType === 'mouse' && showFormatHelp.set(true)" (pointerleave)="showFormatHelp.set(false)">
          <button type="button" aria-label="Supported document formats" aria-describedby="search-format-tip" (focus)="showFormatHelp.set(true)" (click)="showFormatHelp.set(true)" (blur)="showFormatHelp.set(false)" (keydown.escape)="showFormatHelp.set(false)"><svg aria-hidden="true"><use href="#info"/></svg></button>
          <span id="search-format-tip" role="tooltip" [hidden]="!showFormatHelp()">DOCX, XLSX, PDF, EPUB, MOBI. Searching document text may take longer.</span>
        </span>
      </div>
    </form>
    @if (submitted()) {
      <section class="search-results" aria-labelledby="file-search-title">
        <h2 id="file-search-title">Search results for “{{ submitted() }}”</h2>
        @if (status()) {
          <div class="search-progress"><p role="status">{{ status() }}</p>@if (running()) { <button class="button" type="button" (click)="cancel()">Stop search</button> }</div>
        }
        @if (error()) { <p role="alert">{{ error() }}</p> }
        @if (partial()) { <p class="search-note">Some files or sections were not searched. Results may be incomplete.</p> }
        @if (hits().length) {
          <ul>
            @for (item of hits(); track item.folder + '/' + item.name) {
              <li>
                <div class="search-hit">
                  <strong>{{ item.name }}</strong>
                  <small>{{ item.folder || 'Root' }} · {{ item.type }} · {{ formatSize(item.size) }} · Modified {{ item.modifiedAt | date:'yyyy-MM-dd':'UTC' }}</small>
                  @if (item.snippet) { <p>{{ item.snippet }}</p> }
                </div>
                <div class="search-actions">
                  @let type = previewType(item.name);
                  @if (type?.kind === 'pdf') {
                    <a class="button download-one" [href]="mediaPreviewUrl(item.name, item.folder, provider())" target="_blank" rel="noopener noreferrer" [attr.aria-label]="'Preview ' + item.name + ' (opens in a new tab)'">Preview</a>
                  } @else if (type) {
                    <button class="button" type="button" aria-haspopup="dialog" [attr.aria-label]="'Preview ' + item.name" (click)="previewFile.emit({ item, provider: provider() })">Preview</button>
                  }
                  <button class="button" type="button" (click)="open(item.folder)">Open folder</button>
                  <a class="button download-one" [href]="api.downloadUrl(item.name, item.folder, provider())" [attr.download]="item.name">Download</a>
                </div>
              </li>
            }
          </ul>
        } @else if (!running() && !error()) { <p>No matches found in the files searched.</p> }
      </section>
    }
  `,
  styles: `
    :host { display: block; min-width: 0; }
    .file-search, .search-results { min-width: 0; display: grid; gap: 8px; padding: 10px 12px; margin: 8px 0; background: #fff; border: 1px solid var(--line); border-radius: 12px; }
    .search-controls { display: flex; flex-wrap: wrap; gap: 6px; }
    .search-controls input { flex: 1 1 160px; min-width: 0; min-height: 38px; padding: 6px 10px; border: 1px solid var(--line); border-radius: 8px; font: inherit; font-size: 14px; }
    .search-option { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 13px; }
    .search-option label { display: inline-flex; align-items: center; gap: 6px; }
    .format-help { position: relative; display: inline-flex; }
    .format-help button { display: grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--muted); cursor: help; }
    .format-help svg { width: 16px; height: 16px; }
    .format-help [role=tooltip] { position: absolute; z-index: 5; bottom: 100%; right: 0; width: min(190px, 75vw); padding: 8px 10px; border-radius: 7px; background: var(--ink); color: white; font-size: 12px; line-height: 1.4; }
    .search-results h2 { font-size: 16px; overflow-wrap: anywhere; }
    .search-results p, .search-hit { font-size: 13px; overflow-wrap: anywhere; }
    .search-note, small { color: var(--muted); }
    .search-results ul { list-style: none; padding: 0; margin: 0; }
    .search-results li, .search-progress, .search-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    .search-results li { padding: 8px 0; border-top: 1px solid var(--line); }
    .search-hit { display: grid; flex: 1 1 165px; min-width: 0; gap: 3px; }
  `,
})
export class FileSearchComponent implements OnChanges, OnDestroy {
  readonly api = inject(DropfilesApi);
  readonly previewType = previewType;
  readonly mediaPreviewUrl = mediaPreviewUrl;
  readonly provider = input.required<string>();
  readonly folder = input.required<string>();
  readonly showResults = output<boolean>();
  readonly openFolder = output<string>();
  readonly previewFile = output<{ item: FileSearchItem; provider: string }>();
  readonly query = signal('');
  readonly includeContents = signal(false);
  readonly showFormatHelp = signal(false);
  readonly submitted = signal('');
  readonly hits = signal<SearchHit[]>([]);
  readonly status = signal('');
  readonly error = signal('');
  readonly partial = signal(false);
  readonly running = signal(false);
  private controller?: AbortController;

  ngOnChanges(changes: SimpleChanges) {
    if ((changes['provider'] && !changes['provider'].firstChange) || (changes['folder'] && !changes['folder'].firstChange)) this.clear();
  }

  ngOnDestroy() { this.controller?.abort(); }

  async search() {
    const query = this.query().trim(), provider = this.provider(), content = this.includeContents();
    if (query.length < 2 || query.length > 160) return;
    this.controller?.abort();
    const controller = this.controller = new AbortController();
    const signal = controller.signal;
    this.submitted.set(query);
    this.showResults.emit(true);
    this.hits.set([]);
    this.partial.set(false);
    this.error.set('');
    this.running.set(true);
    this.status.set('Searching file names and metadata…');
    try {
      const result = await this.api.searchFiles(query, content, provider, signal);
      if (signal.aborted) return;
      this.hits.set(result.matches);
      this.partial.set(result.partial || result.contentOmitted > 0);
      if (content && result.candidates.length) {
        const { extractSearchText } = await import('./file-content-search');
        const deadline = AbortSignal.timeout(45_000);
        const terms = normalize(query).split(/\s+/);
        for (const [index, item] of result.candidates.entries()) {
          if (signal.aborted) return;
          if (deadline.aborted) { this.partial.set(true); break; }
          this.status.set(`Searching document text (${index + 1} of ${result.candidates.length})…`);
          try {
            const fileSignal = AbortSignal.any([signal, deadline, AbortSignal.timeout(10_000)]);
            const url = this.api.downloadUrl(item.name, item.folder, provider);
            const extracted = await extractSearchText(url, item.name, fileSignal);
            if (signal.aborted) return;
            const documentText = extracted.text.replace(/\s+/g, ' ').trim();
            const text = normalize(documentText);
            const combined = `${normalize(`${item.name} ${item.folder} ${item.type}`)} ${text}`;
            if (text && terms.every(term => combined.includes(term)) && terms.some(term => text.includes(term))) {
              const first = Math.min(...terms.map(term => text.indexOf(term)).filter(pos => pos >= 0));
              const index = Math.max(0, Math.min(documentText.length - 1, first) - 32);
              this.hits.update(hits => [...hits, { ...item, snippet: `${index ? '…' : ''}${documentText.slice(index, index + 150)}${documentText.length > index + 150 ? '…' : ''}` }]);
            }
            if (extracted.partial || !text) this.partial.set(true);
          } catch { if (!signal.aborted) this.partial.set(true); }
        }
      }
    } catch (err) {
      if (!signal.aborted) this.error.set(err instanceof Error ? err.message : 'Could not search files.');
    } finally {
      if (!signal.aborted) { this.running.set(false); this.status.set(''); }
    }
  }

  cancel() {
    this.controller?.abort();
    this.running.set(false);
    this.status.set('Search stopped.');
    this.partial.set(true);
  }

  clear() {
    this.controller?.abort();
    const wasVisible = this.submitted();
    this.submitted.set('');
    this.query.set('');
    this.running.set(false);
    this.status.set('');
    this.error.set('');
    this.partial.set(false);
    this.hits.set([]);
    if (wasVisible) this.showResults.emit(false);
  }

  open(folder: string) { this.clear(); this.openFolder.emit(folder); }

  formatSize(bytes: number) {
    return bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  }
}
