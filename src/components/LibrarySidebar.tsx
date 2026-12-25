import type { ComponentChildren } from 'preact';
import { memo } from './memo';
import { useMemo, useRef, useState } from 'preact/hooks';
import {
  Clock,
  FilePlus2,
  FileUp,
  Folder as FolderIcon,
  FolderPlus,
  Hash,
  Inbox,
  Monitor,
  Moon,
  Search,
  Settings,
  Star,
  Sun,
  Trash2,
} from 'lucide-preact';
import type { Folder, NoteSummary, ThemeMode } from '../types';
import { getFolderDepth } from '../engine/storage';

export type LibraryFilter =
  | { kind: 'all' }
  | { kind: 'recents' }
  | { kind: 'favorites' }
  | { kind: 'trash' }
  | { kind: 'folder'; folderId: string }
  | { kind: 'tag'; tag: string };

interface LibrarySidebarProps {
  collapsed: boolean;
  notes: NoteSummary[];
  folders: Folder[];
  filter: LibraryFilter;
  searchQuery: string;
  themeMode: ThemeMode;
  onCycleTheme: () => void;
  onSearchChange: (q: string) => void;
  onSelectFilter: (f: LibraryFilter) => void;
  onNewNote: () => void;
  onTriggerPdfImport: () => void;
  onCreateFolder: (name: string, parentId: string | null, color: string) => void;
  onRenameFolder: (folderId: string, newName: string) => void;
  onDeleteFolder: (folderId: string) => void;
  onMoveNoteToFolder: (noteId: string, folderId: string | null) => void;
  onOpenSettings: () => void;
}

const FOLDER_COLORS = ['#c85a32', '#2563eb', '#15803d', '#b45309', '#475569'];

export interface LibraryStats {
  activeCount: number;
  favoriteCount: number;
  trashCount: number;
  folderCounts: ReadonlyMap<string, number>;
  tags: readonly string[];
}

/**
 * Aggregates everything the sidebar shows about notes in one pass. `notes` gets a new
 * identity after every stroke, so unchanged parts of `prev` are returned as-is to let
 * the memoized sections below bail out.
 */
export function computeLibraryStats(notes: NoteSummary[], prev?: LibraryStats | null): LibraryStats {
  let activeCount = 0;
  let favoriteCount = 0;
  const counts = new Map<string, number>();
  const tagSet = new Set<string>();
  for (const n of notes) {
    if (n.deletedAt) continue;
    activeCount++;
    if (n.isFavorite) favoriteCount++;
    if (n.folderId !== null) counts.set(n.folderId, (counts.get(n.folderId) ?? 0) + 1);
    for (const tag of n.tags) tagSet.add(tag);
  }

  let folderCounts: ReadonlyMap<string, number> = counts;
  if (prev && prev.folderCounts.size === counts.size) {
    let same = true;
    for (const [id, count] of counts) {
      if (prev.folderCounts.get(id) !== count) {
        same = false;
        break;
      }
    }
    if (same) folderCounts = prev.folderCounts;
  }

  const tags =
    prev && prev.tags.length === tagSet.size && prev.tags.every((t) => tagSet.has(t))
      ? prev.tags
      : Array.from(tagSet).sort();

  return {
    activeCount,
    favoriteCount,
    trashCount: notes.length - activeCount,
    folderCounts,
    tags,
  };
}

/**
 * Groups live folders by the parent they are listed under, so that each one appears exactly once.
 * Folders whose parent is missing (interrupted delete, partial restore), that form a parent cycle,
 * or that are nested deeper than 5 levels are listed at top level instead of vanishing.
 */
