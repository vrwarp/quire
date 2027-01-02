import { h, render } from 'preact';
import type { VNode } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ExportModal,
  PageManagerModal,
  PasswordModal,
  SettingsModal,
} from '../src/components/Modals';
import { DEFAULT_SETTINGS, createNewNote } from '../src/engine/storage';
import type { NoteDocument } from '../src/types';

const engine = vi.hoisted(() => ({
  exportNoteToVectorPdf: vi.fn(),
  exportPageToPng: vi.fn(),
  exportNoteToQuireBundle: vi.fn(),
  describeArchiveOmissions: vi.fn((): string | null => null),
  shareOrDownloadFile: vi.fn(),
}));
vi.mock('../src/engine/exportEngine', () => engine);

const thumbs = vi.hoisted(() => ({
  getCachedThumbUrl: vi.fn((_id: string): string | null => null),
  loadThumbUrl: vi.fn(async (_id: string): Promise<string | null> => null),
}));
vi.mock('../src/engine/thumbnails', () => thumbs);

let root: HTMLDivElement;
const noop = () => {};

function mount(vnode: VNode | null) {
  render(vnode, root);
}
async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0));
}
function byId<T extends HTMLElement>(id: string): T {
  const el = root.querySelector<T>(`#${id}`);
  if (!el) throw new Error(`#${id} not rendered`);
  return el;
}
function button(text: string): HTMLButtonElement {
  const el = [...root.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
  if (!el) throw new Error(`button "${text}" not rendered`);
  return el;
}
function makeNote(pageCount: number): NoteDocument {
  const note = createNewNote(DEFAULT_SETTINGS, null, 'Test');
  const first = note.pages[0];
  return {
    ...note,
    pages: Array.from({ length: pageCount }, (_, i) => ({ ...first, pageId: `pg_${i}` })),
  };
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  root = document.createElement('div');
  document.body.appendChild(root);
  engine.exportNoteToVectorPdf.mockReset().mockResolvedValue(new Uint8Array(8));
  engine.shareOrDownloadFile.mockReset().mockResolvedValue('downloaded');
  thumbs.getCachedThumbUrl.mockReset().mockReturnValue(null);
  thumbs.loadThumbUrl.mockReset().mockResolvedValue(null);
});
afterEach(() => {
  mount(null);
  root.remove();
  vi.restoreAllMocks();
});

