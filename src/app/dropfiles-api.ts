import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { firstValueFrom, fromEvent, takeUntil } from 'rxjs';

export interface SavedFile { id?: string; provider?: string; name: string; size: number; image?: boolean; createdAt?: number; modifiedAt?: number }
export interface FileSearchItem { name: string; folder: string; size: number; type: string; createdAt: number; modifiedAt: number }
export interface FileSearchResult { matches: FileSearchItem[]; candidates: FileSearchItem[]; partial: boolean; contentOmitted: number }
export interface SavedLink { url: string; title: string }
export interface SavedNote { id: number; text: string }
export type SavedItem = SavedLink | SavedNote;
interface TrashEntry { key: string; label: string; deletedAt: string }
export type TrashItem = (TrashEntry & { kind: 'note' | 'link' }) |
  (TrashEntry & { kind: 'file'; folder: string; destination: string; provider: string; state: 'ready' | 'pending' });
export const isLinkNote = (item: SavedItem): item is SavedLink => 'url' in item;
export const isLinkText = (value: string) => {
  if (!value || /[\x00-\x1f]/u.test(value) || /\s/u.test(value.trim())) return false;
  try { const url = new URL(value.trim()); return url.protocol === 'http:' || url.protocol === 'https:'; } catch { return false; }
};
export interface FolderNode { path: string; depth: number }
export interface FolderSizes { total: number; folders: Record<string, number>; tree?: FolderNode[] }
export interface StorageLocation { key: string; label: string; path: string; relativePath?: string }
export interface ServerSettings { uploadFolder: string; database: string; storageLocations?: StorageLocation[] }
export interface UiState { tab?: 'files' | 'links' | 'notes'; folder?: string; view?: 'list' | 'tiles'; provider?: string }
export interface StorageProvider { id: string; type: string; label: string; enabled: boolean; status: string; message: string }
export interface StorageSettings { plugins: { type: string; name: string; apiVersion: number }[]; providers: StorageProvider[]; defaultProvider: string; operationsNeedingReview: number }
export interface SharedFolder { folder: string; images: SavedFile[]; files?: SavedFile[]; folders?: string[] }
export interface GroupResult { moved: string[]; failed: string[] }
export interface MoveProgress { phase: 'preparing' | 'moving'; totalFiles: number; processedFiles: number; totalBytes: number; completedBytes: number; currentFile: string }
export interface UploadResult { name: string; provider?: string; id?: string }

const providerRoute = (route: string, provider: string, explicit = false) => provider === 'local' && !explicit ? route : `${route}${route.includes('?') ? '&' : '?'}provider=${encodeURIComponent(provider)}`;
const endpoint = (path: 'files' | 'image' | 'images' | 'download' | 'preview', name: string, folder = '', provider = 'local') => {
  const params = new URLSearchParams();
  if (name) params.set('name', name);
  if (folder) params.set('folder', folder);
  return providerRoute(`/api/${path}${params.size ? `?${params}` : ''}`, provider);
};
export const imageUrl = (name: string, folder = '', provider = 'local') => endpoint('image', name, folder, provider);
export const mediaPreviewUrl = (name: string, folder = '', provider = 'local') => endpoint('preview', name, folder, provider);
const uploadHeader = { 'X-Dropfiles-Upload': '1' };

function serverError(error: unknown, fallback: string) {
  const detail = error instanceof HttpErrorResponse ? error.error?.error : undefined;
  return new Error(typeof detail === 'string' ? detail : fallback);
}

@Injectable({ providedIn: 'root' })
export class DropfilesApi {
  private readonly http = inject(HttpClient);
  provider = 'local';

  storage(): Promise<StorageSettings> { return firstValueFrom(this.http.get<StorageSettings>('/api/storage')); }
  updateStorage(id: string, settings: { label?: string; enabled?: boolean; makeDefault?: boolean }): Promise<StorageSettings> {
    return this.post('/api/storage', { id, action: 'update', ...settings }, 'Could not update storage settings.');
  }
  testStorage(id: string): Promise<{ status: string; message: string }> {
    return this.post('/api/storage', { id, action: 'test' }, 'Could not test storage.');
  }

