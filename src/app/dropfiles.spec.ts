import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DropfilesComponent } from './dropfiles';
import { DropfilesApi } from './dropfiles-api';
import { AuthApi } from './auth-api';

const image = { name: 'beach photo.png', size: 256 };
const photo = new File(['photo'], image.name, { type: 'image/png' });
const notes = new File(['notes'], 'notes.txt', { type: 'text/plain' });

let fixture: ComponentFixture<DropfilesComponent>;
let app: DropfilesComponent;
let api: { images: ReturnType<typeof vi.fn<DropfilesApi['images']>>; folderTree: ReturnType<typeof vi.fn<DropfilesApi['folderTree']>>; settings: ReturnType<typeof vi.fn<DropfilesApi['settings']>>; links: ReturnType<typeof vi.fn<DropfilesApi['links']>>; saveLink: ReturnType<typeof vi.fn<DropfilesApi['saveLink']>>; updateLink: ReturnType<typeof vi.fn<DropfilesApi['updateLink']>>; deleteLinks: ReturnType<typeof vi.fn<DropfilesApi['deleteLinks']>>; upload: ReturnType<typeof vi.fn<DropfilesApi['upload']>>; group: ReturnType<typeof vi.fn<DropfilesApi['group']>>; deleteFiles: ReturnType<typeof vi.fn<DropfilesApi['deleteFiles']>>; downloadUrl: DropfilesApi['downloadUrl'] };
const element = <T extends HTMLElement>(selector: string) => fixture.nativeElement.querySelector(selector) as T;

beforeEach(() => {
  api = {
    images: vi.fn<DropfilesApi['images']>().mockResolvedValue({ folder: 'saved-files', images: [] }),
    folderTree: vi.fn<DropfilesApi['folderTree']>().mockResolvedValue([]),
    settings: vi.fn<DropfilesApi['settings']>().mockResolvedValue({ uploadFolder: '/tmp/uploads', linkStorage: '/tmp/uploads/.dropfiles-links.json' }),
    links: vi.fn<DropfilesApi['links']>().mockResolvedValue([]),
    saveLink: vi.fn<DropfilesApi['saveLink']>().mockImplementation(async url => ({ url, title: url })),
    updateLink: vi.fn<DropfilesApi['updateLink']>().mockImplementation(async (_original, url, title) => ({ url, title })),
    deleteLinks: vi.fn<DropfilesApi['deleteLinks']>().mockImplementation(async urls => urls),
    downloadUrl: vi.fn((name, folder = '') => `/api/download?name=${encodeURIComponent(name)}${folder ? `&folder=${encodeURIComponent(folder)}` : ''}`),
    deleteFiles: vi.fn<DropfilesApi['deleteFiles']>().mockImplementation(async (_folder, names) => ({ moved: names, failed: [] })), 
    upload: vi.fn<DropfilesApi['upload']>().mockImplementation(async file => ({ name: file.name })),
    group: vi.fn<DropfilesApi['group']>().mockImplementation(async (_source, _target, moved) => ({ moved, failed: [] })),
  };
  vi.stubGlobal('URL', Object.assign(class extends URL {}, {
    createObjectURL: vi.fn().mockReturnValue('blob:preview'),
    revokeObjectURL: vi.fn(),
  }));
  TestBed.configureTestingModule({ imports: [DropfilesComponent], providers: [
    { provide: DropfilesApi, useValue: api },
    { provide: AuthApi, useValue: { status: vi.fn().mockResolvedValue({ authenticated: true, mustChangePassword: false }), login: vi.fn(), changePassword: vi.fn(), logout: vi.fn() } },
  ] });
  fixture = TestBed.createComponent(DropfilesComponent);
  app = fixture.componentInstance;
});

afterEach(() => { fixture.destroy(); localStorage.clear(); vi.unstubAllGlobals(); });

async function openPage() {
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  await fixture.whenStable();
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
  it('restores and saves the selected tab, folder, and file view', async () => {
    localStorage.setItem('dropfiles-ui-state', JSON.stringify({ tab: 'links', folder: 'Trips', view: 'tiles' }));
    await openPage();
    expect(app.activeTab()).toBe('links');
    expect(app.currentFolder()).toBe('Trips');
    expect(app.viewMode()).toBe('tiles');
    expect(api.images).toHaveBeenCalledWith('Trips');
    app.setTab('files');
    app.setViewMode('list');
    expect(JSON.parse(localStorage.getItem('dropfiles-ui-state')!)).toEqual({ tab: 'files', folder: 'Trips', view: 'list' });
  });

  it('shows files in pages of twenty', async () => {
    await openPage();
    app.addFiles(Array.from({ length: 25 }, (_, i) => new File([String(i)], `file-${i}.txt`)));
    fixture.detectChanges();
    expect(element('.pagination').textContent).toContain('Page 2 of 2');
    expect(fixture.nativeElement.querySelectorAll('#file-list > li')).toHaveLength(5);
    element<HTMLButtonElement>('.pagination button:first-child').click();
    fixture.detectChanges();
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

  it('loads saved images on page initialization and does not queue them for upload', async () => {
    api.images.mockResolvedValue({ folder: 'Family photos', images: [image] });
    await openPage();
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
    const name = element<HTMLInputElement>('.move-form input');
    name.value = 'Summer plans';
    element<HTMLButtonElement>('.move-form button').click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(api.group).toHaveBeenCalledWith('', 'Summer plans', [image.name, notes.name]);
    expect(app.entries()).toHaveLength(0);
    expect(app.subfolders()).toEqual(['Summer plans']);
    const picker = element<HTMLSelectElement>('.folder-picker select');
    picker.value = 'Summer plans';
    picker.dispatchEvent(new Event('change'));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(api.images).toHaveBeenLastCalledWith('Summer plans');
    expect(app.entries().map(entry => entry.previewUrl)).toEqual(['/api/image?name=beach+photo.png&folder=Summer+plans', undefined]);
    app.addFiles([notes]);
    await app.saveFiles();
    expect(api.upload).toHaveBeenCalledWith(notes, 'Summer plans');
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

  it('reports when the shared folder cannot be loaded', async () => {
    api.images.mockRejectedValue(new Error('Offline'));
    await openPage();
    expect(element('#folder-label').textContent?.trim()).toBe('Unavailable');
    expect(element('#message').textContent).toContain('Couldn’t load the shared folder');
  });
});