export function groupFoldersByParent(folders: Folder[]): ReadonlyMap<string | null, Folder[]> {
  const live = folders.filter((f) => !f.deletedAt);
  const liveIds = new Set(live.map((f) => f.id));
  const byParent = new Map<string | null, Folder[]>();
  for (const f of live) {
    const siblings = byParent.get(f.parentId);
    if (siblings) siblings.push(f);
    else byParent.set(f.parentId, [f]);
  }
  const roots: Folder[] = [];
  const tree = new Map<string | null, Folder[]>([[null, roots]]);
  const placed = new Set<string>();
  const placeAtTop = (root: Folder) => {
    if (placed.has(root.id)) return;
    placed.add(root.id);
    roots.push(root);
    let level = [root];
    for (let depth = 1; depth < 5 && level.length > 0; depth++) {
      const next: Folder[] = [];
      for (const parent of level) {
        const children = (byParent.get(parent.id) ?? []).filter((f) => !placed.has(f.id));
        children.forEach((c) => placed.add(c.id));
        tree.set(parent.id, children);
        next.push(...children);
      }
      level = next;
    }
  };
  live.filter((f) => !f.parentId || !liveIds.has(f.parentId)).forEach(placeAtTop);
  live.forEach(placeAtTop);
  return tree;
}

interface FolderRowProps {
  folder: Folder;
  depth: number;
  count: number;
  isActive: boolean;
  isRenaming: boolean;
  onRenamingChange: (folderId: string | null) => void;
  onSelectFilter: LibrarySidebarProps['onSelectFilter'];
  onRenameFolder: LibrarySidebarProps['onRenameFolder'];
  onDeleteFolder: LibrarySidebarProps['onDeleteFolder'];
  onMoveNoteToFolder: LibrarySidebarProps['onMoveNoteToFolder'];
}

const FolderRow = memo(function FolderRow({
  folder,
  depth,
  count,
  isActive,
  isRenaming,
  onRenamingChange,
  onSelectFilter,
  onRenameFolder,
  onDeleteFolder,
  onMoveNoteToFolder,
}: FolderRowProps) {
  const [renameDraft, setRenameDraft] = useState('');

  return (
    <div
      class={`nav-item ${isActive ? 'active' : ''}`}
      style={{ paddingLeft: `${10 + depth * 14}px` }}
      onClick={() => {
        if (!isRenaming) onSelectFilter({ kind: 'folder', folderId: folder.id });
      }}
      onKeyDown={(e) => {
        if ((e.key === 'Enter' || e.key === ' ') && !isRenaming) {
          e.preventDefault();
          onSelectFilter({ kind: 'folder', folderId: folder.id });
        }
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const noteId = e.dataTransfer?.getData('text/quire-note-id');
        if (noteId) onMoveNoteToFolder(noteId, folder.id);
      }}
      role="button"
      tabIndex={0}
    >
      <span class="folder-dot" style={{ background: folder.color }} />
      <FolderIcon size={15} />
      {isRenaming ? (
        <form
          style={{ flex: 1, minWidth: 0 }}
          onClick={(e) => e.stopPropagation()}
          onSubmit={(e) => {
            e.preventDefault();
            const clean = renameDraft.trim();
            if (clean) onRenameFolder(folder.id, clean);
            onRenamingChange(null);
          }}
        >
          <input
            type="text"
            autoFocus
            value={renameDraft}
            onInput={(e) => setRenameDraft((e.target as HTMLInputElement).value)}
            onBlur={() => {
              const clean = renameDraft.trim();
              if (clean) onRenameFolder(folder.id, clean);
              onRenamingChange(null);
            }}
            style={{
              width: '100%',
              padding: '2px 5px',
              borderRadius: '4px',
              border: '1px solid var(--border-strong)',
              background: 'var(--surface-1)',
              fontSize: '12.5px',
            }}
          />
        </form>
      ) : (
        <span
          style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          onDblClick={(e) => {
            e.stopPropagation();
            onRenamingChange(folder.id);
            setRenameDraft(folder.name);
          }}
        >
          {folder.name}
        </span>
      )}
      <span class="nav-count">{count}</span>
      <button
        type="button"
        class="btn-icon"
        style={{ width: '20px', height: '20px', fontSize: '11px' }}
        title="Rename folder"
        aria-label={`Rename folder ${folder.name}`}
        onClick={(e) => {
          e.stopPropagation();
          onRenamingChange(folder.id);
          setRenameDraft(folder.name);
        }}
      >
        ✎
      </button>
      <button
        type="button"
        class="btn-icon"
        style={{ width: '20px', height: '20px' }}
        title="Delete folder"
        aria-label={`Delete folder ${folder.name}`}
        onClick={(e) => {
          e.stopPropagation();
          onDeleteFolder(folder.id);
        }}
      >
        ×
      </button>
    </div>
  );
});

