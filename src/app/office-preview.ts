import { ChangeDetectionStrategy, Component, input, OnDestroy, OnInit, signal } from '@angular/core';
import type { OfficeDocument, SheetPreview } from './office-document';

@Component({
  selector: 'app-office-preview',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="office-preview">
      <div class="office-toolbar">
        <span>Read-only preview</span>
        <a class="button download-one" [href]="url()" [attr.download]="filename()">Download file</a>
      </div>
      @if (error()) { <p role="alert">{{ error() }}</p> }
      @if (loading()) { <p role="status">Loading preview…</p> }
      @if (document(); as doc) {
        @if (doc.kind === 'docx') {
          <article class="office-content" aria-label="Document text" tabindex="0">
            @for (block of doc.blocks; track $index) {
              @if ('text' in block) { <p>{{ block.text }}</p> }
              @else {
                <table aria-label="Document table"><tbody>
                  @for (row of block.rows; track $index) {
                    <tr>@for (cell of row; track $index) { <td>{{ cell }}</td> }</tr>
                  }
                </tbody></table>
              }
            } @empty { <p>No previewable text was found.</p> }
          </article>
        } @else {
          <label class="sheet-picker">Sheet
            <select [value]="activeSheet()" [disabled]="loading()" (change)="showSheet($any($event.target).selectedIndex)">
              @for (name of doc.sheets; track $index) { <option [value]="$index">{{ name }}</option> }
            </select>
          </label>
          @if (sheet(); as grid) {
            <div class="office-content" role="region" aria-label="Spreadsheet values" tabindex="0">
              @if (grid.rows.length) {
                <table aria-label="Worksheet values"><tbody>
                  @for (row of grid.rows; track $index) {
                    <tr><th scope="row">{{ $index + 1 }}</th>@for (cell of row; track $index) { <td>{{ cell }}</td> }</tr>
                  }
                </tbody></table>
              } @else { <p>No cell values were found.</p> }
            </div>
          }
        }
        @if (doc.truncated || sheet()?.truncated) { <p>Preview shortened. Download the file for the full contents.</p> }
      }
    </div>
  `,
  styles: `
    .office-preview { display: grid; gap: 10px; width: min(78vw, 760px); padding: 0 12px 12px; font-size: 13px; }
    .office-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .office-content { max-height: 57vh; overflow: auto; border: 1px solid var(--line); border-radius: 8px; padding: 10px; }
    .office-content p { margin: 0 0 8px; min-height: 1em; white-space: pre-wrap; overflow-wrap: anywhere; }
    .office-content table { border-collapse: collapse; margin-bottom: 8px; }
    .office-content td, .office-content th { border: 1px solid var(--line); min-width: 36px; padding: 5px 8px; white-space: pre-wrap; overflow-wrap: anywhere; max-width: 30ch; text-align: start; }
    .office-content th { color: var(--muted); background: var(--bg); }
    .sheet-picker { display: flex; gap: 8px; align-items: center; }
    .sheet-picker select { min-width: 0; max-width: 85%; font: inherit; }
  `,
})
export class OfficePreviewComponent implements OnInit, OnDestroy {
  readonly filename = input.required<string>();
  readonly url = input.required<string>();
  readonly kind = input.required<'docx' | 'xlsx'>();
  readonly loading = signal(true);
  readonly error = signal('');
  readonly document = signal<OfficeDocument | null>(null);
  readonly activeSheet = signal(0);
  readonly sheet = signal<SheetPreview | null>(null);
  private readonly abort = new AbortController();

  async ngOnInit() {
    try {
      const { fetchOfficeDocument } = await import('./office-document');
      if (this.abort.signal.aborted) return;
      const doc = await fetchOfficeDocument(this.url(), this.kind(), this.abort.signal);
      if (this.abort.signal.aborted) return;
      this.document.set(doc);
      if (doc.kind === 'xlsx') await this.showSheet(0);
    } catch (err) { this.fail(err); }
    finally { this.loading.set(false); }
  }

  async showSheet(index: number) {
    const doc = this.document();
    if (doc?.kind !== 'xlsx' || this.abort.signal.aborted) return;
    this.activeSheet.set(index);
    this.sheet.set(null);
    this.error.set('');
    this.loading.set(true);
    try {
      const data = await doc.loadSheet(index);
      if (!this.abort.signal.aborted) this.sheet.set(data);
    } catch (err) { this.fail(err); }
    finally { this.loading.set(false); }
  }

  ngOnDestroy() { this.abort.abort(); }

  private fail(err: unknown) {
    if (!this.abort.signal.aborted) {
      const message = err instanceof Error && (/^This (?:Office )?file |^Could not retrieve this file/.test(err.message)) ? err.message :
        'This Office file couldn’t be previewed. It may be damaged or password-protected.';
      this.error.set(message);
    }
  }
}
