import { ChangeDetectionStrategy, Component, ElementRef, input, OnDestroy, OnInit, signal, viewChild } from '@angular/core';
import type { EbookPreview } from './file-content-search';

@Component({
  selector: 'app-ebook-preview',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="ebook-preview">
      <div class="ebook-toolbar">
        <small>Read-only text preview</small>
        <a class="button download-one" [href]="url()" [attr.download]="filename()">Download book</a>
      </div>
      @if (book(); as reader) {
        <nav class="ebook-toolbar ebook-navigation" aria-label="Book navigation">
          <button class="button" type="button" (click)="goTo(0)" [disabled]="index() === 0 || loading()" [attr.aria-label]="'First ' + reader.sectionLabel.toLowerCase()">First</button>
          <button class="button" type="button" (click)="goTo(index() - 1)" [disabled]="index() === 0 || loading()">Previous</button>
          <span aria-live="polite">{{ reader.sectionLabel }} {{ index() + 1 }} of {{ reader.sectionCount }}</span>
          <button class="button" type="button" (click)="goTo(index() + 1)" [disabled]="index() + 1 === reader.sectionCount || loading()">Next</button>
          <button class="button" type="button" (click)="goTo(reader.sectionCount - 1)" [disabled]="index() + 1 === reader.sectionCount || loading()" [attr.aria-label]="'Last ' + reader.sectionLabel.toLowerCase()">Last</button>
        </nav>
        @if (reader.partial || section()?.partial) { <p class="ebook-note">Preview shortened. Download the book for the full contents.</p> }
      }
      @if (error()) { <p role="alert">{{ error() }}</p> }
      @if (loading()) { <p role="status">Loading text…</p> }
      @if (section(); as page) {
        <article #sectionBody class="ebook-text" aria-label="Book text" tabindex="0">{{ page.text || 'No previewable text in this section.' }}</article>
      }
    </div>
  `,
  styles: `
    .ebook-preview { display: grid; gap: 10px; width: min(78vw, 650px); padding: 0 12px 12px; font-size: 13px; }
    .ebook-toolbar { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 6px; }
    .ebook-toolbar small, .ebook-note { color: var(--muted); }
    @media (max-width: 550px) {
      .ebook-navigation { justify-content: center; }
      .ebook-navigation span { order: -1; width: 100%; text-align: center; }
      .ebook-navigation .button { padding-inline: 8px; }
    }
    .ebook-text { max-height: 56vh; overflow: auto; padding: 12px; border: 1px solid var(--line); border-radius: 8px; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 15px; line-height: 1.65; }
  `,
})
export class EbookPreviewComponent implements OnInit, OnDestroy {
  readonly filename = input.required<string>();
  readonly url = input.required<string>();
  readonly format = input.required<'epub' | 'mobi'>();
  readonly loading = signal(true);
  readonly error = signal('');
  readonly index = signal(0);
  readonly book = signal<EbookPreview | null>(null);
  readonly section = signal<Awaited<ReturnType<EbookPreview['readSection']>> | null>(null);
  private readonly sectionBody = viewChild<ElementRef<HTMLElement>>('sectionBody');
  private readonly abort = new AbortController();

  async ngOnInit() {
    const signal = this.abort.signal;
    try {
      const { loadEbookPreview } = await import('./file-content-search');
      signal.throwIfAborted();
      const book = await loadEbookPreview(this.url(), this.format(), signal);
      if (signal.aborted) return;
      this.book.set(book);
      await this.goTo(0);
    } catch (error) {
      if (!signal.aborted) this.error.set(error instanceof Error && /^(This file is too large|Could not retrieve this file)/.test(error.message)
        ? error.message : 'This book couldn’t be previewed. It may be protected, damaged, or use an unsupported format.');
    } finally { this.loading.set(false); }
  }

  async goTo(index: number) {
    const book = this.book(), signal = this.abort.signal;
    if (!book || signal.aborted || index < 0 || index >= book.sectionCount) return;
    this.loading.set(true);
    this.error.set('');
    this.index.set(index);
    this.section.set(null);
    try {
      const section = await book.readSection(index);
      if (!signal.aborted) {
        this.section.set(section);
        const body = this.sectionBody();
        if (body) body.nativeElement.scrollTop = 0;
      }
    } catch {
      if (!signal.aborted) this.error.set('This section couldn’t be previewed. Try another section or download the book.');
    } finally { this.loading.set(false); }
  }

  ngOnDestroy() { this.abort.abort(); }
}
