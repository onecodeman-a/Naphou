import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DropfilesApi } from './dropfiles-api';

let api: DropfilesApi;
let http: HttpTestingController;
beforeEach(() => {
  TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
  api = TestBed.inject(DropfilesApi);
  http = TestBed.inject(HttpTestingController);
});
afterEach(() => { http.verify(); vi.unstubAllGlobals(); });

describe('DropfilesApi', () => {
  it('reads move progress across arbitrary stream chunk boundaries', async () => {
    api.provider = 'nas';
    const progress = { type: 'progress', phase: 'moving', totalFiles: 1, processedFiles: 0, totalBytes: 100, completedBytes: 50, currentFile: 'photo.png' };
    const text = JSON.stringify(progress) + '\n' + JSON.stringify({ type: 'result', moved: ['photo.png'], failed: [] }) + '\n';
    const encoder = new TextEncoder();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, body: new ReadableStream({ start(controller) {
      for (const part of [text.slice(0, 13), text.slice(13, 80), text.slice(80)]) controller.enqueue(encoder.encode(part));
      controller.close();
    } }) });
    vi.stubGlobal('fetch', fetchMock);
    const report = vi.fn();
    expect(await api.group('', 'Photos/2026', ['photo.png'], report)).toEqual({ moved: ['photo.png'], failed: [] });
    expect(report).toHaveBeenCalledWith(progress);
    expect(fetchMock).toHaveBeenCalledWith('/api/group?provider=nas', expect.objectContaining({ credentials: 'same-origin', headers: expect.objectContaining({ 'X-Dropfiles-Upload': '1' }) }));
  });

  it('does not report success when a move stream ends without a result', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, body: new ReadableStream({ start(controller) { controller.close(); } }) }));
    await expect(api.group('', 'Photos', ['photo.png'], vi.fn())).rejects.toThrow('interrupted');
  });

  it('loads one folder level for the sidebar tree', async () => {
    const pending = api.folderChildren('Trips');
    http.expectOne('/api/folders?folder=Trips').flush([{ path: 'Trips/Photos', depth: 1 }]);
    expect(await pending).toEqual([{ path: 'Trips/Photos', depth: 1 }]);
  });

  it('reads the folder name and saved images from the host', async () => {
    const data = { folder: 'Photos', images: [{ name: 'sky.png', size: 23 }] };
    const result = api.images();
    http.expectOne({ method: 'GET', url: '/api/images' }).flush(data);
    expect(await result).toEqual(data);
  });

  it('uploads the raw file with its encoded name and the required header', async () => {
    const file = new File(['data'], 'a & b.txt');
    const pending = api.upload(file);
    const req = http.expectOne({ method: 'POST', url: '/api/files?name=a+%26+b.txt&provider=local' });
    expect(req.request.body).toBe(file);
    expect(req.request.headers.get('X-Dropfiles-Upload')).toBe('1');
    expect(req.request.headers.get('Content-Type')).toBe('application/octet-stream');
    req.flush({ name: file.name });
    expect(await pending).toEqual({ name: file.name });
  });

  it('downloads multiple files as a zip blob', async () => {
    const pending = api.downloadZip('Trips', ['a.txt', 'b.txt']);
    const req = http.expectOne({ method: 'POST', url: '/api/download-zip' });
    expect(req.request.body).toEqual({ folder: 'Trips', names: ['a.txt', 'b.txt'] });
    expect(req.request.headers.get('X-Dropfiles-Upload')).toBe('1');
    expect(req.request.responseType).toBe('blob');
    const blob = new Blob(['zip']);
    req.flush(blob);
    expect(await pending).toBe(blob);
  });

  it('reads and updates public share settings', async () => {
    const key = '/share/image?name=sky.png';
    const pendingState = api.shareState(key);
    const stateReq = http.expectOne(req => req.url.startsWith('/api/share?key='));
    expect(new URLSearchParams(stateReq.request.url.split('?')[1]).get('key')).toBe(key);
    stateReq.flush({ key, enabled: false });
    expect(await pendingState).toEqual({ key, enabled: false });

    const pendingSet = api.setShare(key, true);
    const shareReq = http.expectOne({ method: 'POST', url: '/api/share' });
    expect(shareReq.request.body).toEqual({ key, enabled: true });
    expect(shareReq.request.headers.get('X-Dropfiles-Upload')).toBe('1');
    shareReq.flush({ key, enabled: true });
    expect(await pendingSet).toEqual({ key, enabled: true });
  });

  it('keeps provider identity in file operations and explicit download URLs', async () => {
    api.provider = 'nas';
    const listing = api.images('Trips');
    http.expectOne('/api/images?folder=Trips&provider=nas').flush({ folder: 'NAS', files: [], images: [] });
    await listing;
    const upload = api.upload(new File(['data'], 'same.txt'));
    http.expectOne('/api/files?name=same.txt&provider=nas').flush({ name: 'same.txt', provider: 'nas', id: 'stable-id' });
    expect(await upload).toMatchObject({ provider: 'nas', id: 'stable-id' });
    const deletion = api.deleteFiles('', ['same.txt']);
    http.expectOne({ method: 'POST', url: '/api/trash/files/move?provider=nas' }).flush({ moved: ['same.txt'], failed: [] });
    await deletion;
    api.provider = 'local';
    expect(api.downloadUrl('same.txt', 'Trips', 'nas')).toBe('/api/download?name=same.txt&folder=Trips&provider=nas');
  });

  it('uses authenticated settings endpoints without sending filesystem paths or credentials', async () => {
    const pending = api.updateStorage('nas', { enabled: true, makeDefault: true });
    const req = http.expectOne({ method: 'POST', url: '/api/storage' });
    expect(req.request.headers.get('X-Dropfiles-Upload')).toBe('1');
    expect(req.request.body).toEqual({ id: 'nas', action: 'update', enabled: true, makeDefault: true });
    req.flush({ defaultProvider: 'nas', providers: [], plugins: [], operationsNeedingReview: 0 });
    expect((await pending).defaultProvider).toBe('nas');
  });

  it('passes the server error to the caller', async () => {
    const pending = api.upload(new File([], 'too-large.png'));
    http.expectOne('/api/files?name=too-large.png&provider=local').flush({ error: 'File is too large' }, { status: 413, statusText: 'Payload Too Large' });
    await expect(pending).rejects.toThrow('File is too large');
  });
});
