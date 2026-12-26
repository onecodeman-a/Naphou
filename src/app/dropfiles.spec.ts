import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DropfilesComponent } from './dropfiles';
import { DropfilesApi, TrashItem } from './dropfiles-api';
import { AuthApi } from './auth-api';

const image = { name: 'beach photo.png', size: 256 };
const photo = new File(['photo'], image.name, { type: 'image/png' });
const notes = new File(['notes'], 'notes.txt', { type: 'text/plain' });

let fixture: ComponentFixture<DropfilesComponent>;
let app: DropfilesComponent;
const trashApi = { trash: vi.fn<DropfilesApi['trash']>(), fileTrashAction: vi.fn<DropfilesApi['fileTrashAction']>() };
const searchApi = { searchFiles: vi.fn<DropfilesApi['searchFiles']>() };
let api: { images: ReturnType<typeof vi.fn<DropfilesApi['images']>>; folderTree: ReturnType<typeof vi.fn<DropfilesApi['folderTree']>>; folderChildren: ReturnType<typeof vi.fn<DropfilesApi['folderChildren']>>; folderSizes: ReturnType<typeof vi.fn<DropfilesApi['folderSizes']>>; settings: ReturnType<typeof vi.fn<DropfilesApi['settings']>>; state: ReturnType<typeof vi.fn<DropfilesApi['state']>>; shareState: ReturnType<typeof vi.fn<DropfilesApi['shareState']>>; setShare: ReturnType<typeof vi.fn<DropfilesApi['setShare']>>; saveState: ReturnType<typeof vi.fn<DropfilesApi['saveState']>>; links: ReturnType<typeof vi.fn<DropfilesApi['links']>>; saveLink: ReturnType<typeof vi.fn<DropfilesApi['saveLink']>>; updateLink: ReturnType<typeof vi.fn<DropfilesApi['updateLink']>>; deleteLinks: ReturnType<typeof vi.fn<DropfilesApi['deleteLinks']>>; upload: ReturnType<typeof vi.fn<DropfilesApi['upload']>>; group: ReturnType<typeof vi.fn<DropfilesApi['group']>>; deleteFiles: ReturnType<typeof vi.fn<DropfilesApi['deleteFiles']>>; downloadUrl: DropfilesApi['downloadUrl']; downloadZip: ReturnType<typeof vi.fn<DropfilesApi['downloadZip']>> };
const element = <T extends HTMLElement>(selector: string) => fixture.nativeElement.querySelector(selector) as T;

beforeEach(() => {
  trashApi.trash.mockReset().mockResolvedValue([]);
  trashApi.fileTrashAction.mockReset().mockImplementation(async key => ({ changed: [key] }));
  searchApi.searchFiles.mockReset().mockResolvedValue({ matches: [], candidates: [], partial: false, contentOmitted: 0 });
  api = {
    images: vi.fn<DropfilesApi['images']>().mockResolvedValue({ folder: 'saved-files', images: [], folders: [] }),
    folderTree: vi.fn<DropfilesApi['folderTree']>().mockResolvedValue([]),
    folderChildren: vi.fn<DropfilesApi['folderChildren']>().mockResolvedValue([]),
    folderSizes: vi.fn<DropfilesApi['folderSizes']>().mockResolvedValue({ total: 0, folders: {}, tree: [] }),
    settings: vi.fn<DropfilesApi['settings']>().mockResolvedValue({ uploadFolder: '/tmp/uploads', database: '/tmp/uploads/.dropfiles-data.sqlite', storageLocations: [{ key: 'uploadFolder', label: 'Files and folders', path: '/tmp/uploads' }, { key: 'database', label: 'SQLite database (links, metadata, app state)', path: '/tmp/uploads/.dropfiles-data.sqlite' }] }),
    state: vi.fn<DropfilesApi['state']>().mockResolvedValue({}),
    shareState: vi.fn<DropfilesApi['shareState']>().mockImplementation(async key => ({ key, enabled: false })),
    setShare: vi.fn<DropfilesApi['setShare']>().mockImplementation(async (key, enabled) => ({ key, enabled })),
    saveState: vi.fn<DropfilesApi['saveState']>().mockImplementation(async state => state),
    links: vi.fn<DropfilesApi['links']>().mockResolvedValue([]),
    saveLink: vi.fn<DropfilesApi['saveLink']>().mockImplementation(async url => ({ url, title: url })),
    updateLink: vi.fn<DropfilesApi['updateLink']>().mockImplementation(async (_original, url, title) => ({ url, title })),
    deleteLinks: vi.fn<DropfilesApi['deleteLinks']>().mockImplementation(async urls => urls),
    downloadUrl: vi.fn((name, folder = '') => `/api/download?name=${encodeURIComponent(name)}${folder ? `&folder=${encodeURIComponent(folder)}` : ''}`),
    downloadZip: vi.fn<DropfilesApi['downloadZip']>().mockResolvedValue(new Blob(['zip'])),
    deleteFiles: vi.fn<DropfilesApi['deleteFiles']>().mockImplementation(async (_folder, names) => ({ moved: names, failed: [] })), 
    upload: vi.fn<DropfilesApi['upload']>().mockImplementation(async file => ({ name: file.name })),
    group: vi.fn<DropfilesApi['group']>().mockImplementation(async (_source, _target, moved) => ({ moved, failed: [] })),
  };
  vi.stubGlobal('URL', Object.assign(class extends URL {}, {
    createObjectURL: vi.fn().mockReturnValue('blob:preview'),
    revokeObjectURL: vi.fn(),
  }));
  TestBed.configureTestingModule({ imports: [DropfilesComponent], providers: [
    { provide: DropfilesApi, useValue: Object.assign(api, trashApi, searchApi) },
    { provide: AuthApi, useValue: { status: vi.fn().mockResolvedValue({ authenticated: true, mustChangePassword: false }), login: vi.fn(), changePassword: vi.fn(), logout: vi.fn() } },
  ] });
  fixture = TestBed.createComponent(DropfilesComponent);
  app = fixture.componentInstance;
});

afterEach(() => { fixture.destroy(); vi.unstubAllGlobals(); vi.useRealTimers(); });

async function openPage() {
  for (let round = 0; round < 4; round++) {
    fixture.detectChanges();
    await fixture.whenStable();
  }
  fixture.detectChanges();
}

function addThrough(selector: string, type: 'drop' | 'change', files: File[]) {
  const target = element(selector);
  const event = new Event(type, { bubbles: true, cancelable: true });
  if (type === 'drop') {
    Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], items: [], files } });
  } else {
    Object.defineProperty(target, 'files', { value: files });
  }
  target.dispatchEvent(event);
  fixture.detectChanges();
}