interface FolderTreeProps {
  folders: Folder[];
  folderCounts: ReadonlyMap<string, number>;
  activeFolderId: string | null;
  onSelectFilter: LibrarySidebarProps['onSelectFilter'];
  onRenameFolder: LibrarySidebarProps['onRenameFolder'];
  onDeleteFolder: LibrarySidebarProps['onDeleteFolder'];
  onMoveNoteToFolder: LibrarySidebarProps['onMoveNoteToFolder'];
}

const FolderTree = memo(function FolderTree({
  folders,
  folderCounts,
  activeFolderId,
  onSelectFilter,
  onRenameFolder,
  onDeleteFolder,
  onMoveNoteToFolder,
}: FolderTreeProps) {
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const byParent = useMemo(() => groupFoldersByParent(folders), [folders]);

  const renderLevel = (parentId: string | null, depth: number): ComponentChildren =>
    byParent.get(parentId)?.map((folder) => (
      <div key={folder.id}>
        <FolderRow
          folder={folder}
          depth={depth}
          count={folderCounts.get(folder.id) ?? 0}
          isActive={activeFolderId === folder.id}
          isRenaming={renamingFolderId === folder.id}
          onRenamingChange={setRenamingFolderId}
          onSelectFilter={onSelectFilter}
          onRenameFolder={onRenameFolder}
          onDeleteFolder={onDeleteFolder}
          onMoveNoteToFolder={onMoveNoteToFolder}
        />
        {depth < 4 && renderLevel(folder.id, depth + 1)}
      </div>
    ));

  return <>{renderLevel(null, 0)}</>;
});

/** Owns the "new folder" draft so typing a name re-renders this form, not the whole sidebar. */
const NewFolderSection = memo(function NewFolderSection({
  folders,
  onCreateFolder,
}: Pick<LibrarySidebarProps, 'folders' | 'onCreateFolder'>) {
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [folderName, setFolderName] = useState('');
  const [folderParentId, setFolderParentId] = useState<string | null>(null);
  const [folderColor, setFolderColor] = useState(FOLDER_COLORS[0]);

  const parentOptions = useMemo(
    () =>
      creatingFolder
        ? folders.filter((f) => !f.deletedAt && getFolderDepth(f.id, folders) < 5)
        : [],
    [creatingFolder, folders]
  );

  const submitFolder = (e: Event) => {
    e.preventDefault();
    const trimmed = folderName.trim();
    if (!trimmed) return;
    // The remembered parent may have been deleted since it was picked
    const parentId = folders.some((f) => f.id === folderParentId && !f.deletedAt)
      ? folderParentId
      : null;
    if (getFolderDepth(parentId, folders) >= 5) return;
    onCreateFolder(trimmed, parentId, folderColor);
    setFolderName('');
    setCreatingFolder(false);
  };

  return (
    <>
      <div class="nav-section-label">
        <span>Folders (up to 5 levels)</span>
        <button
          id="btn-add-folder"
          type="button"
          class="btn-icon"
          style={{ width: '24px', height: '24px' }}
          title="New Folder"
          aria-label="Create Folder"
          onClick={() => setCreatingFolder((v) => !v)}
        >
          <FolderPlus size={14} />
        </button>
      </div>

      {creatingFolder && (
        <form
          onSubmit={submitFolder}
          style={{
            padding: '8px',
            margin: '0 4px 8px',
            borderRadius: '10px',
            background: 'var(--surface-2)',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
          }}
        >
          <input
            id="input-new-folder-name"
            type="text"
            placeholder="Folder name (e.g. Fall 2026)"
            value={folderName}
            onInput={(e) => setFolderName((e.target as HTMLInputElement).value)}
            style={{
              padding: '6px 8px',
              borderRadius: '6px',
              border: '1px solid var(--border-strong)',
              background: 'var(--surface-1)',
              fontSize: '12.5px',
            }}
          />
          <select
            aria-label="Parent folder"
            value={folderParentId ?? ''}
            onChange={(e) =>
              setFolderParentId((e.target as HTMLSelectElement).value || null)
            }
            style={{
              padding: '5px 8px',
              borderRadius: '6px',
              border: '1px solid var(--border-subtle)',
              background: 'var(--surface-1)',
              fontSize: '12px',
            }}
          >
            <option value="">Top-level folder</option>
            {parentOptions.map((f) => (
              <option key={f.id} value={f.id}>
                Inside: {f.name}
              </option>
            ))}
          </select>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', gap: '5px' }}>
              {FOLDER_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  class={`color-swatch ${folderColor === c ? 'active' : ''}`}
                  style={{ background: c, width: '16px', height: '16px' }}
                  onClick={() => setFolderColor(c)}
                  aria-label={`Color ${c}`}
                />
              ))}
            </div>
            <button
              id="btn-confirm-folder"
              type="submit"
              class="btn-primary"
              style={{ padding: '4px 10px', fontSize: '12px' }}
            >
              Add
            </button>
          </div>
        </form>
      )}
    </>
  );
});

