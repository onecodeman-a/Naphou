import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { firstValueFrom } from 'rxjs';

export interface SavedFile { name: string; size: number; image?: boolean }
export interface SavedLink { url: string; title: string }
export interface SavedNote { id: number; text: string }
export type SavedItem = SavedLink | SavedNote;
export const isLinkNote = (item: SavedItem): item is SavedLink => 'url' in item;
export const isLinkText = (value: string) => {
  if (!value || /[\x00-\x1f]/u.test(value) || /\s/u.test(value.trim())) return false;
  try { const url = new URL(value.trim()); return url.protocol === 'http:' || url.protocol === 'https:'; } catch { return false; }
};
export interface FolderNode { path: string; depth: number }
export interface StorageLocation { key: string; label: string; path: string }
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

  async setShare(key: string, enabled: boolean): Promise<{ key: string; enabled: boolean }> {
    try {
      return await firstValueFrom(this.http.post<{ key: string; enabled: boolean }>('/api/share', { key, enabled }, { headers: uploadHeader }));
    } catch (error) { throw serverError(error, enabled ? 'Could not enable the shared link.' : 'Could not disable the shared link.'); }
  }

  async saveState(state: UiState): Promise<UiState> {
    try {
      return await firstValueFrom(this.http.put<UiState>('/api/state', state, { headers: uploadHeader }));
    } catch (error) { throw serverError(error, 'Could not save app state.'); }
  }

  folderTree(): Promise<FolderNode[]> {
    return firstValueFrom(this.http.get<FolderNode[]>('/api/folders'));
  }

  links(): Promise<SavedItem[]> {
    return firstValueFrom(this.http.get<SavedItem[]>('/api/links'));
  }

  async updateLink(original: string, url: string, title: string): Promise<SavedLink> {
    try {
      return await firstValueFrom(this.http.post<SavedLink>('/api/links', { action: 'update', original, url, title }, { headers: uploadHeader }));
    } catch (error) { throw serverError(error, 'Could not update the link.'); }
  }

  async updateNote(id: number, text: string): Promise<SavedNote> {
    try {
      return await firstValueFrom(this.http.post<SavedNote>('/api/links', { action: 'update', id, text }, { headers: uploadHeader }));
    } catch (error) { throw serverError(error, 'Could not update the note.'); }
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

  async saveLink(url: string): Promise<SavedItem> {
    const link = isLinkText(url);
    try {
      return await firstValueFrom(this.http.post<SavedItem>('/api/links', link ? { url: url.trim() } : { text: url }, { headers: uploadHeader }));
    } catch (error) {
      throw serverError(error, link ? 'Could not save the link.' : 'Could not save the note.');
    }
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

  async deleteFiles(folder: string, names: string[]): Promise<GroupResult> {
    try {
      return await firstValueFrom(this.http.post<GroupResult>('/api/delete', { folder, names }, { headers: uploadHeader }));
    } catch (error) {
      throw serverError(error, 'Could not delete selected files.');
    }
  }

  async group(source: string, target: string, names: string[]): Promise<GroupResult> {
    try {
      return await firstValueFrom(this.http.post<GroupResult>('/api/group', { source, target, names }, { headers: uploadHeader }));
    } catch (error) {
      throw serverError(error, 'Could not move the selected files.');
    }
  }
}
