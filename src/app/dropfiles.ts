import { ChangeDetectionStrategy, Component, computed, effect, ElementRef, inject, OnDestroy, OnInit, signal, viewChild } from '@angular/core';
import { DropfilesApi, FolderNode, MoveProgress, imageUrl, mediaPreviewUrl, isLinkNote, isLinkText, SavedFile, SavedItem, SavedLink, SavedNote, StorageLocation, StorageProvider, TrashItem, UiState } from './dropfiles-api';
import { AuthApi } from './auth-api';
import { OfficePreviewComponent } from './office-preview';
import { EbookPreviewComponent } from './ebook-preview';
import { FileSearchComponent } from './file-search';
import { previewType } from './file-preview';

interface Entry {
  file: SavedFile;
  upload?: File;
  previewUrl?: string;
  imageState?: 'ready' | 'error';
  saved: boolean;
  savedName?: string;
}

const isImage = (file: File) => file.type.startsWith('image/') || (!file.type && previewType(file.name)?.kind === 'image');
const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes('Files');
const parentFolder = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char);

export function markdownToHtml(markdown: string) {
  return escapeHtml(markdown).split(/\r?\n/).map(line => {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    let content = heading ? heading[2] : line;
    content = content
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    if (heading) return `<strong>${content}</strong>`;
    if (/^[-*]\s+/.test(content)) return `• ${content.replace(/^[-*]\s+/, '')}`;
    return content;
  }).join('<br>');
}


@Component({
  selector: 'app-dropfiles',
  imports: [OfficePreviewComponent, EbookPreviewComponent, FileSearchComponent],
  templateUrl: './dropfiles.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(window:dragover)': 'onWindowDragOver($event)',
    '(window:drop)': 'onWindowDrop($event)',
    '(window:beforeunload)': 'warnMoving($event)',
    '(document:click)': 'closeSizeTooltip($event)',
  },
})
export class DropfilesComponent implements OnInit, OnDestroy {
  readonly api = inject(DropfilesApi);
  readonly authApi = inject(AuthApi);
  private readonly messageEl = viewChild<ElementRef<HTMLElement>>('message');
  readonly authenticated = signal(false);
  readonly menuOpen = signal(false);
  readonly sizeTooltipOpen = signal(false);
  readonly mustChangePassword = signal(false);
  readonly username = signal('admin');
  readonly password = signal('');
  readonly newPassword = signal('');
  readonly confirmPassword = signal('');
  readonly authBusy = signal(false);
  private dragDepth = 0;
  private destroyed = false;
  readonly entries = signal<Entry[]>([]);
  readonly links = signal<SavedItem[]>([]);
  readonly trash = signal<TrashItem[]>([]);
  readonly selectedTrash = signal(new Set<string>());
  readonly actionableTrash = computed(() => this.trash().filter(item => item.kind !== 'file' || item.state === 'ready'));
  readonly checkedTrash = computed(() => this.actionableTrash().filter(item => this.selectedTrash().has(item.key)));
  readonly notes = this.links;
  readonly folderLevels = signal<Record<string, FolderNode[]>>({});
  readonly loadedFolders = signal(new Set<string>());
  readonly folderTree = computed(() => {
    const levels = this.folderLevels();
    const nodes: FolderNode[] = [];
    const walk = (parent: string) => {
      for (const node of levels[parent] ?? []) {
        nodes.push(node);
        walk(node.path);
      }
    };
    walk('');
    return nodes;
  });
  readonly settingsFolderTree = signal<FolderNode[]>([]);
  readonly folderSidebarOpen = signal(true);
  readonly folderHelpOpen = signal(false);
  readonly searchResultsVisible = signal(false);
  readonly expandedFolders = signal(new Set<string>());
  readonly folderBranches = computed(() => {
    const levels = this.folderLevels();
    const loaded = this.loadedFolders();
    const branches = new Set<string>();
    for (const children of Object.values(levels)) {
      for (const node of children) {
        if (!loaded.has(node.path) || (levels[node.path]?.length ?? 0) > 0) branches.add(node.path);
      }
    }
    return branches;
  });
  readonly visibleFolders = computed(() => {
    const expanded = this.expandedFolders();
    return this.folderTree().filter(node => {
      for (let parent = parentFolder(node.path); parent; parent = parentFolder(parent)) {
        if (!expanded.has(parent)) return false;
      }
      return true;
    });
  });
  readonly folderSizes = signal<{ total: number; folders: Record<string, number> }>({ total: 0, folders: {} });
  readonly expandedSizeFolders = signal(new Set<string>());
  readonly sizeFolderParents = computed(() => new Set(this.settingsFolderTree().map(node => parentFolder(node.path))));
  readonly visibleSizeFolders = computed(() => {
    const open = this.expandedSizeFolders();
    const visible = [{ path: '', depth: -1 }];
    if (!open.has('')) return visible;
    return visible.concat(this.settingsFolderTree().filter(node => {
      for (let parent = parentFolder(node.path); parent; parent = parentFolder(parent)) {
        if (!open.has(parent)) return false;
      }
      return true;
    }));
  });
  readonly storageLocations = signal<StorageLocation[]>([]);
  readonly providers = signal<StorageProvider[]>([{ id: 'local', type: 'local', label: 'Local disk', enabled: true, status: 'ready', message: '' }]);
  readonly currentProvider = signal('local');
  readonly providerConfigured = computed(() => this.providers().some(provider => provider.id === this.currentProvider()));
  readonly defaultProvider = signal('local');
  readonly providerBusy = signal(false);
  readonly operationsNeedingReview = signal(0);
  readonly showFullStoragePaths = signal(false);
  readonly activeTab = signal<'files' | 'links' | 'trash' | 'settings'>('files');
  readonly viewMode = signal<'list' | 'tiles'>('list');
  readonly filePage = signal(1);
  readonly pageDraft = signal('1');
  readonly sortMode = signal<'name' | 'created' | 'modified' | 'size' | 'type'>('name');
  readonly sortDirection = signal<'asc' | 'desc'>('asc');
  readonly renameTarget = signal<Entry | null>(null);
  readonly renameValue = signal('');
  readonly folderDeleteCount = signal(0);
  readonly folderDeletePhrase = signal('');
  readonly pageSize = 20;
  readonly pageCount = computed(() => Math.max(1, Math.ceil(this.entries().length / this.pageSize)));
  readonly sortedEntries = computed(() => {
    const mode = this.sortMode();
    const direction = this.sortDirection() === 'asc' ? 1 : -1;
    const extension = (name: string) => name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLocaleLowerCase() : '';
    return [...this.entries()].sort((a, b) => {
      const aName = a.savedName ?? a.file.name;
      const bName = b.savedName ?? b.file.name;
      const byName = () => aName.localeCompare(bName, undefined, { sensitivity: 'base' });
      let comparison: number;
      if (mode === 'name') comparison = byName();
      else if (mode === 'size') comparison = (a.file.size ?? 0) - (b.file.size ?? 0) || byName();
      else if (mode === 'type') comparison = extension(aName).localeCompare(extension(bName)) || byName();
      else {
        const aDate = mode === 'created' ? a.file.createdAt : a.file.modifiedAt;
        const bDate = mode === 'created' ? b.file.createdAt : b.file.modifiedAt;
        comparison = (aDate ?? 0) - (bDate ?? 0) || byName();
      }
      return comparison * direction;
    });
  });
  readonly visibleEntries = computed(() => {
    const max = this.pageCount();
    const page = Math.min(this.filePage(), max);
    return this.sortedEntries().slice((page - 1) * this.pageSize, page * this.pageSize);
  });
  readonly linkUrl = signal('');
  readonly selectedLinks = signal(new Set<string>());
  readonly editingLink = signal<SavedLink | null>(null);
  readonly editingNote = signal<SavedNote | null>(null);
  readonly editUrl = signal('');
  readonly editTitle = signal('');
  readonly editNoteText = signal('');
  readonly maxNoteLength = 4000;
  readonly copyingNoteId = signal<number | null>(null);
  readonly copiedNoteId = signal<number | null>(null);
  private noteCopyTimer: ReturnType<typeof setTimeout> | undefined;
  readonly busy = signal(false);
  readonly dragging = signal(false);
  readonly folder = signal('Connecting to server…');
  readonly currentFolder = signal('');
  readonly currentSubfolders = computed(() => {
    const children = this.folderLevels()[this.currentFolder()] ?? [];
    const direction = this.sortMode() === 'name' && this.sortDirection() === 'desc' ? -1 : 1;
    return [...children].sort((a, b) => direction * a.path.localeCompare(b.path, undefined, { sensitivity: 'base' }));
  });
  readonly newFolderName = signal('');
  readonly folderMenuOpen = signal(false);
  readonly selected = signal(new Set<Entry>());
  readonly moveTarget = signal('new');
  readonly moveFolder = signal('');
  readonly movePath = signal('');
  readonly movePathPending = computed(() => this.movePath().trim().replace(/^\/+|\/+$/g, '') !== this.moveFolder());
  readonly moveChildren = signal<FolderNode[]>([]);
  readonly moveLoading = signal(false);
  readonly moveProgress = signal<MoveProgress | null>(null);
  readonly movePercent = computed(() => {
    const progress = this.moveProgress();
    if (!progress || progress.phase === 'preparing') return null;
    const ratio = progress.totalBytes > 0 ? progress.completedBytes / progress.totalBytes : progress.processedFiles / Math.max(1, progress.totalFiles);
    return Math.min(99, Math.max(0, Math.floor(ratio * 100)));
  });
  readonly moveError = signal('');
  readonly moveNewFolder = signal('');
  private moveBrowseVersion = 0;
  readonly loading = signal(false);
  private listingVersion = 0;
  readonly savedEntries = computed(() => this.entries().filter(entry => entry.saved));
  readonly notice = signal({ text: '', error: false });
  readonly noticeFading = signal(false);
  private noticeTimers: ReturnType<typeof setTimeout>[] = [];
  readonly previewType = previewType;
  readonly activePreview = signal<({ kind: 'image'; entry?: Entry; downloadUrl?: string } | { kind: 'video' | 'audio'; downloadUrl: string } | { kind: 'office'; format: 'docx' | 'xlsx' } | { kind: 'ebook'; format: 'epub' | 'mobi' }) & { title: string; url: string } | null>(null);
  readonly mediaPreviewFailed = signal(false);
  readonly sharedKeys = signal(new Set<string>());
  readonly shareKey = signal('');
  readonly shareEnabled = signal(false);
  readonly shareBusy = signal(false);
  readonly shareLoading = signal(false);
  readonly shareCopied = signal(false);
  readonly shareUrl = computed(() => this.shareKey() ? `${window.location.origin}${this.shareKey()}` : '');
  readonly pending = computed(() => this.entries().filter(entry => !entry.saved).length);
  readonly saveLabel = computed(() => this.busy() ? 'Saving…' : this.pending() === 1 ? 'Save file' : `Save ${this.pending()} files`);

