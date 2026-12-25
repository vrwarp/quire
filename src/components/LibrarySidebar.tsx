import { useState } from 'preact/hooks';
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

/**
 * Groups live folders by the parent they are listed under, so that each one appears exactly once.
 * Folders whose parent is missing (interrupted delete, partial restore), that form a parent cycle,
 * or that are nested deeper than 5 levels are listed at top level instead of vanishing.
 */
function buildFolderTree(folders: Folder[]): Map<string | null, Folder[]> {
  const live = folders.filter((f) => !f.deletedAt);
  const liveIds = new Set(live.map((f) => f.id));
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
        const children = live.filter((f) => f.parentId === parent.id && !placed.has(f.id));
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

export function LibrarySidebar({
  collapsed,
  notes,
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
}: LibrarySidebarProps) {
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [folderName, setFolderName] = useState('');
  const [folderParentId, setFolderParentId] = useState<string | null>(null);
  const [folderColor, setFolderColor] = useState(FOLDER_COLORS[0]);
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const activeNotes = notes.filter((n) => !n.deletedAt);
  const trashNotes = notes.filter((n) => !!n.deletedAt);
  const favoriteNotes = activeNotes.filter((n) => n.isFavorite);

  const allTags = Array.from(new Set(activeNotes.flatMap((n) => n.tags))).sort();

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

  const folderTree = buildFolderTree(folders);

  const renderFolderTree = (parentId: string | null, depth: number) => {
    const children = folderTree.get(parentId) ?? [];
    return children.map((folder) => {
      const count = activeNotes.filter((n) => n.folderId === folder.id).length;
      const isActive = filter.kind === 'folder' && filter.folderId === folder.id;
      const isRenaming = renamingFolderId === folder.id;
      return (
        <div key={folder.id}>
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
                  setRenamingFolderId(null);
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
                    setRenamingFolderId(null);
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
                  setRenamingFolderId(folder.id);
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
                setRenamingFolderId(folder.id);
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
          {depth < 4 && renderFolderTree(folder.id, depth + 1)}
        </div>
      );
    });
  };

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
          <span class="nav-count">{activeNotes.length}</span>
        </button>
        <button
          type="button"
          class={`nav-item ${filter.kind === 'recents' ? 'active' : ''}`}
          onClick={() => onSelectFilter({ kind: 'recents' })}
        >
          <Clock size={16} />
          <span>Recents</span>
          <span class="nav-count">{Math.min(12, activeNotes.length)}</span>
        </button>
        <button
          type="button"
          class={`nav-item ${filter.kind === 'favorites' ? 'active' : ''}`}
          onClick={() => onSelectFilter({ kind: 'favorites' })}
        >
          <Star size={16} />
          <span>Favorites</span>
          <span class="nav-count">{favoriteNotes.length}</span>
        </button>
        <button
          id="btn-filter-trash"
          type="button"
          class={`nav-item ${filter.kind === 'trash' ? 'active' : ''}`}
          onClick={() => onSelectFilter({ kind: 'trash' })}
        >
          <Trash2 size={16} />
          <span>Recently Deleted</span>
          <span class="nav-count">{trashNotes.length}</span>
        </button>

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
              {folders
                .filter((f) => !f.deletedAt && getFolderDepth(f.id, folders) < 5)
                .map((f) => (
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

        {renderFolderTree(null, 0)}

        {allTags.length > 0 && (
          <>
            <div class="nav-section-label">
              <span>Tags</span>
            </div>
            <div class="tag-cloud">
              {allTags.map((tag) => {
                const isActive = filter.kind === 'tag' && filter.tag === tag;
                return (
                  <button
                    key={tag}
                    type="button"
                    class={`tag-chip ${isActive ? 'active' : ''}`}
                    onClick={() =>
                      onSelectFilter(isActive ? { kind: 'all' } : { kind: 'tag', tag })
                    }
                  >
                    <Hash size={11} />
                    {tag}
                  </button>
                );
              })}
            </div>
          </>
        )}
      </div>

      <div class="sidebar-footer">
        <span>
          {activeNotes.length} {activeNotes.length === 1 ? 'Note' : 'Notes'} · Local-First
        </span>
      </div>
    </aside>
  );
}