const TagChip = memo(function TagChip({
  tag,
  isActive,
  onSelectFilter,
}: {
  tag: string;
  isActive: boolean;
  onSelectFilter: LibrarySidebarProps['onSelectFilter'];
}) {
  return (
    <button
      type="button"
      class={`tag-chip ${isActive ? 'active' : ''}`}
      onClick={() => onSelectFilter(isActive ? { kind: 'all' } : { kind: 'tag', tag })}
    >
      <Hash size={11} />
      {tag}
    </button>
  );
});

const TagSection = memo(function TagSection({
  tags,
  activeTag,
  onSelectFilter,
}: {
  tags: readonly string[];
  activeTag: string | null;
  onSelectFilter: LibrarySidebarProps['onSelectFilter'];
}) {
  if (tags.length === 0) return null;
  return (
    <>
      <div class="nav-section-label">
        <span>Tags</span>
      </div>
      <div class="tag-cloud">
        {tags.map((tag) => (
          <TagChip
            key={tag}
            tag={tag}
            isActive={activeTag === tag}
            onSelectFilter={onSelectFilter}
          />
        ))}
      </div>
    </>
  );
});

type SidebarBodyProps = Omit<LibrarySidebarProps, 'notes'> & LibraryStats;

const SidebarBody = memo(function SidebarBody({
  collapsed,
  activeCount,
  favoriteCount,
  trashCount,
  folderCounts,
  tags,
  folders,
  filter,
  searchQuery,
  themeMode,
  onCycleTheme,
  onSearchChange,
  onSelectFilter,
  onNewNote,
  onTriggerPdfImport,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onMoveNoteToFolder,
  onOpenSettings,
}: SidebarBodyProps) {
  return (
    <aside class={`sidebar ${collapsed ? 'collapsed' : ''}`} aria-label="Library Navigation">
      <div class="sidebar-header">
        <div class="brand-mark">
          <img src="./icon.svg" alt="" />
          <span>Quire</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
          <button
            id="btn-quick-theme"
            type="button"
            class="btn-icon"
            title={`Theme: ${themeMode.charAt(0).toUpperCase() + themeMode.slice(1)} (click to cycle)`}
            aria-label={`Theme mode: ${themeMode}`}
            onClick={onCycleTheme}
          >
            {themeMode === 'dark' ? (
              <Moon size={16} />
            ) : themeMode === 'light' ? (
              <Sun size={16} />
            ) : (
              <Monitor size={16} />
            )}
          </button>
          <button
            id="btn-open-settings"
            type="button"
            class="btn-icon"
            title="Settings, Local Storage & Backup"
            aria-label="Open Settings"
            onClick={onOpenSettings}
          >
            <Settings size={17} />
          </button>
        </div>
      </div>

      <div class="sidebar-actions">
        <button
          id="btn-new-note"
          type="button"
          class="btn-primary"
          style={{ flex: 1 }}
          onClick={onNewNote}
        >
          <FilePlus2 size={16} />
          New Note
        </button>
        <button
          id="btn-import-pdf"
          type="button"
          class="btn-secondary"
          title="Import PDF or .quire bundle"
          aria-label="Import PDF"
          onClick={onTriggerPdfImport}
        >
          <FileUp size={16} />
          Import
        </button>
      </div>

      <div class="sidebar-search">
        <Search size={14} class="search-icon" />
        <input
          id="input-library-search"
          type="search"
          placeholder="Search titles, folders, tags, text..."
          aria-label="Search notes"
          value={searchQuery}
          onInput={(e) => onSearchChange((e.target as HTMLInputElement).value)}
        />
      </div>

      <div class="sidebar-scroll">
        <button
          type="button"
          class={`nav-item ${filter.kind === 'all' ? 'active' : ''}`}
          onClick={() => onSelectFilter({ kind: 'all' })}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            const noteId = e.dataTransfer?.getData('text/quire-note-id');
            if (noteId) onMoveNoteToFolder(noteId, null);
          }}
        >
          <Inbox size={16} />
          <span>All Notes</span>
          <span class="nav-count">{activeCount}</span>
        </button>
        <button
          type="button"
          class={`nav-item ${filter.kind === 'recents' ? 'active' : ''}`}
          onClick={() => onSelectFilter({ kind: 'recents' })}
        >
          <Clock size={16} />
          <span>Recents</span>
          <span class="nav-count">{Math.min(12, activeCount)}</span>
        </button>
        <button
          type="button"
          class={`nav-item ${filter.kind === 'favorites' ? 'active' : ''}`}
          onClick={() => onSelectFilter({ kind: 'favorites' })}
        >
          <Star size={16} />
          <span>Favorites</span>
          <span class="nav-count">{favoriteCount}</span>
        </button>
        <button
          id="btn-filter-trash"
          type="button"
          class={`nav-item ${filter.kind === 'trash' ? 'active' : ''}`}
          onClick={() => onSelectFilter({ kind: 'trash' })}
        >
          <Trash2 size={16} />
          <span>Recently Deleted</span>
          <span class="nav-count">{trashCount}</span>
        </button>

        <NewFolderSection folders={folders} onCreateFolder={onCreateFolder} />

        <FolderTree
          folders={folders}
          folderCounts={folderCounts}
          activeFolderId={filter.kind === 'folder' ? filter.folderId : null}
          onSelectFilter={onSelectFilter}
          onRenameFolder={onRenameFolder}
          onDeleteFolder={onDeleteFolder}
          onMoveNoteToFolder={onMoveNoteToFolder}
        />

        <TagSection
          tags={tags}
          activeTag={filter.kind === 'tag' ? filter.tag : null}
          onSelectFilter={onSelectFilter}
        />
      </div>

      <div class="sidebar-footer">
        <span>
          {activeCount} {activeCount === 1 ? 'Note' : 'Notes'} · Local-First
        </span>
      </div>
    </aside>
  );
});

export const LibrarySidebar = memo(function LibrarySidebar({ notes, ...rest }: LibrarySidebarProps) {
  const statsRef = useRef<LibraryStats | null>(null);
  const stats = useMemo(
    () => (statsRef.current = computeLibraryStats(notes, statsRef.current)),
    [notes]
  );
  return <SidebarBody {...rest} {...stats} />;
});