  constructor() {
    // Show feedback above modal dialogs: a page banner alone sits behind their backdrop.
    effect(() => {
      const text = this.notice().text;
      const message = this.messageEl()?.nativeElement;
      if (!message || typeof message.showPopover !== 'function') return;
      try {
        if (message.matches(':popover-open')) message.hidePopover();
        if (text) message.showPopover();
      } catch { /* Old browsers can still show the in-page message. */ }
    });
    // Success messages dismiss themselves; errors stay until the next action replaces them.
    effect(() => {
      const { text, error } = this.notice();
      this.clearNoticeTimers();
      this.noticeFading.set(false);
      if (!text || error) return;
      this.noticeTimers = [
        setTimeout(() => this.noticeFading.set(true), 3000),
        setTimeout(() => this.notice.set({ text: '', error: false }), 3300),
      ];
    });
  }

  private clearNoticeTimers() {
    for (const timer of this.noticeTimers) clearTimeout(timer);
    this.noticeTimers = [];
  }

  ngOnInit() {
    try {
      const savedSort = window.localStorage.getItem('dropfiles-sort-mode');
      if (savedSort === 'created' || savedSort === 'modified' || savedSort === 'size' || savedSort === 'type' || savedSort === 'name') this.sortMode.set(savedSort);
      const savedDirection = window.localStorage.getItem('dropfiles-sort-direction');
      if (savedDirection === 'asc' || savedDirection === 'desc') this.sortDirection.set(savedDirection);
      else if (this.sortMode() === 'created' || this.sortMode() === 'modified' || this.sortMode() === 'size') this.sortDirection.set('desc');
    } catch { /* Keep the default if storage is unavailable. */ }
    void this.checkAuth();
  }

  setSortMode(mode: string) {
    if (mode !== 'name' && mode !== 'created' && mode !== 'modified' && mode !== 'size' && mode !== 'type') return;
    this.sortMode.set(mode);
    this.setFilePage(1);
    try { window.localStorage.setItem('dropfiles-sort-mode', mode); } catch { /* Sorting still works without persistence. */ }
  }

  toggleSortDirection() {
    this.sortDirection.update(direction => direction === 'asc' ? 'desc' : 'asc');
    this.setFilePage(1);
    try { window.localStorage.setItem('dropfiles-sort-direction', this.sortDirection()); } catch { /* Sorting still works without persistence. */ }
  }

  private async checkAuth() {
    try {
      const status = await this.authApi.status();
      this.authenticated.set(status.authenticated);
      this.mustChangePassword.set(status.mustChangePassword);
      if (status.authenticated && !status.mustChangePassword && !this.followNextTarget()) void this.initializeApp();
    } catch { this.notice.set({ text: 'Could not connect to the server.', error: true }); }
  }

