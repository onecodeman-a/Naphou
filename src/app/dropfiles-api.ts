import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { firstValueFrom } from 'rxjs';

export interface SavedFile { name: string; size: number; image?: boolean; createdAt?: number; modifiedAt?: number }
export interface SavedLink { url: string; title: string }
export interface SavedNote { id: number; text: string }
export type SavedItem = SavedLink | SavedNote;
export const isLinkNote = (item: SavedItem): item is SavedLink => 'url' in item;
export const isLinkText = (value: string) => {
  if (!value || /[\x00-\x1f]/u.test(value) || /\s/u.test(value.trim())) return false;
  try { const url = new URL(value.trim()); return url.protocol === 'http:' || url.protocol === 'https:'; } catch { return false; }
};
export interface FolderNode { path: string; depth: number }
export interface FolderSizes { total: number; folders: Record<string, number> }
export interface StorageLocation { key: string; label: string; path: string; relativePath?: string }
export interface ServerSettings { uploadFolder: string; database: string; storageLocations?: StorageLocation[] }
export interface UiState { tab?: 'files' | 'links' | 'notes'; folder?: string; view?: 'list' | 'tiles' }
export interface SharedFolder { folder: string; images: SavedFile[]; files?: SavedFile[]; folders?: string[] }
export interface GroupResult { moved: string[]; failed: string[] }
export interface UploadResult { name: string }

const endpoint = (path: 'files' | 'image' | 'images' | 'download', name: string, folder = '') => {
  const params = new URLSearchParams();
  if (name) params.set('name', name);
  if (folder) params.set('folder', folder);
  return `/api/${path}${params.size ? `?${params}` : ''}`;
};
export const imageUrl = (name: string, folder = '') => endpoint('image', name, folder);
const uploadHeader = { 'X-Dropfiles-Upload': '1' };

function serverError(error: unknown, fallback: string) {
  const detail = error instanceof HttpErrorResponse ? error.error?.error : undefined;
  return new Error(typeof detail === 'string' ? detail : fallback);
}

@Injectable({ providedIn: 'root' })
export class DropfilesApi {
  private readonly http = inject(HttpClient);

  private async post<T>(url: string, body: unknown, fallback: string): Promise<T> {
    try {
      return await firstValueFrom(this.http.post<T>(url, body, { headers: uploadHeader }));
    } catch (error) { throw serverError(error, fallback); }
  }

  images(folder = ''): Promise<SharedFolder> {
    return firstValueFrom(this.http.get<SharedFolder>(endpoint('images', '', folder)));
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
    return firstValueFrom(this.http.get<FolderNode[]>('/api/folders'));
  }

  createFolder(name: string, parent = ''): Promise<{ name: string; path: string }> {
    return this.post('/api/folders', { name, parent }, 'Could not create the folder.');
  }

  folderSizes(): Promise<FolderSizes> {
    return firstValueFrom(this.http.get<FolderSizes>('/api/folder-sizes'));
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
      return await firstValueFrom(this.http.post<UploadResult>(endpoint('files', file.name, folder), file, {
        headers: { ...uploadHeader, 'Content-Type': 'application/octet-stream' },
      }));
    } catch (error) {
      throw serverError(error, 'Could not reach the upload server.');
    }
  }

  downloadUrl(name: string, folder = ''): string { return endpoint('download', name, folder); }

  async downloadZip(folder: string, names: string[]): Promise<Blob> {
    try {
      return await firstValueFrom(this.http.post('/api/download-zip', { folder, names }, { headers: uploadHeader, responseType: 'blob' }));
    } catch { throw new Error('Could not download the selected files.'); }
  }

  deleteFolder(folder: string, confirmation = ''): Promise<{ deleted?: boolean; requiresConfirmation?: boolean; fileCount?: number; confirmation?: string }> {
    return this.post('/api/folder-delete', { folder, confirmation }, 'Could not delete the folder.');
  }

  renameFile(folder: string, name: string, newName: string): Promise<{ name: string }> {
    return this.post('/api/rename', { folder, name, newName }, 'Could not rename the file.');
  }

  deleteFiles(folder: string, names: string[]): Promise<GroupResult> {
    return this.post('/api/delete', { folder, names }, 'Could not delete selected files.');
  }

  group(source: string, target: string, names: string[]): Promise<GroupResult> {
    return this.post('/api/group', { source, target, names }, 'Could not move the selected files.');
  }
}