describe('Dropfiles', () => {
  describe('file sort direction', () => {
    beforeEach(() => {
      window.localStorage.removeItem('dropfiles-sort-mode');
      window.localStorage.removeItem('dropfiles-sort-direction');
    });
    afterEach(() => {
      window.localStorage.removeItem('dropfiles-sort-mode');
      window.localStorage.removeItem('dropfiles-sort-direction');
    });

    it.each([
      ['name', ['Alpha.txt', 'bravo.png', 'charlie.pdf']],
      ['size', ['bravo.png', 'charlie.pdf', 'Alpha.txt']],
      ['created', ['bravo.png', 'charlie.pdf', 'Alpha.txt']],
      ['modified', ['charlie.pdf', 'Alpha.txt', 'bravo.png']],
      ['type', ['charlie.pdf', 'bravo.png', 'Alpha.txt']],
    ] as const)('sorts %s ascending and descending without mutating entries', (mode, ascending) => {
      const entries = [
        { saved: true, file: { name: 'Alpha.txt', size: 30, createdAt: 30, modifiedAt: 20 } },
        { saved: true, file: { name: 'bravo.png', size: 10, createdAt: 10, modifiedAt: 30 } },
        { saved: true, file: { name: 'charlie.pdf', size: 20, createdAt: 20, modifiedAt: 10 } },
      ];
      app.entries.set(entries);
      app.sortMode.set(mode);
      app.sortDirection.set('asc');
      expect(app.sortedEntries().map(entry => entry.file.name)).toEqual(ascending);
      app.sortDirection.set('desc');
      expect(app.sortedEntries().map(entry => entry.file.name)).toEqual([...ascending].reverse());
      expect(app.entries()).toEqual(entries);
      expect(app.entries().map(entry => entry.file.name)).toEqual(['Alpha.txt', 'bravo.png', 'charlie.pdf']);
    });

    it('keeps folders ahead of sorted files in both views of a mixed folder', async () => {
      api.folderChildren.mockResolvedValue([{ path: 'Zulu', depth: 0 }, { path: 'Beta', depth: 0 }]);
      api.images.mockResolvedValue({ folder: 'root', folders: ['Zulu', 'Beta'], images: [], files: [{ name: 'a.txt', size: 20 }, { name: 'z.txt', size: 5 }] });
      await openPage();
      const names = () => Array.from(fixture.nativeElement.querySelectorAll('.queue .subfolder-name, .queue .file-name'), (row: Element) => row.textContent);
      expect(names()).toEqual(['Beta', 'Zulu', 'a.txt', 'z.txt']);
      app.toggleSortDirection(); fixture.detectChanges();
      expect(names()).toEqual(['Zulu', 'Beta', 'z.txt', 'a.txt']);
      app.setViewMode('tiles'); app.setSortMode('size'); fixture.detectChanges();
      expect(names()).toEqual(['Beta', 'Zulu', 'a.txt', 'z.txt']);
      app.toggleSortDirection(); fixture.detectChanges();
      expect(names()).toEqual(['Beta', 'Zulu', 'z.txt', 'a.txt']);
    });

    it('toggles direction from the toolbar and persists it across sort methods', async () => {
      await openPage();
      const toggle = element<HTMLButtonElement>('.sort-direction');
      expect(toggle.getAttribute('aria-label')).toContain('Sort order: ascending');
      toggle.click();
      fixture.detectChanges();
      expect(app.sortDirection()).toBe('desc');
      expect(toggle.getAttribute('aria-label')).toContain('Sort order: descending');
      expect(window.localStorage.getItem('dropfiles-sort-direction')).toBe('desc');
      app.setSortMode('size');
      expect(app.sortDirection()).toBe('desc');
      toggle.click();
      expect(app.sortDirection()).toBe('asc');
      expect(window.localStorage.getItem('dropfiles-sort-direction')).toBe('asc');
    });

    it('restores the saved sort mode and direction', async () => {
      window.localStorage.setItem('dropfiles-sort-mode', 'size');
      window.localStorage.setItem('dropfiles-sort-direction', 'asc');
      await openPage();
      expect(app.sortMode()).toBe('size');
      expect(app.sortDirection()).toBe('asc');
    });

    it('preserves legacy descending order for saved numeric sorts without a saved direction', async () => {
      window.localStorage.setItem('dropfiles-sort-mode', 'created');
      await openPage();
      expect(app.sortDirection()).toBe('desc');
    });

    it('returns to page one when the sort mode or direction changes', () => {
      app.entries.set(Array.from({ length: 25 }, (_, index) => ({ saved: true, file: { name: `${index}.txt`, size: index } })));
      app.setFilePage(2);
      app.setSortMode('size');
      expect(app.filePage()).toBe(1);
      app.setFilePage(2);
      app.toggleSortDirection();
      expect(app.filePage()).toBe(1);
    });
  });

  describe('one-click note copying', () => {
    let clipboardDescriptor: PropertyDescriptor | undefined;
    let commandDescriptor: PropertyDescriptor | undefined;
    const note = { id: 77, text: '# Full note\n\n' + 'x'.repeat(180) + '\n**Markdown** and Unicode 😀' };
    const setClipboard = (value: unknown) => Object.defineProperty(navigator, 'clipboard', { configurable: true, value });
    const setCommand = (value: unknown) => Object.defineProperty(document, 'execCommand', { configurable: true, value });

    beforeEach(() => {
      clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      commandDescriptor = Object.getOwnPropertyDescriptor(document, 'execCommand');
      api.links.mockResolvedValue([note]);
    });
    afterEach(() => {
      if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
      else Reflect.deleteProperty(navigator, 'clipboard');
      if (commandDescriptor) Object.defineProperty(document, 'execCommand', commandDescriptor);
      else Reflect.deleteProperty(document, 'execCommand');
      vi.useRealTimers();
    });

    it('copies the full stored plain text in one click, not the preview, HTML or share link', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      setClipboard({ writeText });
      await openPage();
      app.setTab('links'); fixture.detectChanges();
      const button = element<HTMLButtonElement>('button[aria-label="Copy note text"]');
      expect(button.textContent).toBe('Copy');
      expect(writeText).not.toHaveBeenCalled();
      button.click();
      await fixture.whenStable(); fixture.detectChanges();
      expect(writeText).toHaveBeenCalledExactlyOnceWith(note.text);
      expect(app.notePreview(note.text)).not.toBe(note.text);
      expect(app.links()).toEqual([note]);
      expect(api.setShare).not.toHaveBeenCalled();
      expect(api.saveLink).not.toHaveBeenCalled();
      expect(button.textContent).toBe('Copied');
      expect(app.notice()).toEqual({ text: 'Note text copied.', error: false });
    });

    it('copies on HTTP LAN browsers without the Clipboard API and restores keyboard focus', async () => {
      setClipboard(undefined);
      let value = '';
      const command = vi.fn(() => { value = (document.activeElement as HTMLTextAreaElement).value; return true; });
      setCommand(command);
      await openPage();
      app.setTab('links'); fixture.detectChanges();
      const button = element<HTMLButtonElement>('button[aria-label="Copy note text"]');
      button.focus(); button.click();
      await fixture.whenStable(); fixture.detectChanges();
      expect(command).toHaveBeenCalledExactlyOnceWith('copy');
      expect(value).toBe(note.text);
      expect(document.activeElement).toBe(button);
      expect(document.querySelector('.clipboard-copy-buffer')).toBeNull();
      expect(app.copiedNoteId()).toBe(note.id);
    });

    it('falls back when browser clipboard permission is denied', async () => {
      const writeText = vi.fn().mockRejectedValue(new Error('Permission denied'));
      setClipboard({ writeText });
      const command = vi.fn().mockReturnValue(true);
      setCommand(command);
      await openPage();
      await app.copyNote(note);
      expect(writeText).toHaveBeenCalledWith(note.text);
      expect(command).toHaveBeenCalledWith('copy');
      expect(app.notice().error).toBe(false);
    });

    it('reports failure honestly and removes temporary text when both methods fail', async () => {
      setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('Denied')) });
      setCommand(vi.fn().mockReturnValue(false));
      await openPage();
      await app.copyNote(note);
      expect(app.copiedNoteId()).toBeNull();
      expect(app.copyingNoteId()).toBeNull();
      expect(app.notice()).toMatchObject({ error: true });
      expect(app.notice().text).toContain('copy it manually');
      expect(document.querySelector('.clipboard-copy-buffer')).toBeNull();
      expect(app.links()).toEqual([note]);
    });

    it('prevents overlapping copies and clears success feedback after two seconds', async () => {
      let finish!: () => void;
      const writeText = vi.fn().mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
      setClipboard({ writeText });
      await openPage();
      vi.useFakeTimers();
      const copying = app.copyNote(note);
      await app.copyNote({ id: 78, text: 'Another note' });
      expect(writeText).toHaveBeenCalledExactlyOnceWith(note.text);
      expect(app.copyingNoteId()).toBe(note.id);
      finish(); await copying;
      expect(app.copiedNoteId()).toBe(note.id);
      expect(app.copyingNoteId()).toBeNull();
      await vi.advanceTimersByTimeAsync(2000);
      expect(app.copiedNoteId()).toBeNull();
    });
  });

  it('fades out success messages after three seconds but keeps errors visible', async () => {
    await openPage();
    vi.useFakeTimers();
    app.notice.set({ text: 'File renamed.', error: false }); fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(2999); fixture.detectChanges();
    expect(element('#message').classList).not.toContain('fading');
    await vi.advanceTimersByTimeAsync(1); fixture.detectChanges();
    expect(element('#message').classList).toContain('fading');
    await vi.advanceTimersByTimeAsync(300);
    expect(app.notice().text).toBe('');

    app.notice.set({ text: 'Could not rename the file.', error: true }); fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(10000); fixture.detectChanges();
    expect(app.notice().text).toBe('Could not rename the file.');
    expect(element('#message').classList).not.toContain('fading');
  });

  it('opens the rename dialog from the file action and submits the new name', async () => {
    api.images.mockResolvedValue({ folder: 'saved-files', images: [], files: [{ name: 'a.txt', size: 1, image: false }] });
    const renameFile = vi.fn().mockResolvedValue({ name: 'renamed.txt' });
    Object.assign(api, { renameFile });
    await openPage();
    const dialog = element<HTMLDialogElement>('dialog:has(input[aria-label="New file name"])');
    const showModal = vi.fn(() => { dialog.open = true; });
    const close = vi.fn();
    dialog.showModal = showModal;
    dialog.close = close;
    element<HTMLButtonElement>('button[aria-label="Rename a.txt"]').click();
    fixture.detectChanges();
    expect(showModal).toHaveBeenCalledOnce();
    const input = element<HTMLInputElement>('input[aria-label="New file name"]');
    expect(input.value).toBe('a.txt');
    input.value = 'renamed.txt';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    fixture.detectChanges();
    dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(renameFile).toHaveBeenCalledWith('', 'a.txt', 'renamed.txt');
    expect(close).toHaveBeenCalledOnce();
    expect(element('.file-name').textContent).toBe('renamed.txt');
  });

  it('restores and saves the selected tab, folder, and file view', async () => {
    api.state.mockResolvedValue({ tab: 'links', folder: 'Trips', view: 'tiles' });
    await openPage();
    expect(app.activeTab()).toBe('links');
    expect(app.currentFolder()).toBe('Trips');
    expect(app.viewMode()).toBe('tiles');
    expect(api.images).toHaveBeenCalledWith('Trips');
    app.setTab('files');
    app.setViewMode('list');
    await fixture.whenStable();
    expect(api.saveState).toHaveBeenLastCalledWith({ tab: 'files', folder: 'Trips', view: 'list', provider: 'local' });
  });

  it('saves folder selection immediately before the folder listing finishes loading', async () => {
    await openPage();
    let finish = (_value: any) => {};
    api.images.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const pending = app.openFolder('Trips');
    expect(api.saveState).toHaveBeenLastCalledWith({ tab: 'files', folder: 'Trips', view: 'list', provider: 'local' });
    finish({ folder: 'saved-files', images: [], files: [], folders: ['Trips'] });
    await pending;
  });

  it('selects the persisted folder in the folder sidebar', async () => {
    api.folderChildren.mockImplementation(async (folder = '') => folder ? [] : [{ path: 'Other', depth: 0 }, { path: 'Trips', depth: 0 }]);
    api.state.mockResolvedValue({ tab: 'files', folder: 'Trips', view: 'list' });
    api.images.mockResolvedValue({ folder: 'saved-files', images: [], files: [], folders: ['Other', 'Trips'] });
    await openPage();
    expect(element<HTMLButtonElement>('.folder-navigation [aria-current="location"]').textContent).toContain('Trips');
    expect(element('.folder-picker')).toBeNull();
    expect(element('[aria-label="Folder settings"]')).not.toBeNull();
  });

  it('opens a direct subfolder from the file pane when the parent has no files', async () => {
    api.state.mockResolvedValue({ tab: 'files', folder: 'Videos', view: 'list' });
    api.images.mockImplementation(async folder => ({ folder: 'saved-files', files: [], images: [], folders: folder === 'Videos' ? ['Trips'] : [] }));
    await openPage();
    const child = element<HTMLButtonElement>('.current-subfolders button');
    expect(child.textContent).toContain('Trips');
    expect(element('#queue-title').textContent?.trim()).toBe('Subfolders 1');
    expect(element<HTMLElement>('.sort-control').hidden).toBe(true);
    expect(element<HTMLElement>('[aria-label="File view"]').hidden).toBe(true);
    expect(element<HTMLElement>('#empty').hidden).toBe(true);
    child.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(api.images).toHaveBeenLastCalledWith('Videos/Trips');
    expect(element('.current-subfolders')).toBeNull();
    expect(element<HTMLElement>('#empty').hidden).toBe(false);
  });

  it('expands and collapses folder branches without navigating', async () => {
    api.folderChildren.mockImplementation(async (folder = '') => {
      if (!folder) return [{ path: 'Trips', depth: 0 }, { path: 'Work', depth: 0 }];
      if (folder === 'Trips') return [{ path: 'Trips/Photos', depth: 1 }];
      if (folder === 'Trips/Photos') return [{ path: 'Trips/Photos/Day one', depth: 2 }];
      return [];
    });
    api.images.mockResolvedValue({ folder: 'saved-files', images: [], files: [], folders: ['Trips', 'Work'] });
    await openPage();
    const links = (path: string) => element(`.folder-link[title="${path}"]`);
    const click = async (selector: string) => {
      element<HTMLButtonElement>(selector).click();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    expect(links('Trips/Photos')).toBeNull();
    expect(api.folderChildren).toHaveBeenCalledWith('');
    await click('[aria-label="Expand Trips"]');
    expect(api.folderChildren).toHaveBeenCalledWith('Trips');
    expect(links('Trips/Photos')).not.toBeNull();
    expect(links('Trips/Photos/Day one')).toBeNull();
    await click('[aria-label="Expand Trips/Photos"]');
    expect(links('Trips/Photos/Day one')).not.toBeNull();
    await click('[aria-label="Collapse Trips"]');
    expect(links('Trips/Photos')).toBeNull();
    expect(links('Work')).not.toBeNull();
    expect(api.images).toHaveBeenCalledTimes(1);
    await click('.folder-sidebar-toggle');
    expect(element<HTMLElement>('#folder-tree').hidden).toBe(true);
    await click('.folder-sidebar-toggle');
    expect(element<HTMLElement>('#folder-tree').hidden).toBe(false);
  });

  it('moves selected files to Trash and retains entries when a NAS action fails', async () => {
    vi.stubGlobal('confirm', vi.fn().mockReturnValue(true));
    api.images.mockResolvedValue({ folder: 'saved-files', images: [image] });
    const item: TrashItem = { kind: 'file', key: 'file:fixture', label: image.name, deletedAt: '2026-01-01', destination: 'Test NAS', provider: 'nas', folder: 'photos', state: 'ready' };
    await openPage();
    trashApi.trash.mockResolvedValue([item]);
    app.selectAll(true);
    await app.deleteSelected();
    expect(api.deleteFiles).toHaveBeenCalledWith('', [image.name]);
    expect(app.entries()).toEqual([]);
    expect(app.trash()).toEqual([item]);
    app.setTab('trash');
    await fixture.whenStable();
    fixture.detectChanges();
    expect(element('.trash-items').textContent).toContain('Test NAS · photos');
    trashApi.fileTrashAction.mockRejectedValueOnce(new Error('NAS unavailable'));
    element<HTMLInputElement>('.trash-items input').click();
    await app.applyTrashAction('restore');
    expect(app.trash()).toEqual([item]);
    expect(app.notice().text).toContain('NAS unavailable');
    await app.applyTrashAction('restore');
    expect(trashApi.fileTrashAction).toHaveBeenLastCalledWith(item.key, 'restore');
    expect(app.trash()).toEqual([]);
    expect(api.images).toHaveBeenCalledTimes(1);
  });

  it('confirms Trash actions and excludes unchecked or pending files as appropriate', async () => {
    const confirmAction = vi.fn().mockReturnValue(false);
    vi.stubGlobal('confirm', confirmAction);
    await openPage();
    const file = { kind: 'file', provider: 'nas', destination: 'NAS', folder: '', state: 'ready', deletedAt: '', label: 'A', key: 'file:a' } as const;
    app.trash.set([file, { ...file, label: 'B', key: 'file:b' }, { ...file, key: 'file:pending', state: 'pending' }]);
    app.toggleTrash(file.key, true);
    await app.applyTrashAction('restore');
    await app.applyTrashAction('purge');
    await app.applyTrashAction('purge', true);
    expect(confirmAction).toHaveBeenCalledTimes(3);
    expect(trashApi.fileTrashAction).not.toHaveBeenCalled();
    confirmAction.mockReturnValue(true);
    await app.applyTrashAction('purge');
    expect(trashApi.fileTrashAction.mock.calls).toEqual([['file:a', 'purge']]);
    await app.applyTrashAction('purge', true);
    expect(trashApi.fileTrashAction.mock.calls).toEqual([['file:a', 'purge'], ['file:b', 'purge']]);
    expect(app.trash().map(item => item.key)).toEqual(['file:pending']);
  });

  it('opens the ancestors of a restored nested folder', async () => {
    api.folderChildren.mockImplementation(async (folder = '') => {
      if (!folder) return [{ path: 'Trips', depth: 0 }];
      if (folder === 'Trips') return [{ path: 'Trips/Photos', depth: 1 }];
      return [];
    });
    api.state.mockResolvedValue({ tab: 'files', folder: 'Trips/Photos', view: 'list' });
    api.images.mockResolvedValue({ folder: 'saved-files', images: [], files: [], folders: [] });
    await openPage();
    for (let round = 0; round < 4; round++) {
      fixture.detectChanges();
      await fixture.whenStable();
    }
    fixture.detectChanges();
    expect(element('[aria-label="Collapse Trips"]').getAttribute('aria-expanded')).toBe('true');
    expect(element('.folder-navigation [aria-current="location"]').textContent).toContain('Photos');
  });

  it('starts the Settings folder sizes tree collapsed on each visit', async () => {
    api.folderSizes.mockResolvedValue({ total: 12, folders: { Trips: 12, 'Trips/Photos': 12 }, tree: [{ path: 'Trips', depth: 0 }, { path: 'Trips/Photos', depth: 1 }] });
    await openPage();
    const visit = async () => { app.setTab('settings'); await fixture.whenStable(); fixture.detectChanges(); };
    const rows = () => fixture.nativeElement.querySelectorAll('.folder-sizes li').length;
    await visit();
    expect(rows()).toBe(1);
    element<HTMLButtonElement>('.folder-sizes button').click(); fixture.detectChanges();
    expect(rows()).toBe(2);
    element<HTMLButtonElement>('.folder-sizes li:nth-child(2) button').click(); fixture.detectChanges();
    expect(rows()).toBe(3);
    app.setTab('files'); await visit();
    expect(rows()).toBe(1);
    expect(element('.folder-sizes button').getAttribute('aria-expanded')).toBe('false');
  });

  it('shows server storage locations and folder sizes on the settings page', async () => {
    await openPage();
    app.setTab('settings');
    await fixture.whenStable();
    fixture.detectChanges();
    const details = Array.from(fixture.nativeElement.querySelectorAll('.settings-panel .storage-location-card')) as HTMLElement[];
    expect(details.map(row => row.querySelector('strong')?.textContent)).toEqual([
      'Files and folders',
      'SQLite database (links, metadata, app state)',
    ]);
    expect(details.map(row => row.querySelector('code')?.textContent)).toEqual([
      '/tmp/uploads',
      '/tmp/uploads/.dropfiles-data.sqlite',
    ]);
  });

  it('downloads multiple selected files as one zip archive', async () => {
    api.images.mockResolvedValue({ folder: 'saved-files', images: [], files: [{ name: 'a.txt', size: 1, image: false }, { name: 'b.txt', size: 2, image: false }] });
    await openPage();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    app.selectAll(true);
    await app.downloadSelected();
    expect(api.downloadZip).toHaveBeenCalledWith('', ['a.txt', 'b.txt']);
    expect(URL.createObjectURL).toHaveBeenCalled();
    expect(click).toHaveBeenCalledOnce();
    click.mockRestore();
  });

  it('shows files in pages of twenty with first, last, and adjacent navigation', async () => {
    await openPage();
    app.addFiles(Array.from({ length: 45 }, (_, i) => new File([String(i)], `file-${i}.txt`)));
    fixture.detectChanges();
    const button = (name: string) => element<HTMLButtonElement>(`.pagination [aria-label="${name} page"]`);
    const pageInput = () => element<HTMLInputElement>('.pagination [aria-label="Go to page"]');
    const go = (name: string, page: number, count: number) => {
      button(name).click();
      fixture.detectChanges();
      expect(pageInput().value).toBe(String(page));
      expect(element('.pagination-status').textContent).toContain(`Page ${page} of 3`);
      expect(fixture.nativeElement.querySelectorAll('#file-list > li')).toHaveLength(count);
    };
    expect(pageInput().value).toBe('3');
    expect(element('.pagination-status').textContent).toContain('Page 3 of 3');
    expect(button('Last').disabled).toBe(true);
    go('First', 1, 20);
    expect(button('First').disabled).toBe(true);
    expect(button('Previous').disabled).toBe(true);
    go('Last', 3, 5);
    expect(button('Next').disabled).toBe(true);
    go('Previous', 2, 20);
    go('Next', 3, 5);
  });

  it('rebinds SMB row names and actions for Next and typed page jumps', async () => {
    const extensions = ['txt', 'jpg', 'pdf', 'mp4', 'docx', 'epub'];
    const files = Array.from({ length: 89 }, (_, i) => ({
      id: `id-${i}`, provider: 'nas', size: 1024, image: i % 6 === 1,
      name: `${String(i).padStart(3, '0')}.${extensions[i % 6]}`,
    }));
    api.state.mockResolvedValue({ provider: 'nas' });
    api.images.mockResolvedValue({ folder: 'archive', folders: [], files, images: [] });
    await openPage();
    const firstRow = element('.file-row');
    const checkPage = (page: number) => {
      const names = files.slice((page - 1) * 20, page * 20).map(file => file.name);
      const rows = Array.from(fixture.nativeElement.querySelectorAll('.file-row')) as HTMLElement[];
      expect(rows[0]).toBe(firstRow);
      expect(element('.pagination-status').textContent).toContain(`Page ${page} of 5`);
      expect(rows.map(row => row.querySelector('.file-name')?.textContent)).toEqual(names);
      expect(rows.map(row => row.querySelector('a[download]')?.getAttribute('download'))).toEqual(names);
    };
    element('[aria-label="Next page"]').click();
    fixture.detectChanges();
    checkPage(2);
    element<HTMLInputElement>('.file-row input[type="checkbox"]').click();
    fixture.detectChanges();
    expect([...app.selected()].map(entry => entry.file.name)).toEqual([files[20].name]);
    const input = element<HTMLInputElement>('[aria-label="Go to page"]');
    input.value = '5';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    fixture.detectChanges();
    checkPage(5);
    expect(element<HTMLInputElement>('.file-row input[type="checkbox"]').checked).toBe(false);
  });

  it('jumps to a typed page and ignores invalid page numbers', async () => {
    await openPage();
    app.addFiles(Array.from({ length: 45 }, (_, i) => new File([String(i)], `file-${i}.txt`)));
    fixture.detectChanges();
    const pageInput = () => element<HTMLInputElement>('.pagination [aria-label="Go to page"]');
    const jump = (value: string) => {
      pageInput().value = value;
      pageInput().dispatchEvent(new Event('input', { bubbles: true }));
      fixture.detectChanges();
      pageInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      fixture.detectChanges();
    };
    jump('2');
    expect(pageInput().value).toBe('2');
    expect(element('.pagination-status').textContent).toContain('Page 2 of 3');
    expect(fixture.nativeElement.querySelectorAll('#file-list > li')).toHaveLength(20);
    for (const value of ['', '0', '4', '1.5', 'two']) {
      jump(value);
      expect(pageInput().value).toBe('2');
      expect(element('.pagination-status').textContent).toContain('Page 2 of 3');
      expect(fixture.nativeElement.querySelectorAll('#file-list > li')).toHaveLength(20);
    }
    jump('1');
    expect(pageInput().value).toBe('1');
    expect(fixture.nativeElement.querySelectorAll('#file-list > li')).toHaveLength(20);
  });

  it('queues files through drag and drop and through the file picker', async () => {
    await openPage();
    addThrough('#drop-zone', 'drop', [photo]);
    addThrough('#file-input', 'change', [notes]);
    expect(app.entries().map(entry => entry.file.name)).toEqual([photo.name, notes.name]);
    expect(element('#count').textContent).toBe('2');
    expect(element('#save').textContent?.trim()).toBe('Save 2 files');
  });

  it.each(['mp4', 'mov', 'webm', 'mkv'])('opens a saved %s on demand and links to the native private PDF preview', async ext => {
    const movie = `movie.${ext}`;
    api.images.mockResolvedValue({ folder: 'saved-files', images: [], files: [
      { name: movie, size: 42, image: false, provider: 'nas' },
      { name: 'guide.pdf', size: 43, image: false, provider: 'nas' },
      { name: 'plain.txt', size: 44, image: false },
    ] });
    await openPage();
    const pdf = element<HTMLAnchorElement>('a[title="Open PDF preview"]');
    expect(pdf.getAttribute('href')).toBe('/api/preview?name=guide.pdf&provider=nas');
    expect(pdf.target).toBe('_blank');
    expect(element('[aria-label="Preview plain.txt"]')).toBeNull();
    expect(element('video')).toBeNull();
    const dialog = element<HTMLDialogElement>('#preview');
    Object.defineProperty(dialog, 'showModal', { value: vi.fn() });
    element<HTMLButtonElement>(`[aria-label="Preview ${movie}"]`).click();
    fixture.detectChanges();
    const video = element<HTMLVideoElement>('video');
    expect(video.getAttribute('src')).toBe(`/api/preview?name=${movie}&provider=nas`);
    expect(video.controls).toBe(true);
    expect(video.autoplay).toBe(false);
    video.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(element('.video-preview').textContent).toContain('Download video');
    expect(element('.video-preview [role="status"]').textContent).toContain('couldn’t be played');
  });

  it('opens a saved audio preview on demand with a download fallback', async () => {
    api.images.mockResolvedValue({ folder: 'saved-files', images: [], files: [
      { name: 'track.MP3', size: 42, image: false, provider: 'nas' },
    ] });
    await openPage();
    const dialog = element<HTMLDialogElement>('#preview');
    Object.defineProperty(dialog, 'showModal', { value: vi.fn() });
    expect(element('audio')).toBeNull();
    element<HTMLButtonElement>('[aria-label="Preview track.MP3"]').click();
    fixture.detectChanges();
    const audio = element<HTMLAudioElement>('audio');
    expect(audio.getAttribute('src')).toBe('/api/preview?name=track.MP3&provider=nas');
    expect(audio.controls).toBe(true);
    expect(audio.autoplay).toBe(false);
    audio.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(element('.audio-preview [role="status"]').textContent).toContain('This audio couldn’t be played');
    expect(element('.audio-preview a').textContent).toContain('Download audio');
  });

  it('opens read-only Office previews for saved DOCX and XLSX files', async () => {
    const fetchFile = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    vi.stubGlobal('fetch', fetchFile);
    api.images.mockResolvedValue({ folder: 'saved-files', images: [], files: ['notes.docx', 'budget.xlsx', 'old.doc', 'old.xls', 'slides.pptx'].map(name => ({ name, size: 42, image: false, provider: 'nas' })) });
    await openPage();
    const dialog = element<HTMLDialogElement>('#preview');
    Object.defineProperty(dialog, 'showModal', { value: vi.fn() });
    expect(fetchFile).not.toHaveBeenCalled();
    expect(element('[aria-label="Preview budget.xlsx"]')).not.toBeNull();
    for (const name of ['old.doc', 'old.xls', 'slides.pptx']) {
      expect(element(`[aria-label="Preview ${name}"]`)).toBeNull();
    }
    element<HTMLButtonElement>('[aria-label="Preview notes.docx"]').click();
    fixture.detectChanges();
    await vi.waitFor(() => expect(fetchFile).toHaveBeenCalledOnce());
    fixture.detectChanges();
    expect(api.downloadUrl).toHaveBeenCalledWith('notes.docx', '', 'nas');
    expect(element('.office-preview').textContent).toContain('Read-only preview');
    expect(element('.office-preview [role="alert"]').textContent).toContain('Could not retrieve');
    expect(element('.office-preview a[download]')).not.toBeNull();
    expect(element('.office-preview [contenteditable]')).toBeNull();
  });

  it.each(['epub', 'mobi'])('opens a private read-only %s preview on demand', async format => {
    const fetchFile = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    vi.stubGlobal('fetch', fetchFile);
    const name = `book.${format}`;
    api.images.mockResolvedValue({ folder: 'saved-files', images: [], files: [{ name, size: 100, image: false, provider: 'nas' }] });
    await openPage();
    const dialog = element<HTMLDialogElement>('#preview');
    Object.defineProperty(dialog, 'showModal', { value: vi.fn() });
    expect(fetchFile).not.toHaveBeenCalled();
    element<HTMLButtonElement>(`[aria-label="Preview ${name}"]`).click();
    fixture.detectChanges();
    await vi.waitFor(() => expect(fetchFile).toHaveBeenCalledOnce());
    fixture.detectChanges();
    expect(api.downloadUrl).toHaveBeenCalledWith(name, '', 'nas');
    expect(element('.ebook-preview').textContent).toContain('Read-only text preview');
    expect(element('.ebook-preview [role="alert"]').textContent).toContain('Could not retrieve');
    expect(element('.ebook-preview a[download]').getAttribute('download')).toBe(name);
  });

  it('previews search results in their original folders and keeps the results open', async () => {
    const folder = 'Archive/Project files';
    searchApi.searchFiles.mockResolvedValue({
      matches: ['cover.png', 'clip.mov', 'letter.docx', 'reader.epub', 'guide.pdf', 'plain.txt'].map(name => ({ name, folder, size: 42, type: 'File', createdAt: 0, modifiedAt: 0 })),
      candidates: [], partial: false, contentOmitted: 0,
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
    vi.mocked(api.downloadUrl).mockImplementation((name, folder = '', provider = 'local') => `/api/download?${new URLSearchParams({ name, folder, provider })}`);
    await openPage();
    app.currentProvider.set('nas');
    fixture.detectChanges();
    const input = element<HTMLInputElement>('.file-search input[type="search"]');
    input.value = 'project';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    element('.file-search').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await fixture.whenStable();
    fixture.detectChanges();
    const dialog = element<HTMLDialogElement>('#preview');
    Object.defineProperty(dialog, 'showModal', { value: vi.fn() });
    const click = (name: string) => {
      element<HTMLButtonElement>(`.search-results [aria-label="Preview ${name}"]`).click();
      fixture.detectChanges();
    };
    expect(element('.search-results [aria-label="Preview plain.txt"]')).toBeNull();
    const pdf = element<HTMLAnchorElement>('.search-results [aria-label="Preview guide.pdf (opens in a new tab)"]');
    expect(pdf.target).toBe('_blank');
    expect(pdf.getAttribute('href')).toBe('/api/preview?name=guide.pdf&folder=Archive%2FProject+files&provider=nas');
    click('cover.png');
    expect(element('#preview-image').getAttribute('src')).toBe('/api/image?name=cover.png&folder=Archive%2FProject+files&provider=nas');
    expect(element('[aria-label="Next image"]')).toBeNull();
    click('clip.mov');
    expect(element('video').getAttribute('src')).toBe('/api/preview?name=clip.mov&folder=Archive%2FProject+files&provider=nas');
    click('letter.docx');
    expect(element('app-office-preview')).not.toBeNull();
    expect(app.activePreview()).toMatchObject({ kind: 'office', url: '/api/download?name=letter.docx&folder=Archive%2FProject+files&provider=nas' });
    click('reader.epub');
    expect(element('app-ebook-preview')).not.toBeNull();
    expect(app.activePreview()).toMatchObject({ kind: 'ebook', url: '/api/download?name=reader.epub&folder=Archive%2FProject+files&provider=nas' });
    expect(app.currentFolder()).toBe('');
    expect(element('.search-results')).not.toBeNull();
  });

  it('defers NAS image previews and shows a download fallback if the image won’t load', async () => {
    api.images.mockResolvedValue({ folder: 'My NAS', images: [], files: [{ name: 'nas.png', size: 2, image: true, provider: 'nas' }] });
    await openPage();
    app.providers.set([{ id: 'local', type: 'local', label: 'Local disk', enabled: true, status: 'ready', message: '' }, { id: 'nas', type: 'smb', label: 'My NAS', enabled: true, status: 'ready', message: '' }]);
    api.images.mockResolvedValueOnce({ folder: 'My NAS', images: [], files: [{ name: 'nas.png', size: 2, image: true, provider: 'nas' }] });
    await app.chooseProvider('nas');
    await openPage();
    const entry = app.entries()[0];
    expect(app.onDemandImage(entry)).toBe(true);
    expect(element<HTMLElement>('.thumbnail.media-thumbnail svg use').getAttribute('href')).toBe('#picture');
    const dialog = element<HTMLDialogElement>('#preview');
    Object.defineProperty(dialog, 'showModal', { value: vi.fn() });
    element<HTMLButtonElement>('.thumbnail').click();
    fixture.detectChanges();
    expect(app.activePreview()).toMatchObject({ kind: 'image', downloadUrl: expect.stringContaining('/api/download?name=nas.png') });
    expect(element('#preview-image')).not.toBeNull();
    element<HTMLImageElement>('#preview-image').dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(element('.image-preview-content [role="status"]')).not.toBeNull();
    expect(element<HTMLAnchorElement>('.image-preview-content a[download]').getAttribute('download')).toBe('nas.png');
  });

  it('previews a queued image without trying to preview a text file', async () => {
    await openPage();
    app.addFiles([photo, notes]);
    fixture.detectChanges();
    expect(app.entries().map(entry => entry.previewUrl)).toEqual(['blob:preview', undefined]);
    const dialog = element<HTMLDialogElement>('#preview');
    const showModal = vi.fn();
    Object.defineProperty(dialog, 'showModal', { value: showModal });
    element('.thumbnail img').dispatchEvent(new Event('load'));
    fixture.detectChanges();
    element<HTMLButtonElement>('.thumbnail').click();
    fixture.detectChanges();
    expect(showModal).toHaveBeenCalledOnce();
    expect(element('#preview-title').textContent).toBe(photo.name);
    expect(element('#preview-image').getAttribute('src')).toBe('blob:preview');
  });

  it('removes a queued image and releases its object URL', async () => {
    await openPage();
    app.addFiles([photo, notes]);
    fixture.detectChanges();
    element<HTMLButtonElement>('.remove').click();
    expect(app.entries().map(entry => entry.file.name)).toEqual([notes.name]);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview');
  });

  it('closes the mobile file actions menu when clicking outside it', async () => {
    api.images.mockResolvedValue({ folder: 'saved-files', images: [image] });
    await openPage();
    const details = element<HTMLDetailsElement>('.mobile-file-details');
    details.open = true;
    details.querySelector('.mobile-saved')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(details.open).toBe(true);
    document.body.click();
    expect(details.open).toBe(false);
  });

  it('opens the mobile file actions menu upward when there is not enough room below', async () => {
    api.images.mockResolvedValue({ folder: 'saved-files', images: [image] });
    await openPage();
    const details = element<HTMLDetailsElement>('.mobile-file-details');
    const menu = details.querySelector<HTMLElement>('.mobile-file-menu')!;
    details.open = true;
    vi.spyOn(details, 'getBoundingClientRect').mockReturnValue({ top: 520, bottom: 552, height: 32, width: 32, left: 0, right: 32, x: 0, y: 520, toJSON() { return {}; } });
    vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue({ top: 552, bottom: 732, height: 180, width: 190, left: 0, right: 190, x: 0, y: 552, toJSON() { return {}; } });
    vi.stubGlobal('innerHeight', 600);
    app.placeMobileFileMenu(details);
    expect(menu.classList.contains('opens-up')).toBe(true);
    vi.spyOn(details, 'getBoundingClientRect').mockReturnValue({ top: 80, bottom: 112, height: 32, width: 32, left: 0, right: 32, x: 0, y: 80, toJSON() { return {}; } });
    app.placeMobileFileMenu(details);
    expect(menu.classList.contains('opens-up')).toBe(false);
  });

  it('loads saved images on page initialization and does not queue them for upload', async () => {
    api.images.mockResolvedValue({ folder: 'Family photos', images: [image] });
    await openPage();
    expect(element<HTMLElement>('#folder-label').hidden).toBe(true);
    element<HTMLButtonElement>('.folder-help button').click();
    fixture.detectChanges();
    expect(element<HTMLElement>('#folder-label').hidden).toBe(false);
    expect(element('#folder-label').textContent?.trim()).toBe('Family photos');
    expect(app.entries()[0]).toMatchObject({ file: image, saved: true, previewUrl: '/api/image?name=beach+photo.png' });
    expect(element('#save').hidden).toBe(true);
    await app.saveFiles();
    expect(api.upload).not.toHaveBeenCalled();
  });

  it('reports a saved filename and does not re-upload successful files', async () => {
    api.upload.mockResolvedValue({ name: 'beach photo (1).png' });
    await openPage();
    app.addFiles([photo]);
    fixture.detectChanges();
    element<HTMLButtonElement>('#save').click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(api.upload).toHaveBeenCalledWith(photo);
    expect(app.entries()[0]).toMatchObject({ saved: true, savedName: 'beach photo (1).png' });
    expect(element('.file-meta').textContent).toContain('Saved as beach photo (1).png');
    await app.saveFiles();
    expect(api.upload).toHaveBeenCalledOnce();
  });

  it('keeps failed files queued for retry after a partial failure', async () => {
    api.upload.mockResolvedValueOnce({ name: photo.name }).mockRejectedValueOnce(new Error('Folder is full'));
    await openPage();
    app.addFiles([photo, notes]);
    await app.saveFiles();
    fixture.detectChanges();
    expect(app.entries().map(entry => entry.saved)).toEqual([true, false]);
    expect(element('#message').textContent).toContain('Folder is full');
    await app.saveFiles();
    expect(api.upload.mock.calls).toEqual([[photo], [notes], [notes]]);
    expect(app.entries().every(entry => entry.saved)).toBe(true);
  });

  it('moves multiple checked files and opens the resulting subfolder', async () => {
    const documentFile = { name: notes.name, size: 12, image: false };
    api.images.mockResolvedValue({ folder: 'saved-files', images: [image], files: [image, documentFile] });
    await openPage();
    for (const row of fixture.nativeElement.querySelectorAll('.file-row input[type=checkbox]')) row.click();
    fixture.detectChanges();
    const dialog = element<HTMLDialogElement>('.move-dialog');
    dialog.showModal = vi.fn();
    dialog.close = vi.fn();
    await app.showMoveDialog(dialog);
    await fixture.whenStable();
    fixture.detectChanges();
    const name = element<HTMLInputElement>('.move-new-folder input');
    name.value = 'Summer plans';
    name.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    element<HTMLButtonElement>('.move-dialog-footer .button-primary').click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(api.group).toHaveBeenCalledWith('', 'Summer plans', [image.name, notes.name], expect.any(Function));
    expect(app.currentFolder()).toBe('Summer plans');
    expect(app.entries()).toHaveLength(2);
    expect(api.images).toHaveBeenLastCalledWith('Summer plans');
    expect(app.entries().map(entry => entry.previewUrl)).toEqual(['/api/image?name=beach+photo.png&folder=Summer+plans', undefined]);
    app.addFiles([notes]);
    await app.saveFiles();
    expect(api.upload).toHaveBeenCalledWith(notes, 'Summer plans');
  });

  it('defaults the move dialog to Root even from a nested source or a previous destination', async () => {
    await openPage();
    app.currentFolder.set('Photos/2026');
    app.moveFolder.set('Previous/Destination');
    app.movePath.set('Previous/Destination');
    app.moveNewFolder.set('Old draft');
    api.folderChildren.mockResolvedValueOnce([{ path: 'Photos', depth: 0 }]);
    const dialog = { showModal: vi.fn() } as unknown as HTMLDialogElement;
    app.showMoveDialog(dialog);
    await fixture.whenStable();
    expect(dialog.showModal).toHaveBeenCalled();
    expect(api.folderChildren).toHaveBeenLastCalledWith('');
    expect(app.moveFolder()).toBe('');
    expect(app.movePath()).toBe('');
    expect(app.moveChildren()).toEqual([{ path: 'Photos', depth: 0 }]);
    expect(app.moveNewFolder()).toBe('');
    expect(app.currentFolder()).toBe('Photos/2026');
  });

  it('browses nested move destinations without changing the source listing', async () => {
    api.images.mockResolvedValue({ folder: 'saved-files', images: [image] });
    await openPage();
    app.selectAll(true);
    api.folderChildren.mockImplementation(async folder => folder === 'Photos' ? [{ path: 'Photos/2026', depth: 1 }] : []);
    await app.browseMoveFolder('Photos');
    expect(app.moveChildren()).toEqual([{ path: 'Photos/2026', depth: 1 }]);
    await app.browseMoveFolder('/Photos/2026/');
    expect(app.moveFolder()).toBe('Photos/2026');
    expect(app.moveParent()).toBe('Photos');
    expect(app.currentFolder()).toBe('');
    const dialog = { close: vi.fn() } as unknown as HTMLDialogElement;
    await app.confirmMove(dialog);
    expect(api.group).toHaveBeenCalledWith('', 'Photos/2026', [image.name], expect.any(Function));
    expect(dialog.close).toHaveBeenCalled();
  });

  it('allows choosing Root from a nested source', async () => {
    api.images.mockResolvedValue({ folder: 'saved-files', images: [image] });
    await openPage();
    app.currentFolder.set('Photos/2026');
    app.selectAll(true);
    await app.browseMoveFolder('');
    await app.confirmMove({ close: vi.fn() } as unknown as HTMLDialogElement);
    expect(api.group).toHaveBeenCalledWith('Photos/2026', '', [image.name], expect.any(Function));
    expect(app.currentFolder()).toBe('');
  });

  it('reports invalid or unavailable destination paths without changing the source', async () => {
    await openPage();
    api.folderChildren.mockClear();
    await app.browseMoveFolder('../outside');
    expect(api.folderChildren).not.toHaveBeenCalled();
    expect(app.moveError()).toContain('relative to Root');
    api.folderChildren.mockRejectedValueOnce(new Error('Folder not found'));
    await app.browseMoveFolder('missing/nested');
    expect(app.moveError()).toBe('Folder not found');
    expect(app.currentFolder()).toBe('');
    expect(app.moveLoading()).toBe(false);
  });

  it('ignores stale destination browsing responses', async () => {
    await openPage();
    let resolve!: (value: { path: string; depth: number }[]) => void;
    api.folderChildren.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const first = app.browseMoveFolder('old');
    await app.browseMoveFolder('new');
    resolve([{ path: 'old/child', depth: 1 }]);
    await first;
    expect(app.moveFolder()).toBe('new');
    expect(app.moveChildren()).toEqual([]);
  });

  it('shows live byte progress and warns against refreshing during moves', async () => {
    api.images.mockResolvedValue({ folder: 'saved-files', images: [image] });
    await openPage();
    app.selectAll(true);
    let finish!: (result: { moved: string[]; failed: string[] }) => void;
    api.group.mockImplementationOnce((_source, _target, _names, report) => {
      report?.({ phase: 'moving', totalFiles: 1, processedFiles: 0, totalBytes: 256, completedBytes: 128, currentFile: image.name });
      return new Promise(resolve => { finish = resolve; });
    });
    const moving = app.moveSelected('Summer');
    fixture.detectChanges();
    expect(app.movePercent()).toBe(50);
    expect(element<HTMLProgressElement>('.move-progress progress').value).toBe(50);
    expect(element('.move-progress-file').textContent).toBe(image.name);
    const event = new Event('beforeunload', { cancelable: true });
    app.warnMoving(event as BeforeUnloadEvent);
    expect(event.defaultPrevented).toBe(true);
    finish({ moved: [image.name], failed: [] });
    await moving;
    expect(app.moveProgress()).toBeNull();
  });

  it('keeps only failed moves selected for retry', async () => {
    api.images.mockResolvedValue({ folder: 'saved-files', images: [image, { name: 'other.png', size: 12 }] });
    api.group.mockResolvedValueOnce({ moved: [image.name], failed: ['other.png'] });
    await openPage();
    app.selectAll(true);
    await app.moveSelected('Summer');
    expect([...app.selected()].map(entry => entry.file.name)).toEqual(['other.png']);
    expect(app.notice()).toMatchObject({ error: true, text: 'Moved 1 file to Summer. Couldn’t move 1.' });
  });

  it('switches storage without mixing same-named files or changing share identity', async () => {
    api.images.mockResolvedValue({ folder: 'saved-files', images: [], files: [{ name: 'same.png', size: 1, image: true, provider: 'local' }] });
    await openPage();
    app.providers.set([
      { id: 'local', type: 'local', label: 'Local disk', enabled: true, status: 'ready', message: '' },
      { id: 'nas', type: 'smb', label: 'My NAS', enabled: true, status: 'ready', message: '' },
    ]);
    api.images.mockResolvedValue({ folder: 'My NAS', images: [], files: [{ name: 'same.png', size: 2, image: true, provider: 'nas', id: 'nas-file' }] });
    await app.chooseProvider('nas');
    fixture.detectChanges();
    expect(app.api.provider).toBe('nas');
    expect(app.entries()).toHaveLength(1);
    expect(app.entries()[0].file.size).toBe(2);
    expect(app.entries()[0].previewUrl).toBe('/api/image?name=same.png&provider=nas');
    expect(app.fileShareUrl(app.entries()[0])).toBe('/share/image?name=same.png&provider=nas');
    expect(element<HTMLSelectElement>('select[aria-label="Storage destination"]').value).toBe('nas');
  });

  it('never silently retargets queued files when the upload default changes', async () => {
    await openPage();
    app.addFiles([notes]);
    Object.assign(api, { updateStorage: vi.fn().mockResolvedValue({ providers: app.providers(), defaultProvider: 'nas', operationsNeedingReview: 0 }) });
    await app.chooseProvider('nas');
    expect(app.currentProvider()).toBe('local');
    await app.updateProvider('nas', { makeDefault: true });
    expect(app.defaultProvider()).toBe('nas');
    expect(app.currentProvider()).toBe('local');
    expect(app.entries()[0].upload).toBe(notes);
    expect(api.upload).not.toHaveBeenCalled();
  });

  it('shows generic plugin settings and actionable connection-test failures', async () => {
    const provider = { id: 'nas', type: 'smb', label: 'NAS', enabled: true, status: 'mount-unavailable', message: 'Check the host mount.' };
    const testStorage = vi.fn().mockResolvedValue({ status: 'mount-unavailable', message: 'Reconnect the NAS; no local fallback was used.' });
    Object.assign(api, { storage: vi.fn().mockResolvedValue({ providers: [provider], defaultProvider: 'local', operationsNeedingReview: 1 }), testStorage });
    await openPage();
    app.setTab('settings');
    await fixture.whenStable(); fixture.detectChanges();
    expect(element('.storage-provider').textContent).toContain('Check the host mount.');
    const testButton = Array.from(element('.storage-provider').querySelectorAll('button')).find(button => button.textContent?.trim() === 'Test connection')!;
    testButton.click();
    await fixture.whenStable(); fixture.detectChanges();
    expect(testStorage).toHaveBeenCalledWith('nas');
    expect(app.notice()).toMatchObject({ error: true, text: 'Reconnect the NAS; no local fallback was used.' });
  });

  it('reports when the root folder cannot be loaded', async () => {
    api.images.mockRejectedValue(new Error('Offline'));
    await openPage();
    expect(element<HTMLElement>('#folder-label').hidden).toBe(true);
    expect(element('#folder-label').textContent?.trim()).toBe('Unavailable');
    expect(element('#message').textContent).toContain('Offline');
  });

  it('opens a share popup, enables public sharing, and can disable it again', async () => {
    await openPage();
    const dialog = element<HTMLDialogElement>('dialog.share-dialog');
    Object.defineProperty(dialog, 'showModal', { value: vi.fn() });
    const key = '/share/image?name=beach+photo.png';
    await app.openShare(key, dialog);
    fixture.detectChanges();
    expect(dialog.showModal).toHaveBeenCalledOnce();
    expect(app.shareEnabled()).toBe(false);
    expect(element('.share-warning').textContent).toContain('anyone with the link');
    expect(element<HTMLButtonElement>('.share-dialog .button-primary').textContent).toContain('Enable shared link');
    await app.setShare(true);
    fixture.detectChanges();
    expect(app.shareEnabled()).toBe(true);
    expect(element<HTMLInputElement>('.share-link-row input').value).toContain(key);
    expect(element<HTMLButtonElement>('.share-link-row .button-primary').textContent).toContain('Copy link');
    await app.setShare(false);
    fixture.detectChanges();
    expect(app.shareEnabled()).toBe(false);
    expect(element<HTMLButtonElement>('.share-dialog .button-primary').textContent).toContain('Enable shared link');
  });
});