  private followNextTarget(): boolean {
    const next = new URLSearchParams(window.location.search).get('next');
    if (!next || !next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return false;
    if (next === '/' || next === `${window.location.pathname}${window.location.search}`) return false;
    window.location.assign(next);
    return true;
  }

  private async initializeApp() {
    try {
      const state = await this.api.state();
      if (this.destroyed) return;
      if (state.tab === 'files' || state.tab === 'links') this.activeTab.set(state.tab);
      else if (state.tab === 'notes') this.activeTab.set('links');
      if (state.view === 'list' || state.view === 'tiles') this.viewMode.set(state.view);
      if (typeof state.folder === 'string') {
        this.currentFolder.set(state.folder);
        this.expandFolderAncestors(state.folder);
      }
      if (typeof state.provider === 'string') { this.currentProvider.set(state.provider); this.api.provider = state.provider; }
    } catch { /* Keep defaults if saved app state is unavailable. */ }
    if (this.destroyed) return;
    void this.refreshStorage();
    void this.loadSavedImages(this.currentFolder());
    void this.refreshFolderTree();
    void this.loadLinks();
    if (this.currentFolder()) {
      for (let parent = parentFolder(this.currentFolder()); parent; parent = parentFolder(parent)) {
        void this.loadFolderLevel(parent);
      }
    }
  }

  async login() {
    if (this.authBusy()) return;
    this.authBusy.set(true);
    try {
      const status = await this.authApi.login(this.username(), this.password());
      this.authenticated.set(true); this.mustChangePassword.set(status.mustChangePassword); this.password.set('');
      if (!status.mustChangePassword && !this.followNextTarget()) void this.initializeApp();
      this.notice.set({ text: '', error: false });
    } catch { this.notice.set({ text: 'Could not sign in. Check your username and password.', error: true }); }
    finally { this.authBusy.set(false); }
  }

  async changePassword() {
    if (this.authBusy()) return;
    if (this.newPassword().length < 12) { this.notice.set({ text: 'Choose a password with at least 12 characters.', error: true }); return; }
    if (this.newPassword() !== this.confirmPassword()) { this.notice.set({ text: 'Passwords do not match.', error: true }); return; }
    this.authBusy.set(true);
    try {
      await this.authApi.changePassword(this.newPassword());
      this.mustChangePassword.set(false); this.newPassword.set(''); this.confirmPassword.set('');
      this.notice.set({ text: 'Password changed.', error: false });
      if (!this.followNextTarget()) void this.initializeApp();
    } catch (error) { this.notice.set({ text: error instanceof Error ? error.message : 'Could not change password.', error: true }); }
    finally { this.authBusy.set(false); }
  }

  async logout() {
    this.menuOpen.set(false);
    await this.authApi.logout().catch(() => {});
    this.authenticated.set(false); this.mustChangePassword.set(false);
    this.searchResultsVisible.set(false);
  }

  private pendingUiState: UiState | null = null;
  private savingUiState = false;

  private saveUiState(overrides: Partial<UiState> = {}) {
    const currentTab: UiState['tab'] = this.activeTab() === 'links' ? 'links' : 'files';
    this.pendingUiState = {
      tab: overrides.tab ?? currentTab,
      folder: overrides.folder ?? this.currentFolder(),
      view: overrides.view ?? this.viewMode(),
      provider: overrides.provider ?? this.currentProvider(),
    };
    if (!this.savingUiState) void this.flushUiState();
  }

  private async flushUiState() {
    this.savingUiState = true;
    try {
      while (this.pendingUiState) {
        const state = this.pendingUiState;
        this.pendingUiState = null;
        await this.api.saveState(state).catch(() => { /* Keep the UI usable if state persistence is unavailable. */ });
      }
    } finally {
      this.savingUiState = false;
      if (this.pendingUiState) void this.flushUiState();
    }
  }

  formatBytes(bytes: number) {
    if (bytes < 1000) return `${bytes} B`;
    const units = ['kB', 'MB', 'GB', 'TB'];
    const exponent = Math.min(Math.floor(Math.log10(bytes) / 3), units.length);
    return `${(bytes / (1000 ** exponent)).toLocaleString(undefined, { maximumFractionDigits: 2 })} ${units[exponent - 1]}`;
  }

  placeMobileFileMenu(details: HTMLDetailsElement) {
    const menu = details.querySelector<HTMLElement>('.mobile-file-menu');
    if (!menu) return;
    menu.classList.remove('opens-up');
    if (!details.open) return;
    const trigger = details.getBoundingClientRect();
    const height = menu.getBoundingClientRect().height;
    const spaceBelow = window.innerHeight - trigger.bottom;
    const spaceAbove = trigger.top;
    if (height > spaceBelow && spaceAbove > spaceBelow) menu.classList.add('opens-up');
  }

  closeSizeTooltip(event: Event) {
    const target = event.target as HTMLElement | null;
    if (!target?.closest('.size-stat')) this.sizeTooltipOpen.set(false);
    if (!target?.closest('.folder-picker')) this.folderMenuOpen.set(false);
    for (const details of document.querySelectorAll<HTMLDetailsElement>('details.mobile-file-details[open]')) {
      if (!details.contains(target)) details.open = false;
    }
  }

  setTab(tab: 'files' | 'links' | 'trash' | 'settings') {
    if (tab !== 'files') this.searchResultsVisible.set(false);
    if (tab !== 'trash') this.selectedTrash.set(new Set());
    this.activeTab.set(tab);
    this.menuOpen.set(false);
    if (tab === 'settings') {
      void this.openSettings();
    } else {
      if (tab === 'trash') void this.refreshTrash();
      this.saveUiState();
    }
  }

  private rememberFolderLevel(folder: string, children: FolderNode[]) {
    this.folderLevels.update(levels => ({ ...levels, [folder]: children }));
    this.loadedFolders.update(loaded => new Set(loaded).add(folder));
  }

  private async loadFolderLevel(folder: string, force = false) {
    if (!force && this.loadedFolders().has(folder)) return;
    this.rememberFolderLevel(folder, await this.api.folderChildren(folder));
  }

  private async refreshFolderTree() {
    try {
      await this.loadFolderLevel('', true);
      const current = this.currentFolder();
      const pending = new Set(this.expandedFolders());
      for (let parent = current; parent; parent = parentFolder(parent)) pending.add(parent);
      for (const folder of pending) await this.loadFolderLevel(folder, true);
    } catch { /* Folder browsing still works with the current listing. */ }
  }

  async refreshStorage() {
    try {
      const settings = await this.api.storage();
      if (this.destroyed) return;
      this.providers.set(settings.providers);
      this.defaultProvider.set(settings.defaultProvider);
      this.operationsNeedingReview.set(settings.operationsNeedingReview);
    } catch { /* Existing local browsing remains usable if provider status cannot be refreshed. */ }
  }

  async chooseProvider(id: string) {
    if (id === this.currentProvider() || this.busy() || this.loading() || this.pending()) return;
    ++this.listingVersion;
    for (const entry of this.entries()) this.release(entry);
    this.entries.set([]); this.selected.set(new Set());
    this.folderLevels.set({}); this.loadedFolders.set(new Set()); this.expandedFolders.set(new Set());
    this.folderSizes.set({ total: 0, folders: {} }); this.settingsFolderTree.set([]);
    this.currentFolder.set(''); this.setFilePage(1); this.folder.set('Connecting to server…');
    this.currentProvider.set(id); this.api.provider = id;
    this.saveUiState();
    await Promise.all([this.loadSavedImages(''), this.refreshFolderTree()]);
  }

  async updateProvider(id: string, settings: { label?: string; enabled?: boolean; makeDefault?: boolean }) {
    if (this.providerBusy()) return;
    this.providerBusy.set(true);
    try {
      const result = await this.api.updateStorage(id, settings);
      this.providers.set(result.providers); this.defaultProvider.set(result.defaultProvider);
      this.operationsNeedingReview.set(result.operationsNeedingReview);
      this.notice.set({ text: 'Storage settings saved. Existing files remain on their original destination.', error: false });
      if (settings.makeDefault && !this.pending()) await this.chooseProvider(id);
    } catch (error) { this.notice.set({ text: error instanceof Error ? error.message : 'Could not update storage.', error: true }); }
    finally { this.providerBusy.set(false); }
  }

  async testProvider(id: string) {
    if (this.providerBusy()) return;
    this.providerBusy.set(true);
    try {
      const result = await this.api.testStorage(id);
      this.notice.set({ text: result.message, error: result.status !== 'ready' });
      await this.refreshStorage();
    } catch (error) { this.notice.set({ text: error instanceof Error ? error.message : 'Could not test storage.', error: true }); }
    finally { this.providerBusy.set(false); }
  }

  async openSettings() {
    this.expandedSizeFolders.set(new Set());
    void this.refreshStorage();
    try {
      const [settings, links, sizes] = await Promise.all([this.api.settings(), this.api.links(), this.api.folderSizes()]);
      this.folderSizes.set(sizes);
      this.settingsFolderTree.set(sizes.tree ?? await this.api.folderTree());
      this.storageLocations.set(settings.storageLocations ?? [
        { key: 'uploadFolder', label: 'Files and folders', path: settings.uploadFolder },
        { key: 'database', label: 'SQLite database (links, metadata, app state)', path: settings.database },
      ]);
      this.links.set(links);
    } catch { this.notice.set({ text: 'Could not load app settings.', error: true }); }
  }
  toggleStoragePaths() { this.showFullStoragePaths.update(show => !show); }
  toggleSizeFolder(folder: string) { this.expandedSizeFolders.update(open => { const next = new Set(open); next.has(folder) ? next.delete(folder) : next.add(folder); return next; }); }
  setViewMode(view: 'list' | 'tiles') { this.viewMode.set(view); this.saveUiState(); }
  setFilePage(page: number) {
    this.filePage.set(Math.max(1, Math.min(this.pageCount(), page)));
    this.pageDraft.set(String(this.filePage()));
  }
  goToFilePage(input?: HTMLInputElement) {
    const raw = (input?.value ?? this.pageDraft()).trim();
    const page = Number(raw);
    if (!/^\d+$/.test(raw) || page < 1 || page > this.pageCount()) {
      this.restorePageDraft(input);
      return;
    }
    this.setFilePage(page);
    if (input) input.value = this.pageDraft();
  }
  restorePageDraft(input?: HTMLInputElement) {
    this.pageDraft.set(String(this.filePage()));
    if (input) input.value = this.pageDraft();
  }
  async requestFolderDelete(dialog: HTMLDialogElement) {
    const folder = this.currentFolder();
    if (!folder || this.busy()) return;
    this.busy.set(true);
    try {
      const result = await this.api.deleteFolder(folder);
      if (result.requiresConfirmation) {
        this.folderDeleteCount.set(result.fileCount ?? 0);
        this.folderDeletePhrase.set('');
        dialog.showModal();
      } else if (result.deleted) await this.finishFolderDelete(folder);
    } catch (error) { this.notice.set({ text: error instanceof Error ? error.message : 'Could not delete the folder.', error: true }); }
    finally { this.busy.set(false); }
  }

  async confirmFolderDelete(dialog: HTMLDialogElement) {
    const folder = this.currentFolder();
    if (!folder || this.busy()) return;
    this.busy.set(true);
    try {
      const result = await this.api.deleteFolder(folder, this.folderDeletePhrase());
      if (result.deleted) {
        dialog.close();
        await this.finishFolderDelete(folder);
      }
    } catch (error) { this.notice.set({ text: error instanceof Error ? error.message : 'Could not delete the folder.', error: true }); }
    finally { this.busy.set(false); }
  }

  private async finishFolderDelete(folder: string) {
    this.busy.set(false);
    const parent = folder.includes('/') ? folder.slice(0, folder.lastIndexOf('/')) : '';
    this.selected.set(new Set());
    await this.openFolder(parent);
    await this.refreshFolderTree();
    this.notice.set({ text: 'Folder deleted.', error: false });
  }

  startRename(entry: Entry, dialog: HTMLDialogElement) {
    this.renameTarget.set(entry);
    this.renameValue.set(entry.savedName ?? entry.file.name);
    dialog.showModal();
  }
  async confirmRename(dialog: HTMLDialogElement) {
    const entry = this.renameTarget();
    const newName = this.renameValue().trim();
    if (!entry || !newName || this.busy()) return;
    this.busy.set(true);
    try {
      const result = await this.api.renameFile(this.currentFolder(), entry.savedName ?? entry.file.name, newName);
      entry.file = { ...entry.file, name: result.name, size: entry.file.size, image: /\.(apng|avif|bmp|gif|heic|heif|ico|jfif|jpe?g|png|svg|tiff?|webp)$/i.test(result.name) };
      entry.savedName = result.name;
      if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
      entry.previewUrl = entry.file.image ? imageUrl(result.name, this.currentFolder(), this.currentProvider()) : undefined;
      this.entries.update(items => [...items]);
      this.selected.update(items => new Set(items));
      dialog.close();
      this.notice.set({ text: 'File renamed.', error: false });
    } catch (error) { this.notice.set({ text: error instanceof Error ? error.message : 'Could not rename the file.', error: true }); }
    finally { this.busy.set(false); }
  }

  isLink(item: SavedItem): item is SavedLink { return isLinkNote(item); }

  itemKey(item: SavedItem) { return isLinkNote(item) ? item.url : `note:${item.id}`; }

  itemShareUrl(item: SavedItem) {
    if (isLinkNote(item)) return `/share/link?${new URLSearchParams({ url: item.url })}`;
    return `/share/note?id=${item.id}`;
  }

  fileShareUrl(entry: Entry) {
    const name = entry.savedName ?? entry.file.name;
    const image = entry.file.image ?? /\.(apng|avif|bmp|gif|heic|heif|ico|jfif|jpe?g|png|svg|tiff?|webp)$/i.test(name);
    const params = new URLSearchParams({ name });
    if (this.currentFolder()) params.set('folder', this.currentFolder());
    const provider = entry.file.provider ?? this.currentProvider();
    if (provider !== 'local') params.set('provider', provider);
    return `/share/${image ? 'image' : 'file'}?${params}`;
  }

  isShared(path: string) { return this.sharedKeys().has(path); }

  private async refreshShared(keys: string[]) {
    const results = await Promise.all(keys.map(async key => {
      try { return (await this.api.shareState(key)).enabled ? key : null; }
      catch { return null; }
    }));
    this.sharedKeys.set(new Set(results.filter((key): key is string => key !== null)));
  }

  async openShare(path: string, dialog: HTMLDialogElement) {
    this.shareKey.set(path);
    this.shareEnabled.set(false);
    this.shareCopied.set(false);
    this.shareBusy.set(false);
    this.shareLoading.set(true);
    dialog.showModal();
    try {
      const state = await this.api.shareState(path);
      if (this.shareKey() !== path) return;
      this.shareEnabled.set(state.enabled);
      this.sharedKeys.update(keys => { const next = new Set(keys); state.enabled ? next.add(state.key) : next.delete(state.key); return next; });
      this.shareKey.set(state.key);
      this.shareLoading.set(false);
    } catch (error) {
      if (this.shareKey() !== path) return;
      this.shareLoading.set(false);
      this.notice.set({ text: error instanceof Error ? error.message : 'Could not load sharing settings.', error: true });
    }
  }

  closeShare() {
    this.shareKey.set('');
    this.shareEnabled.set(false);
    this.shareBusy.set(false);
    this.shareLoading.set(false);
    this.shareCopied.set(false);
  }

  async setShare(enabled: boolean) {
    if (this.shareBusy() || this.shareLoading()) return;
    const key = this.shareKey();
    if (!key) return;
    this.shareBusy.set(true);
    this.shareCopied.set(false);
    try {
      const state = await this.api.setShare(key, enabled);
      if (this.shareKey() !== key) return;
      this.shareKey.set(state.key);
      this.shareEnabled.set(state.enabled);
      this.notice.set({ text: state.enabled ? 'Shared link enabled. Anyone with the link can open it.' : 'Shared link disabled.', error: false });
    } catch (error) {
      if (this.shareKey() !== key) return;
      this.notice.set({ text: error instanceof Error ? error.message : 'Could not update sharing.', error: true });
    } finally {
      this.shareBusy.set(false);
    }
  }

  async copyNote(note: SavedNote) {
    if (this.copyingNoteId() !== null) return;
    this.copyingNoteId.set(note.id);
    this.copiedNoteId.set(null);
    if (this.noteCopyTimer) clearTimeout(this.noteCopyTimer);
    try {
      const copied = await this.copyText(note.text);
      if (this.destroyed) return;
      if (copied) {
        this.copiedNoteId.set(note.id);
        this.notice.set({ text: 'Note text copied.', error: false });
        this.noteCopyTimer = setTimeout(() => this.copiedNoteId.set(null), 2000);
      } else {
        this.notice.set({ text: 'Could not copy automatically. Open the note, select its text and copy it manually.', error: true });
      }
    } finally { this.copyingNoteId.set(null); }
  }

  private async copyText(text: string): Promise<boolean> {
    try {
      if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
    } catch { /* HTTP LAN browsers/permission denials may need the selection fallback. */ }
    return this.copyWithSelection(text);
  }

  async copyShareLink() {
    if (!this.shareEnabled()) return;
    const absolute = this.shareUrl();
    if (await this.copyText(absolute)) {
      this.shareCopied.set(true);
      return;
    }
    const field = document.querySelector<HTMLInputElement>('.share-link-row input');
    field?.focus();
    field?.select();
    this.notice.set({ text: 'Could not copy automatically. The link is selected — press Ctrl+C to copy it.', error: true });
  }

  private copyWithSelection(text: string) {
    const container = document.querySelector('dialog[open]') ?? document.body;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const input = document.createElement('textarea');
    input.className = 'clipboard-copy-buffer';
    input.tabIndex = -1;
    input.value = text;
    input.setAttribute('readonly', '');
    input.style.position = 'fixed';
    input.style.top = '0';
    input.style.left = '0';
    input.style.width = '1px';
    input.style.height = '1px';
    input.style.opacity = '0';
    try {
      container.appendChild(input);
      input.focus();
      input.select();
      input.setSelectionRange(0, text.length);
      return document.execCommand('copy');
    } catch { return false; }
    finally { input.remove(); previousFocus?.focus({ preventScroll: true }); }
  }

  notePreview(text: string) { return text.length > 120 ? `${text.slice(0, 120)}...` : text; }

  markdown(text: string) { return markdownToHtml(text); }

  async loadLinks() {
    await Promise.all([this.refreshTrash(), this.api.links().then(links => {
      this.links.set(links);
      void this.refreshShared(links.map(item => this.itemShareUrl(item)));
    }).catch(() => { /* The file list remains usable if note storage is unavailable. */ })]);
  }

  private async refreshTrash() {
    try { this.trash.set(await this.api.trash()); } catch { /* Keep the previous list if the server is unavailable. */ }
  }

  toggleLink(key: string, checked: boolean) {
    this.selectedLinks.update(previous => { const next = new Set(previous); checked ? next.add(key) : next.delete(key); return next; });
  }

  selectAllLinks(checked: boolean) { this.selectedLinks.set(new Set(checked ? this.links().map(item => this.itemKey(item)) : [])); }

  openLinkEditor(item: SavedItem) {
    if (!isLinkNote(item)) return;
    this.editingNote.set(null);
    this.editingLink.set(item); this.editUrl.set(item.url); this.editTitle.set(item.title);
  }

  openNoteEditor(item: SavedItem) {
    if (isLinkNote(item)) return;
    this.editingLink.set(null);
    this.editingNote.set(item); this.editNoteText.set(item.text);
  }

  async saveLinkEdit(dialog: HTMLDialogElement) {
    const current = this.editingLink();
    if (!current) return;
    try {
      const updated = await this.api.updateLink(current.url, this.editUrl().trim(), this.editTitle().trim());
      this.links.update(items => items.map(item => isLinkNote(item) && item.url === current.url ? updated : item));
      this.selectedLinks.update(selected => { const next = new Set(selected); next.delete(current.url); return next; });
      dialog.close();
      this.editingLink.set(null);
      this.notice.set({ text: 'Link updated.', error: false });
    } catch (error) { this.notice.set({ text: error instanceof Error ? error.message : 'Could not update the link.', error: true }); }
  }

  async saveNoteEdit(dialog: HTMLDialogElement) {
    const current = this.editingNote();
    if (!current) return;
    const text = this.editNoteText().trim();
    if (!text) { this.notice.set({ text: 'Enter a note.', error: true }); return; }
    if (text.length > this.maxNoteLength) { this.notice.set({ text: `Notes must be ${this.maxNoteLength} characters or fewer.`, error: true }); return; }
    try {
      const updated = await this.api.updateNote(current.id, text);
      const key = `note:${current.id}`;
      this.links.update(items => items.map(item => this.itemKey(item) === key ? updated : item));
      this.selectedLinks.update(selected => { const next = new Set(selected); next.delete(key); return next; });
      dialog.close();
      this.editingNote.set(null);
      this.notice.set({ text: 'Note updated.', error: false });
    } catch (error) { this.notice.set({ text: error instanceof Error ? error.message : 'Could not update the note.', error: true }); }
  }

  async deleteLinks(keys: string[]) {
    if (!keys.length || !confirm(`Move ${keys.length} selected ${keys.length === 1 ? 'item' : 'items'} to Trash?`)) return;
    try {
      const deleted = new Set(await this.api.deleteLinks(keys));
      this.links.update(items => items.filter(item => !deleted.has(this.itemKey(item))));
      this.selectedLinks.set(new Set());
      this.trash.set(await this.api.trash());
      this.notice.set({ text: `Moved ${deleted.size} ${deleted.size === 1 ? 'item' : 'items'} to Trash.`, error: false });
    } catch (error) { this.notice.set({ text: error instanceof Error ? error.message : 'Could not delete notes.', error: true }); }
  }

  toggleTrash(key: string, checked: boolean) {
    this.selectedTrash.update(previous => { const next = new Set(previous); checked ? next.add(key) : next.delete(key); return next; });
  }

  async applyTrashAction(action: 'restore' | 'purge', all = false) {
    const items = all ? this.actionableTrash() : this.checkedTrash();
    if (this.busy() || !items.length) return;
    const scope = `${all ? 'all ' : ''}${items.length} ${all ? 'available' : 'selected'} ${items.length === 1 ? 'item' : 'items'}`;
    const prompt = action === 'restore' ? `Restore ${scope} from Trash?` : `Permanently delete ${scope} from Trash? This cannot be undone.`;
    if (!confirm(prompt)) return;
    this.busy.set(true);
    const done = new Set<string>();
    let detail = '';
    const run = async (request: Promise<{ changed: string[] }>) => {
      try { for (const key of (await request).changed) done.add(key); }
      catch (error) { if (error instanceof Error) detail ||= error.message; }
    };
    try {
      const keys = items.filter(item => item.kind !== 'file').map(item => item.key);
      if (keys.length) await run(action === 'restore' ? this.api.restoreTrash(keys) : this.api.purgeTrash(keys));
      for (const item of items) if (item.kind === 'file') await run(this.api.fileTrashAction(item.key, action));
      const missing = items.length - done.size;
      if (action === 'restore' && keys.some(key => done.has(key))) await this.loadLinks();
      else if (missing) await this.refreshTrash();
      this.trash.update(list => list.filter(item => !done.has(item.key)));
      this.selectedTrash.set(new Set(this.checkedTrash().map(item => item.key)));
      if (action === 'restore' && items.some(item => item.kind === 'file' && done.has(item.key) && item.provider === this.currentProvider() && item.folder === this.currentFolder())) await this.loadSavedImages();
      const result = `${done.size} ${done.size === 1 ? 'item' : 'items'} ${action === 'restore' ? 'restored' : 'permanently deleted'}.`;
      this.notice.set({ text: missing ? `${result} Could not confirm ${missing}. ${detail}`.trim() : result, error: missing > 0 });
    } finally { this.busy.set(false); }
  }

  async saveLink() {
    const content = this.linkUrl().trim();
    if (this.busy() || !content) return;
    if (content.length > this.maxNoteLength) {
      this.notice.set({ text: `Notes must be ${this.maxNoteLength} characters or fewer.`, error: true });
      return;
    }
    const isLink = isLinkText(content);
    try {
      const saved = await this.api.saveLink(content);
      if (isLink && isLinkNote(saved)) {
        this.links.update(items => [...items, saved]);
        this.notice.set({ text: 'Link saved for everyone using this Dropfiles server.', error: false });
      } else {
        const note: SavedNote = !isLinkNote(saved) ? saved : { id: Date.now(), text: content };
        this.links.update(items => [...items, note]);
        this.notice.set({ text: 'Note saved for everyone using this Dropfiles server.', error: false });
      }
      this.linkUrl.set('');
    } catch (error) {
      this.notice.set({ text: error instanceof Error ? error.message : isLink ? 'Could not save the link.' : 'Could not save the note.', error: true });
    }
  }


  ngOnDestroy() {
    this.destroyed = true;
    if (this.noteCopyTimer) clearTimeout(this.noteCopyTimer);
    this.clearNoticeTimers();
    for (const entry of this.entries()) this.release(entry);
  }

  private release(entry: Entry) {
    if (entry.upload && entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
  }

  async loadSavedImages(destination = this.currentFolder()) {
    const provider = this.currentProvider();
    const version = ++this.listingVersion;
    this.loading.set(true);
    try {
      const { folder, images, files, folders } = await this.api.images(destination);
      if (this.destroyed || version !== this.listingVersion) return;
      const changed = destination !== this.currentFolder();
      this.currentFolder.set(destination);
      this.saveUiState();
      this.folder.set(folder);
      if (folders) {
        const depth = destination ? destination.split('/').length : 0;
        this.rememberFolderLevel(destination, folders.map(name => ({ path: destination ? `${destination}/${name}` : name, depth })));
      }
      this.entries.update(entries => {
        if (changed) {
          for (const entry of entries) if (entry.saved) this.release(entry);
          entries = entries.filter(entry => !entry.saved);
        }
        const shown = new Set(entries.filter(entry => entry.saved).map(entry => entry.savedName ?? entry.file.name));
        return [...entries, ...(files ?? images).filter(file => !shown.has(file.name)).map(file => ({
          file: { ...file, provider: file.provider ?? provider }, saved: true, previewUrl: file.image === false ? undefined : imageUrl(file.name, destination, file.provider ?? provider),
        }))];
      });
      if (changed) {
        this.expandFolderAncestors(destination);
        this.selectAll(false);
        this.setFilePage(1);
      }
      this.setFilePage(this.filePage());
      void this.refreshShared(this.entries().filter(entry => entry.saved).map(entry => this.fileShareUrl(entry)));
    } catch (error) {
      if (this.destroyed || version !== this.listingVersion) return;
      if (this.folder() === 'Connecting to server…') this.folder.set('Unavailable');
      this.notice.set({ text: error instanceof Error ? error.message : 'Couldn’t load the root folder. Make sure the Dropfiles server is running, then refresh.', error: true });
    } finally {
      if (version === this.listingVersion) this.loading.set(false);
    }
  }

  showCreateFolder(dialog: HTMLDialogElement) {
    this.folderMenuOpen.set(false);
    this.newFolderName.set('');
    dialog.showModal();
  }

  private expandFolderAncestors(path: string) {
    this.expandedFolders.update(expanded => {
      const next = new Set(expanded);
      for (let parent = parentFolder(path); parent; parent = parentFolder(parent)) next.add(parent);
      return next;
    });
  }

  async toggleFolderBranch(path: string) {
    if (this.expandedFolders().has(path)) {
      this.expandedFolders.update(expanded => {
        const next = new Set(expanded);
        next.delete(path);
        return next;
      });
      return;
    }
    try { await this.loadFolderLevel(path); }
    catch { this.notice.set({ text: 'Could not load that folder.', error: true }); return; }
    this.expandedFolders.update(expanded => new Set(expanded).add(path));
  }

  chooseFolder(destination: string) {
    this.folderMenuOpen.set(false);
    if (destination !== this.currentFolder()) void this.openFolder(destination);
  }

  async createAndOpenFolder(dialog?: HTMLDialogElement) {
    const name = this.newFolderName().trim();
    if (!name || this.busy() || this.loading()) return;
    this.busy.set(true);
    try {
      const destination = this.currentFolder() ? `${this.currentFolder()}/${name}` : name;
      const created = await this.api.createFolder(name, this.currentFolder());
      // Make the new folder selectable immediately; refresh from the server to
      // reconcile the tree (including any concurrently-created folders).
      const parent = this.currentFolder();
      const depth = created.path.split('/').length - 1;
      this.folderLevels.update(levels => {
        const children = levels[parent] ?? [];
        if (children.some(node => node.path === created.path)) return levels;
        return { ...levels, [parent]: [...children, { path: created.path, depth }].sort((a, b) => a.path.localeCompare(b.path)) };
      });
      await this.refreshFolderTree();
      this.newFolderName.set('');
      dialog?.close();
      await this.openFolder(destination);
    } catch (error) {
      this.notice.set({ text: error instanceof Error ? error.message : 'Could not create the folder.', error: true });
    } finally { this.busy.set(false); }
  }

  async openFolder(destination: string, picker?: HTMLSelectElement) {
    if (this.busy() || this.loading()) {
      if (picker) picker.value = this.currentFolder();
      return;
    }
    this.notice.set({ text: '', error: false });
    this.saveUiState({ folder: destination });
    await this.loadSavedImages(destination);
    if (picker) picker.value = this.currentFolder();
  }

  warnMoving(event: BeforeUnloadEvent) {
    if (!this.moveProgress()) return;
    event.preventDefault();
    event.returnValue = '';
  }

  showMoveDialog(dialog: HTMLDialogElement) {
    this.moveNewFolder.set('');
    dialog.showModal();
    void this.browseMoveFolder('');
  }

  moveParent() {
    return parentFolder(this.moveFolder());
  }

  async browseMoveFolder(path: string) {
    if (this.busy()) return;
    const version = ++this.moveBrowseVersion;
    this.moveLoading.set(false);
    const folder = path.trim().replace(/^\/+|\/+$/g, '');
    if (folder.split('/').some(part => part === '.' || part === '..') || folder.includes('\\')) {
      this.moveError.set('Enter a folder path relative to Root, such as Photos/2026.');
      return;
    }
    this.moveLoading.set(true);
    this.moveError.set('');
    try {
      const children = await this.api.folderChildren(folder);
      if (version !== this.moveBrowseVersion) return;
      this.moveFolder.set(folder);
      this.movePath.set(folder);
      this.moveChildren.set(children);
    } catch (error) {
      if (version === this.moveBrowseVersion) this.moveError.set(error instanceof Error ? error.message : 'Could not open that folder.');
    } finally {
      if (version === this.moveBrowseVersion) this.moveLoading.set(false);
    }
  }

  async confirmMove(dialog: HTMLDialogElement) {
    if (this.moveLoading() || this.movePathPending() || this.busy() || this.loading() || !this.selected().size) return;
    const name = this.moveNewFolder().trim();
    if (name && (name === '.' || name === '..' || /[/\\]/.test(name))) {
      this.moveError.set('Enter a single new folder name.');
      return;
    }
    const target = name ? [this.moveFolder(), name].filter(Boolean).join('/') : this.moveFolder();
    if (target === this.currentFolder()) return;
    await this.moveSelected(target);
    if (!this.notice().error) dialog.close();
    else this.moveError.set(this.notice().text);
  }

  submitMove(choice: string, newName: string) {
    if (choice === 'new' && !newName.trim()) {
      this.notice.set({ text: 'Enter a subfolder name.', error: true });
      return;
    }
    const target = choice === 'new' ? newName.trim() : choice.slice(1);
    if (target === this.currentFolder()) {
      this.notice.set({ text: 'Choose a different folder.', error: true });
      return;
    }
    return this.moveSelected(target);
  }

  select(entry: Entry, checked: boolean) {
    this.selected.update(previous => {
      const next = new Set(previous);
      if (checked) next.add(entry); else next.delete(entry);
      return next;
    });
    if (!this.selected().size) this.moveTarget.set('new');
  }

  selectAll(checked: boolean) {
    this.selected.set(new Set(checked ? this.savedEntries() : []));
    if (!this.selected().size) this.moveTarget.set('new');
  }

  async deleteSelected() {
    const chosen = [...this.selected()];
    if (this.busy() || this.loading() || !chosen.length || !confirm(`Move ${chosen.length} selected ${chosen.length === 1 ? 'file' : 'files'} to Trash?`)) return;
    this.busy.set(true);
    try {
      const names = chosen.map(entry => entry.savedName ?? entry.file.name);
      const result = await this.api.deleteFiles(this.currentFolder(), names);
      const deleted = new Set(result.moved);
      this.entries.update(entries => entries.filter(entry => {
        if (!entry.saved || !deleted.has(entry.savedName ?? entry.file.name)) return true;
        this.release(entry);
        return false;
      }));
      this.setFilePage(this.filePage());
      this.selectAll(false);
      await this.refreshTrash();
      this.notice.set({ text: result.failed.length ? `Moved ${deleted.size} to Trash; could not move ${result.failed.length}.` : `Moved ${deleted.size} ${deleted.size === 1 ? 'file' : 'files'} to Trash.`, error: result.failed.length > 0 });
    } catch (error) {
      this.notice.set({ text: error instanceof Error ? error.message : 'Could not delete selected files.', error: true });
    } finally { this.busy.set(false); }
  }

  async downloadSelected() {
    const chosen = [...this.selected()];
    if (!chosen.length) return;
    if (chosen.length === 1) {
      const entry = chosen[0];
      const anchor = document.createElement('a');
      anchor.href = this.api.downloadUrl(entry.savedName ?? entry.file.name, this.currentFolder(), entry.file.provider ?? this.currentProvider());
      anchor.download = entry.savedName ?? entry.file.name;
      anchor.click();
      return;
    }
    const names = chosen.map(entry => entry.savedName ?? entry.file.name);
    try {
      const blob = await this.api.downloadZip(this.currentFolder(), names);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = this.currentFolder() ? `${this.currentFolder()}.zip` : 'dropfiles.zip';
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      this.notice.set({ text: error instanceof Error ? error.message : 'Could not download the selected files.', error: true });
    }
  }

  async moveSelected(target: string) {
    if (this.busy() || this.loading() || !this.selected().size || target === this.currentFolder()) return;
    this.busy.set(true);
    const nameOf = (entry: Entry) => entry.savedName ?? entry.file.name;
    this.moveProgress.set({ phase: 'preparing', totalFiles: this.selected().size, processedFiles: 0, totalBytes: 0, completedBytes: 0, currentFile: '' });
    try {
      const { moved, failed } = await this.api.group(this.currentFolder(), target, [...this.selected()].map(nameOf), progress => this.moveProgress.set(progress));
      const movedNames = new Set(moved);
      this.entries.update(entries => entries.filter(entry => {
        if (!entry.saved || !movedNames.has(nameOf(entry))) return true;
        this.release(entry);
        return false;
      }));
      this.setFilePage(this.filePage());
      this.selected.update(entries => new Set([...entries].filter(entry => !movedNames.has(nameOf(entry)))));
      if (!this.selected().size) this.moveTarget.set('new');
      const text = `Moved ${moved.length} ${moved.length === 1 ? 'file' : 'files'} to ${target || this.folder()}.`;
      this.notice.set({ text: failed.length ? `${text} Couldn’t move ${failed.length}.` : text, error: failed.length > 0 });
      if (moved.length && !failed.length) {
        // Let openFolder run after the move operation releases its busy guard.
        this.busy.set(false);
        await Promise.all([this.refreshFolderTree(), this.openFolder(target)]);
      }
    } catch (error) {
      this.notice.set({ text: error instanceof Error ? error.message : 'Could not move the selected files.', error: true });
    } finally {
      this.moveProgress.set(null);
      this.busy.set(false);
    }
  }

  addFiles(files: File[]) {
    if (this.busy() || !files.length) return;
    this.notice.set({ text: '', error: false });
    this.entries.update(entries => [...entries, ...files.map(file => ({
      file, upload: file, saved: false, previewUrl: isImage(file) ? URL.createObjectURL(file) : undefined,
    }))]);
    this.setFilePage(this.pageCount());
  }

  onInput(input: HTMLInputElement) {
    this.addFiles(Array.from(input.files ?? []));
    input.value = '';
  }

  remove(entry: Entry) {
    if (this.busy() || !entry.upload) return;
    this.entries.update(entries => entries.filter(item => item !== entry));
    this.setFilePage(this.filePage());
    this.release(entry);
    this.select(entry, false);
  }

  onDragEnter(event: DragEvent) {
    if (!hasFiles(event) || this.busy()) return;
    event.preventDefault();
    this.dragDepth++;
    this.dragging.set(true);
  }

  onDragLeave() {
    this.dragDepth = Math.max(0, this.dragDepth - 1);
    this.dragging.set(this.dragDepth > 0);
  }

  onDrop(event: DragEvent) {
    const transfer = event.dataTransfer;
    if (!transfer || !hasFiles(event)) return;
    event.preventDefault();
    if (this.busy()) return;
    const items = Array.from(transfer.items).filter(item => item.kind === 'file');
    const directories = items.map(item => Boolean(item.webkitGetAsEntry?.()?.isDirectory));
    const files = items.length
      ? items.flatMap((item, index) => {
          const file = !directories[index] && item.getAsFile();
          return file ? [file] : [];
        })
      : Array.from(transfer.files);
    this.addFiles(files);
    if (directories.some(Boolean)) this.notice.set({ text: 'Add individual files rather than folders.', error: true });
    if (files.length) void this.saveFiles();
  }

  onWindowDragOver(event: DragEvent) {
    if (!event.dataTransfer || !hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = this.dragging() && !this.busy() ? 'copy' : 'none';
  }

  onWindowDrop(event: DragEvent) {
    if (hasFiles(event)) event.preventDefault();
    this.dragDepth = 0;
    this.dragging.set(false);
  }

  imageStatus(entry: Entry, state: Entry['imageState']) {
    entry.imageState = state;
  }

  onDemandImage(entry: Entry) {
    return entry.saved && Boolean(entry.previewUrl) && (entry.file.provider ?? this.currentProvider()) !== 'local';
  }

  mediaPreviewUrl(entry: Entry) {
    return mediaPreviewUrl(entry.savedName ?? entry.file.name, this.currentFolder(), entry.file.provider ?? this.currentProvider());
  }

  openEntryPreview(entry: Entry, dialog: HTMLDialogElement) {
    if (!entry.saved) return;
    this.openSavedPreview(entry.savedName ?? entry.file.name, this.currentFolder(), entry.file.provider ?? this.currentProvider(), dialog);
  }

  openSavedPreview(title: string, folder: string, provider: string, dialog: HTMLDialogElement) {
    const type = previewType(title);
    if (!type || type.kind === 'pdf') return; // PDFs open in the browser's viewer.
    const downloadUrl = this.api.downloadUrl(title, folder, provider);
    this.mediaPreviewFailed.set(false);
    if (type.kind === 'image') this.activePreview.set({ kind: 'image', title, url: imageUrl(title, folder, provider), downloadUrl });
    else if (type.kind === 'office' || type.kind === 'ebook') this.activePreview.set({ ...type, title, url: downloadUrl });
    else this.activePreview.set({ kind: type.kind, title, url: mediaPreviewUrl(title, folder, provider), downloadUrl });
    dialog.showModal();
  }

  private showImagePreview(entry: Entry) {
    if (!entry.previewUrl) return;
    const title = entry.savedName ?? entry.file.name;
    const downloadUrl = this.onDemandImage(entry)
      ? this.api.downloadUrl(title, this.currentFolder(), entry.file.provider ?? this.currentProvider()) : undefined;
    this.mediaPreviewFailed.set(false);
    this.activePreview.set({ kind: 'image', entry, url: entry.previewUrl, title, downloadUrl });
  }

  openPreview(entry: Entry, dialog: HTMLDialogElement) {
    if (!entry.previewUrl) return;
    this.showImagePreview(entry);
    dialog.showModal();
  }

  changePreview(direction: -1 | 1) {
    const current = this.activePreview();
    if (current?.kind !== 'image' || !current.entry) return;
    const images = this.sortedEntries().filter(entry => Boolean(entry.previewUrl));
    const index = images.indexOf(current.entry);
    const next = images[index + direction];
    if (next) this.showImagePreview(next);
  }

  canNavigatePreview(direction: -1 | 1) {
    const current = this.activePreview();
    if (current?.kind !== 'image' || !current.entry) return false;
    const images = this.sortedEntries().filter(entry => Boolean(entry.previewUrl));
    const index = images.indexOf(current.entry);
    return index + direction >= 0 && index + direction < images.length;
  }

  onPreviewKey(event: KeyboardEvent) {
    const preview = this.activePreview();
    if (preview?.kind !== 'image' || !preview.entry) return;
    if (event.key === 'ArrowLeft') { event.preventDefault(); this.changePreview(-1); }
    if (event.key === 'ArrowRight') { event.preventDefault(); this.changePreview(1); }
  }

  onBackdrop(event: MouseEvent, dialog: HTMLDialogElement) {
    if (event.target !== dialog) return;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) dialog.close();
  }

  fileMeta(entry: Entry) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = entry.file.size;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    const details = [`${Number(value.toFixed(1))} ${units[unit]}`];
    if (entry.savedName && entry.savedName !== entry.file.name) details.push(`Saved as ${entry.savedName}`);
    if (entry.imageState === 'error') details.push('Preview unavailable');
    return details.join(' · ');
  }

  async saveFiles() {
    if (this.busy() || this.loading() || !this.pending()) return;
    this.busy.set(true);
    this.notice.set({ text: '', error: false });
    let saved = 0;
    let failed = 0;
    let lastError = '';
    try {
      for (const entry of this.entries()) {
        if (entry.saved || !entry.upload || this.destroyed) continue;
        try {
          const destination = this.currentFolder();
          const result = await (destination ? this.api.upload(entry.upload, destination) : this.api.upload(entry.upload));
          const name = result.name;
          entry.saved = true;
          entry.savedName = name;
          entry.file = { ...entry.file, name: entry.file.name, size: entry.file.size, provider: result.provider ?? this.currentProvider(), id: result.id };
          this.entries.update(entries => [...entries]);
          saved++;
        } catch (error) {
          failed++;
          lastError = `${entry.file.name}: ${error instanceof Error ? error.message : 'Upload failed.'}`;
        }
      }
      const result = saved ? `Saved ${saved} ${saved === 1 ? 'file' : 'files'}.` : '';
      const text = failed ? `${result} ${failed} ${failed === 1 ? 'file' : 'files'} couldn’t be saved. ${lastError}`.trim() : result;
      this.notice.set({ text, error: failed > 0 });
    } finally {
      this.busy.set(false);
      // Keep the current tab and focus after saving.
    }
  }
}