  private async post<T>(url: string, body: unknown, fallback: string): Promise<T> {
    try {
      return await firstValueFrom(this.http.post<T>(url, body, { headers: uploadHeader }));
    } catch (error) { throw serverError(error, fallback); }
  }

  searchFiles(query: string, content: boolean, provider: string, signal: AbortSignal): Promise<FileSearchResult> {
    signal.throwIfAborted();
    const params = new URLSearchParams({ q: query, ...(content ? { content: '1' } : {}) });
    return firstValueFrom(this.http.get<FileSearchResult>(providerRoute(`/api/search?${params}`, provider)).pipe(takeUntil(fromEvent(signal, 'abort'))))
      .catch(error => { throw serverError(error, 'Could not search this storage destination.'); });
  }

  images(folder = ''): Promise<SharedFolder> {
    return firstValueFrom(this.http.get<SharedFolder>(endpoint('images', '', folder, this.provider)))
      .catch(error => { throw serverError(error, 'Could not load the selected storage destination.'); });
  }

  settings(): Promise<ServerSettings> {
    return firstValueFrom(this.http.get<ServerSettings>('/api/settings'));
  }

  state(): Promise<UiState> {
    return firstValueFrom(this.http.get<UiState>('/api/state'));
  }

  shareState(key: string): Promise<{ key: string; enabled: boolean }> {
    const params = new URLSearchParams({ key });
    return firstValueFrom(this.http.get<{ key: string; enabled: boolean }>(`/api/share?${params}`));
  }

  setShare(key: string, enabled: boolean): Promise<{ key: string; enabled: boolean }> {
    return this.post('/api/share', { key, enabled }, enabled ? 'Could not enable the shared link.' : 'Could not disable the shared link.');
  }

  async saveState(state: UiState): Promise<UiState> {
    try {
      return await firstValueFrom(this.http.put<UiState>('/api/state', state, { headers: uploadHeader }));
    } catch (error) { throw serverError(error, 'Could not save app state.'); }
  }

  folderTree(): Promise<FolderNode[]> {
    return firstValueFrom(this.http.get<FolderNode[]>(providerRoute('/api/folders', this.provider)));
  }

  folderChildren(folder = ''): Promise<FolderNode[]> {
    const params = new URLSearchParams({ folder });
    return firstValueFrom(this.http.get<FolderNode[]>(providerRoute(`/api/folders?${params}`, this.provider)));
  }

  createFolder(name: string, parent = ''): Promise<{ name: string; path: string }> {
    return this.post(providerRoute('/api/folders', this.provider), { name, parent }, 'Could not create the folder.');
  }

  folderSizes(): Promise<FolderSizes> {
    return firstValueFrom(this.http.get<FolderSizes>(providerRoute('/api/folder-sizes', this.provider)));
  }

  trash(): Promise<TrashItem[]> { return firstValueFrom(this.http.get<TrashItem[]>('/api/trash')); }
  restoreTrash(keys: string[]): Promise<{ changed: string[] }> { return this.post('/api/links', { action: 'restore', keys }, 'Could not restore items.'); }
  purgeTrash(keys: string[]): Promise<{ changed: string[] }> { return this.post('/api/links', { action: 'purge', keys }, 'Could not permanently delete items.'); }
  fileTrashAction(key: string, action: 'restore' | 'purge'): Promise<{ changed: string[] }> {
    return this.post('/api/trash/files', { key, action }, 'Could not update file Trash.');
  }

  links(): Promise<SavedItem[]> {
    return firstValueFrom(this.http.get<SavedItem[]>('/api/links'));
  }

  updateLink(original: string, url: string, title: string): Promise<SavedLink> {
    return this.post('/api/links', { action: 'update', original, url, title }, 'Could not update the link.');
  }