describe('ExportModal', () => {
  it('clamps a hostile custom page range instead of iterating over it', async () => {
    mount(
      h(ExportModal, { note: makeNote(3), activePageIndex: 0, onClose: noop, onToast: noop })
    );
    button('Custom').click();
    await settle();
    const input = root.querySelector<HTMLInputElement>('input[type="text"]')!;
    // Pre-fix this range iterates 9e15 times and never returns.
    input.value = '9007199254740991-2';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    byId('btn-export-vector-pdf').click();
    await vi.waitFor(() => expect(engine.exportNoteToVectorPdf).toHaveBeenCalledTimes(1));
    expect(engine.exportNoteToVectorPdf.mock.calls[0][1].pageIndices).toEqual([1, 2]);
  });

  it('reads a range written with an en dash as a range, not as its first page', async () => {
    mount(
      h(ExportModal, { note: makeNote(5), activePageIndex: 0, onClose: noop, onToast: noop })
    );
    button('Custom').click();
    await settle();
    const input = root.querySelector<HTMLInputElement>('input[type="text"]')!;
    input.value = '2\u20134';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    byId('btn-export-vector-pdf').click();
    await vi.waitFor(() => expect(engine.exportNoteToVectorPdf).toHaveBeenCalledTimes(1));
    expect(engine.exportNoteToVectorPdf.mock.calls[0][1].pageIndices).toEqual([1, 2, 3]);
  });

  it('does not close a sheet opened after the one that started the export', async () => {
    const job = deferred<Uint8Array>();
    engine.exportNoteToVectorPdf.mockReturnValue(job.promise);
    const onClose = vi.fn();
    const onToast = vi.fn();
    const modal = () =>
      h(ExportModal, { note: makeNote(1), activePageIndex: 0, onClose, onToast });
    mount(modal());
    await settle();
    byId('btn-export-vector-pdf').click();
    await vi.waitFor(() => expect(engine.exportNoteToVectorPdf).toHaveBeenCalledTimes(1));
    mount(null);
    mount(modal());
    job.resolve(new Uint8Array(8));
    await settle();
    expect(onToast).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('does not report a dismissed share sheet as a finished export', async () => {
    engine.shareOrDownloadFile.mockResolvedValue('cancelled');
    const onClose = vi.fn();
    const onToast = vi.fn();
    mount(h(ExportModal, { note: makeNote(1), activePageIndex: 0, onClose, onToast }));
    byId('btn-export-vector-pdf').click();
    await vi.waitFor(() => expect(engine.shareOrDownloadFile).toHaveBeenCalledTimes(1));
    await settle();
    expect(onToast).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(byId<HTMLButtonElement>('btn-export-vector-pdf').disabled).toBe(false);
  });
});

describe('PasswordModal', () => {
  it('ignores repeat submits while an unlock is running and re-arms after it settles', async () => {
    const first = deferred<void>();
    const onSubmit = vi.fn(() => first.promise);
    mount(h(PasswordModal, { fileName: 'a.pdf', onSubmit, onCancel: noop }));
    const submit = () =>
      root
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    submit();
    await settle();
    submit();
    await settle();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(byId<HTMLButtonElement>('btn-submit-pdf-password').disabled).toBe(true);

    first.resolve();
    await settle();
    submit();
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });
});

describe('SettingsModal restore', () => {
  const settingsModal = (onImportFullBackup: (file: File) => Promise<void>) =>
    h(SettingsModal, {
      settings: DEFAULT_SETTINGS,
      storageHealth: null,
      pwaUpdateAvailable: true,
      onCheckForUpdates: async () => {},
      onApplyPwaUpdate: noop,
      onUpdateSettings: noop,
      onExportFullBackup: async () => {},
      onImportFullBackup,
      onPickLocalBackupFolder: async () => {},
      onInstallApp: () => {},
      onClose: noop,
    });
  const pick = (name = 'backup.quire') => {
    const input = byId<HTMLInputElement>('input-import-backup');
    Object.defineProperty(input, 'files', { value: [new File(['x'], name)], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };

  it('does not start a second restore when Settings is reopened mid-restore', async () => {
    const job = deferred<void>();
    const onImport = vi.fn((_file: File) => job.promise);
    mount(settingsModal(onImport));
    pick();
    await settle();
    mount(null);
    mount(settingsModal(onImport));
    await settle();

    expect(byId<HTMLInputElement>('input-import-backup').disabled).toBe(true);
    expect(byId<HTMLButtonElement>('btn-export-full-backup').disabled).toBe(true);
    // Applying an update reloads the page, which would abort the restore half way.
    expect(byId<HTMLButtonElement>('btn-settings-apply-update').disabled).toBe(true);
    pick();
    expect(onImport).toHaveBeenCalledTimes(1);

    job.resolve();
    await settle();
    expect(byId<HTMLInputElement>('input-import-backup').disabled).toBe(false);
    pick();
    expect(onImport).toHaveBeenCalledTimes(2);
    await settle();
  });

  it('re-enables a reopened sheet even if the restore settles as it opens', async () => {
    const job = deferred<void>();
    mount(settingsModal(() => job.promise));
    pick();
    await settle();
    mount(null);
    mount(settingsModal(() => job.promise));
    job.resolve();
    await new Promise((r) => setTimeout(r, 60));
    expect(byId<HTMLInputElement>('input-import-backup').disabled).toBe(false);
  });

  it('hands a backup saved as .zip to the archive importer, not the PDF importer', async () => {
    const onImport = vi.fn(async (_file: File) => {});
    mount(settingsModal(onImport));
    pick('Quire_Library_Backup.zip');
    await settle();
    pick('Quire_Library_Backup.quire');
    await settle();
    expect(onImport.mock.calls.map(([f]) => f.name)).toEqual([
      'Quire_Library_Backup.zip.quire',
      'Quire_Library_Backup.quire',
    ]);
  });

  it('reports a backup file that cannot be read and allows a retry', async () => {
    const onImport = vi
      .fn<(file: File) => Promise<void>>()
      .mockRejectedValueOnce(new Error('NotReadable'))
      .mockResolvedValue(undefined);
    mount(settingsModal(onImport));
    pick();
    await settle();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('NotReadable');
    pick();
    await settle();
    expect(onImport).toHaveBeenCalledTimes(2);
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });
});

describe('SettingsModal downloads', () => {
  it('keeps the diagnostics blob URL alive while the Safari download prompt is open', async () => {
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: () => 'blob:diag', revokeObjectURL: revoke });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(noop);
    mount(
      h(SettingsModal, {
        settings: DEFAULT_SETTINGS,
        storageHealth: null,
        pwaUpdateAvailable: false,
        onCheckForUpdates: async () => {},
        onApplyPwaUpdate: noop,
        onUpdateSettings: noop,
        onExportFullBackup: async () => {},
        onImportFullBackup: async () => {},
        onPickLocalBackupFolder: async () => {},
        onInstallApp: () => {},
        onClose: noop,
      })
    );
    vi.useFakeTimers();
    try {
      button('Export Log').click();
      vi.advanceTimersByTime(30_000);
      expect(revoke).not.toHaveBeenCalled();
      vi.advanceTimersByTime(60_000);
      expect(revoke).toHaveBeenCalledWith('blob:diag');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('PageManagerModal', () => {
  const pageManager = (over: Partial<Parameters<typeof PageManagerModal>[0]> = {}) =>
    h(PageManagerModal, {
      note: makeNote(3),
      activePageIndex: 0,
      onClose: noop,
      onJumpToPage: noop,
      onInsertPageAfter: noop,
      onDuplicatePage: noop,
      onMovePage: noop,
      onDeletePage: noop,
      onChangePageTemplate: noop,
      ...over,
    });

  it('targets an existing page after the page it was opened on is deleted', async () => {
    const onInsertPageAfter = vi.fn();
    const onChangePageTemplate = vi.fn();
    const props = { activePageIndex: 4, onInsertPageAfter, onChangePageTemplate };
    mount(pageManager({ ...props, note: makeNote(5) }));
    mount(pageManager({ ...props, note: makeNote(3) }));
    byId('btn-pm-insert-page').click();
    byId('btn-pm-apply-current').click();
    expect(onInsertPageAfter.mock.calls[0][0]).toBe(2);
    expect(onChangePageTemplate.mock.calls[0][0]).toBe(2);
  });

  it('shows live thumbnail URLs when one is regenerated during loading', async () => {
    const cache = new Map([['pg_0', 'blob:old']]);
    const slow = deferred<string | null>();
    thumbs.getCachedThumbUrl.mockImplementation((id) => cache.get(id) ?? null);
    thumbs.loadThumbUrl.mockImplementation(() => slow.promise);
    mount(pageManager({ note: makeNote(2) }));
    await vi.waitFor(() => expect(thumbs.loadThumbUrl).toHaveBeenCalledTimes(1));
    cache.set('pg_0', 'blob:new'); // generateAndCacheThumbnail revoked blob:old
    slow.resolve(null);
    await vi.waitFor(() => expect(root.querySelector('img')?.getAttribute('src')).toBe('blob:new'));

    root.querySelector('img')!.dispatchEvent(new Event('error'));
    await settle();
    expect(root.querySelector('img')).toBeNull();
  });

  it('stops reading thumbnails from storage once closed', async () => {
    const slow = deferred<string | null>();
    thumbs.loadThumbUrl.mockImplementation(() => slow.promise);
    mount(pageManager({ note: makeNote(30) }));
    await vi.waitFor(() => expect(thumbs.loadThumbUrl).toHaveBeenCalledTimes(1));
    mount(null);
    await new Promise((r) => setTimeout(r, 60)); // passive effect cleanups run after paint
    slow.resolve(null);
    await settle();
    expect(thumbs.loadThumbUrl).toHaveBeenCalledTimes(1);
  });
});