  updateNote(id: number, text: string): Promise<SavedNote> {
    return this.post('/api/links', { action: 'update', id, text }, 'Could not update the note.');
  }

  async deleteLinks(urls: string[]): Promise<string[]> {
    const linkUrls = urls.filter(value => !value.startsWith('note:'));
    const noteIds = urls.filter(value => value.startsWith('note:')).map(value => Number(value.slice(5))).filter(id => Number.isInteger(id) && id > 0);
    const body: { action: 'delete'; urls?: string[]; ids?: number[] } = { action: 'delete' };
    if (linkUrls.length) body.urls = linkUrls;
    if (noteIds.length) body.ids = noteIds;
    try {
      const result = await firstValueFrom(this.http.post<{ deleted: string[] }>('/api/links', body, { headers: uploadHeader }));
      return result.deleted;
    } catch (error) { throw serverError(error, 'Could not delete selected notes.'); }
  }

  saveLink(url: string): Promise<SavedItem> {
    const link = isLinkText(url);
    return this.post('/api/links', link ? { url: url.trim() } : { text: url }, link ? 'Could not save the link.' : 'Could not save the note.');
  }

  async upload(file: File, folder = ''): Promise<UploadResult> {
    try {
      return await firstValueFrom(this.http.post<UploadResult>(providerRoute(endpoint('files', file.name, folder), this.provider, true), file, {
        headers: { ...uploadHeader, 'Content-Type': 'application/octet-stream' },
      }));
    } catch (error) {
      throw serverError(error, 'Could not reach the upload server.');
    }
  }

  downloadUrl(name: string, folder = '', provider = this.provider): string { return endpoint('download', name, folder, provider); }

  async downloadZip(folder: string, names: string[]): Promise<Blob> {
    try {
      return await firstValueFrom(this.http.post(providerRoute('/api/download-zip', this.provider), { folder, names }, { headers: uploadHeader, responseType: 'blob' }));
    } catch { throw new Error('Could not download the selected files.'); }
  }

  deleteFolder(folder: string, confirmation = ''): Promise<{ deleted?: boolean; requiresConfirmation?: boolean; fileCount?: number; confirmation?: string }> {
    return this.post(providerRoute('/api/folder-delete', this.provider), { folder, confirmation }, 'Could not delete the folder.');
  }

  renameFile(folder: string, name: string, newName: string): Promise<{ name: string }> {
    return this.post(providerRoute('/api/rename', this.provider), { folder, name, newName }, 'Could not rename the file.');
  }

  deleteFiles(folder: string, names: string[]): Promise<GroupResult> {
    return this.post(providerRoute('/api/trash/files/move', this.provider), { folder, names }, 'Could not move selected files to Trash.');
  }

  async group(source: string, target: string, names: string[], onProgress?: (progress: MoveProgress) => void): Promise<GroupResult> {
    if (!onProgress) return this.post(providerRoute('/api/group', this.provider), { source, target, names }, 'Could not move the selected files.');
    const response = await fetch(providerRoute('/api/group', this.provider), {
      method: 'POST', credentials: 'same-origin', headers: { ...uploadHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ source, target, names, progress: true }),
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      throw new Error(detail?.error || 'Could not move the selected files.');
    }
    if (!response.body) throw new Error('Move progress stream unavailable.');
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let pending = '', result: GroupResult | undefined;
    const consume = (line: string) => {
      if (!line.trim()) return;
      const event = JSON.parse(line);
      if (event.type === 'progress') onProgress(event);
      else if (event.type === 'result') result = { moved: event.moved, failed: event.failed };
      else if (event.type === 'error') throw new Error(event.error);
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        pending += decoder.decode(value, { stream: !done });
        let newline;
        while ((newline = pending.indexOf('\n')) !== -1) {
          consume(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
        }
        if (done) break;
      }
      consume(pending);
      if (!result) throw new Error('Move connection interrupted. Refresh the folder listing to check which files moved.');
      return result;
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
