import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import type { NoteDocument } from '../src/types';

const { storage, pdf, archive, pwa, editor } = vi.hoisted(() => ({
  storage: {} as Record<string, ReturnType<typeof vi.fn>>,
  pdf: { importPdfBytes: vi.fn() },
  archive: {
    importQuireArchive: vi.fn(),
    exportFullLibraryBackup: vi.fn(),
    shareOrDownloadFile: vi.fn(),
    writeBytesToDirectoryHandle: vi.fn(),
    describeArchiveOmissions: () => null,
  },
  pwa: { apply: vi.fn(), notify: null as null | ((c: { applyUpdate: () => void }) => void) },
  editor: { props: null as null | Record<string, any> },
}));

vi.mock('../src/engine/storage', async (orig) => ({
  ...(await orig<typeof import('../src/engine/storage')>()),
  quireStorage: storage,
}));
vi.mock('../src/engine/pdfEngine', () => ({ pdfEngine: pdf }));
vi.mock('../src/engine/exportEngine', () => archive);
vi.mock('../src/engine/pwa', () => ({
  attachOsFileHandlers: vi.fn(),
  checkForPwaUpdate: vi.fn(),
  registerQuireServiceWorker: (cb: (c: { applyUpdate: () => void }) => void) => {
    pwa.notify = cb;
    return () => {};
  },
}));
vi.mock('../src/components/NoteEditor', () => ({
  NoteEditor: (props: Record<string, unknown>) => {
    editor.props = props;
    return h('div', { id: 'editor-stub' });
  },
}));

import { App } from '../src/app';
import { AudioSyncRecorder } from '../src/engine/audio';
import { DEFAULT_SETTINGS, createBlankPage, createNewNote, noteToSummary } from '../src/engine/storage';

let root: HTMLElement;
let db: Map<string, NoteDocument>;
const folder = { id: 'fld_1', name: 'Work', parentId: null, color: '#000', createdAt: 1, deletedAt: null };

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
}
const settle = async (ms = 20) => {
  await new Promise((r) => setTimeout(r, ms));
};
const button = (text: string) =>
  [...root.querySelectorAll('button')].find(
    (b) => b.textContent?.includes(text) || b.getAttribute('aria-label')?.includes(text)
  ) as HTMLButtonElement;
const pick = (file: File) => {
  const input = root.querySelector('#input-import-pdf') as HTMLInputElement;
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
};
const fileOf = (name: string) =>
  Object.assign(new File(['x'], name), { arrayBuffer: async () => new ArrayBuffer(1) }) as File;
const makeNote = (title: string, pages = 1) => {
  const n = createNewNote(DEFAULT_SETTINGS, null, title);
  while (n.pages.length < pages) n.pages.push(createBlankPage('lined', 'cream'));
  db.set(n.id, n);
  return n;
};
async function mount() {
  root = document.createElement('div');
  document.body.appendChild(root);
  render(h(App, null), root);
  await vi.waitFor(() => expect(root.querySelector('main')).toBeTruthy(), { timeout: 2000 });
  await settle();
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  db = new Map();
  editor.props = null;
  vi.clearAllMocks();
  Object.assign(storage, {
    init: vi.fn(async () => {}),
    pauseForLockHandoff: vi.fn(async () => {}),
    resumeAfterLockHandoff: vi.fn(async () => {}),
    loadSettings: vi.fn(async () => ({ ...DEFAULT_SETTINGS, hasCompletedOnboarding: true })),
    saveSettings: vi.fn(async () => {}),
    loadNoteSummaries: vi.fn(async () => [...db.values()].map(noteToSummary)),
    loadAllFolders: vi.fn(async () => [folder]),
    getStorageHealth: vi.fn(async () => null),
    loadNote: vi.fn(async (id: string) => db.get(id) ?? null),
    saveNote: vi.fn(async (n: NoteDocument) => void db.set(n.id, n)),
    saveNoteMetadata: vi.fn(async (n: NoteDocument) => void db.set(n.id, { ...db.get(n.id)!, ...n })),
    hardDeleteNote: vi.fn(async (id: string) => void db.delete(id)),
    saveFolder: vi.fn(async () => {}),
    deleteFolder: vi.fn(async () => {}),
    deleteBlob: vi.fn(async () => {}),
    loadThumbnail: vi.fn(async () => null),
    searchNoteIds: vi.fn(async () => null),
  });
});

afterEach(async () => {
  render(null, root);
  root.remove();
  await settle(60); // let Preact run effect cleanups before jsdom goes away
});

describe('App library stability', () => {
  it('waits for queued saves to reach disk before applying a PWA update', async () => {
    await mount();
    pwa.notify!({ applyUpdate: pwa.apply });
    await settle();
    const barrier = deferred<typeof DEFAULT_SETTINGS>();
    storage.loadSettings.mockReturnValueOnce(barrier.promise);
    button('Update Now').click();
    await settle();
    expect(pwa.apply).not.toHaveBeenCalled();
    barrier.resolve(DEFAULT_SETTINGS);
    await settle();
    expect(pwa.apply).toHaveBeenCalledTimes(1);
  });

  it('shows the restored version of the open note after a .quire import', async () => {
    const note = makeNote('Before');
    await mount();
    (root.querySelector('.note-card') as HTMLElement).click();
    await settle();
    editor.props!.onUpdateNote({ ...editor.props!.note, title: 'Edited' }, [note.pages[0].pageId]);
    archive.importQuireArchive.mockImplementationOnce(async () => {
      expect(db.get(note.id)!.title).toBe('Edited'); // the merge must see the latest edits
      const merged = { ...db.get(note.id)!, title: 'Restored' };
      db.set(note.id, merged);
      return { kind: 'full-library', importedNotes: [merged], conflictCopies: [], importedFolders: [] };
    });
    pick(fileOf('backup.quire'));
    await settle(60);
    expect(editor.props!.note.title).toBe('Restored');
  });

  it('brings a trashed note back when its .quire copy is restored', async () => {
    const note = makeNote('Gone');
    db.set(note.id, { ...note, deletedAt: Date.now() });
    await mount();
    archive.importQuireArchive.mockImplementationOnce(async () => ({
      kind: 'single-note',
      importedNotes: [db.get(note.id)!],
      conflictCopies: [],
      importedFolders: [],
    }));
    pick(fileOf('note.quire'));
    await settle(60);
    expect(db.get(note.id)!.deletedAt).toBeNull();
    expect(editor.props?.note.id).toBe(note.id);
  });

  it('runs a permanent delete (and its blob GC) only after imports in progress', async () => {
    const note = makeNote('Trash me');
    db.set(note.id, { ...note, deletedAt: Date.now() });
    await mount();
    const running = deferred<unknown>();
    archive.importQuireArchive.mockReturnValueOnce(running.promise);
    pick(fileOf('backup.quire'));
    await settle();
    button('Recently Deleted').click();
    await settle();
    button('Permanently delete').click();
    await settle();
    button('Delete Forever').click();
    await settle();
    expect(storage.hardDeleteNote).not.toHaveBeenCalled();
    running.resolve({ kind: 'full-library', importedNotes: [], conflictCopies: [], importedFolders: [] });
    await settle(60);
    expect(storage.hardDeleteNote).toHaveBeenCalledTimes(1);
  });

  it('also waits for an import that started while a permanent delete was waiting', async () => {
    const note = makeNote('Trash me');
    db.set(note.id, { ...note, deletedAt: Date.now() });
    await mount();
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    const done = { kind: 'full-library', importedNotes: [], conflictCopies: [], importedFolders: [] };
    archive.importQuireArchive.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    pick(fileOf('one.quire'));
    await settle();
    button('Recently Deleted').click();
    await settle();
    button('Permanently delete').click();
    await settle();
    button('Delete Forever').click();
    pick(fileOf('two.quire'));
    await settle();
    first.resolve(done);
    await settle(40);
    expect(storage.hardDeleteNote).not.toHaveBeenCalled();
    second.resolve(done);
    await settle(60);
    expect(storage.hardDeleteNote).toHaveBeenCalledTimes(1);
  });

  it('keeps the PDF bytes when the save failed after the note was already written', async () => {
    await mount();
    pdf.importPdfBytes.mockImplementation(async () => importedPdf('b5'));
    storage.saveNote.mockImplementationOnce(async (n: NoteDocument) => {
      db.set(n.id, n);
      throw new Error('disk full');
    });
    pick(fileOf('deck.pdf'));
    await settle(40);
    expect(storage.deleteBlob).not.toHaveBeenCalled();
  });

  it('keeps a note listed when its permanent delete fails', async () => {
    const note = makeNote('Stubborn');
    db.set(note.id, { ...note, deletedAt: Date.now() });
    await mount();
    storage.hardDeleteNote.mockRejectedValueOnce(new Error('disk'));
    button('Recently Deleted').click();
    await settle();
    button('Permanently delete').click();
    await settle();
    button('Delete Forever').click();
    await settle(60);
    expect(root.querySelector('.toast-banner')!.textContent).toContain('Could not delete');
    expect(root.querySelector('.note-card')).toBeTruthy();
  });

  it('closes the open note when its folder is deleted, without a pending save undoing it', async () => {
    const note = makeNote('In folder');
    db.set(note.id, { ...note, folderId: folder.id });
    await mount();
    (root.querySelector('.note-card') as HTMLElement).click();
    await settle();
    button('Delete folder').click();
    await settle();
    editor.props!.onUpdateNote({ ...editor.props!.note, title: 'Late edit' }, [note.pages[0].pageId]);
    await settle();
    (root.querySelector('#btn-confirm-action') as HTMLButtonElement).click();
    await settle(260);
    expect(db.get(note.id)!.title).toBe('Late edit');
    expect(db.get(note.id)!.deletedAt).toBeTruthy();
    expect(root.querySelector('#editor-stub')).toBeNull();
  });

  it('never carries page dialogs or a pending page delete over to another note', async () => {
    const a = makeNote('A', 3);
    const b = makeNote('B', 3);
    window.history.replaceState(null, '', `#/note/${a.id}`);
    await mount();
    editor.props!.onOpenPageManager(2);
    await settle();
    button('Delete page 2').click();
    await settle();
    expect(root.querySelector('#btn-confirm-action')).toBeTruthy();
    window.history.replaceState(null, '', `#/note/${b.id}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
    await settle(60);
    expect(editor.props!.note.id).toBe(b.id);
    expect(root.querySelector('#btn-confirm-action')).toBeNull();
    expect(root.querySelector('[aria-label="Page Manager"]')).toBeNull();
  });

  it('deletes the page that was confirmed, even if the page order changed meanwhile', async () => {
    const note = makeNote('A', 3);
    window.history.replaceState(null, '', `#/note/${note.id}`);
    await mount();
    const [p1, p2, p3] = note.pages;
    editor.props!.onOpenPageManager(0);
    await settle();
    button('Delete page 2').click();
    await settle();
    editor.props!.onUpdateNote({ ...note, pages: [p2, p1, p3] });
    await settle();
    (root.querySelector('#btn-confirm-action') as HTMLButtonElement).click();
    await settle();
    expect(db.get(note.id)!.pages.map((p) => p.pageId)).toEqual([p1.pageId, p3.pageId]);
  });

  const submitPassword = () =>
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  const needsPassword = () => Promise.reject(new Error('PDF is password-protected'));
  const importedPdf = (blobKey: string) => ({
    blobKey,
    pages: [createBlankPage('blank', 'light')],
    pageCount: 1,
    wasEncryptedUnlocked: true,
  });

  it('asks for the password of every protected PDF that was opened together', async () => {
    await mount();
    pdf.importPdfBytes.mockImplementation(needsPassword);
    pick(fileOf('one.pdf'));
    pick(fileOf('two.pdf'));
    await settle(40);
    expect(root.querySelector('strong')!.textContent).toBe('one.pdf');
    button('Cancel').click();
    await settle();
    expect(root.querySelector('strong')!.textContent).toBe('two.pdf');
    button('Cancel').click();
    await settle();
    expect(root.querySelector('#input-pdf-password')).toBeNull();
  });

  it('imports an unlocked PDF once and does not blame the password for other failures', async () => {
    await mount();
    pdf.importPdfBytes.mockImplementation(needsPassword);
    pick(fileOf('one.pdf'));
    await settle(40);
    pdf.importPdfBytes.mockClear();
    pdf.importPdfBytes.mockImplementation(async () => {
      await settle(10);
      return importedPdf('b1');
    });
    submitPassword();
    submitPassword();
    await settle(60);
    expect(db.size).toBe(1);

    pdf.importPdfBytes.mockImplementation(needsPassword);
    void editor.props!.onBackToLibrary();
    pick(fileOf('two.pdf'));
    await settle(40);
    pdf.importPdfBytes.mockImplementation(() => Promise.reject(new Error('QuotaExceededError')));
    submitPassword();
    await settle(40);
    expect(root.querySelector('#input-pdf-password')).toBeNull();
    expect(root.querySelector('.toast-banner')!.textContent).toContain('QuotaExceededError');
  });

  it('reports a PDF whose note cannot be saved and frees its stored bytes', async () => {
    await mount();
    pdf.importPdfBytes.mockImplementation(async () => importedPdf('b2'));
    storage.saveNote.mockRejectedValueOnce(new Error('disk full'));
    pick(fileOf('deck.pdf'));
    await settle(40);
    expect(root.querySelector('.toast-banner')!.textContent).toContain('disk full');
    expect(storage.deleteBlob).toHaveBeenCalledWith('b2');
    expect(root.querySelector('#editor-stub')).toBeNull();
  });

  it('refuses a PDF without pages instead of creating an unusable note', async () => {
    await mount();
    pdf.importPdfBytes.mockImplementation(async () => ({ ...importedPdf('b3'), pages: [], pageCount: 0 }));
    pick(fileOf('empty.pdf'));
    await settle(40);
    expect(db.size).toBe(0);
    expect(storage.deleteBlob).toHaveBeenCalledWith('b3');
  });

  it('tells the user when a picked file cannot be read, and never buffers an oversized PDF', async () => {
    await mount();
    const read = vi.fn(async () => {
      throw new Error('NotReadableError');
    });
    pick(Object.assign(new File(['x'], 'icloud.pdf'), { arrayBuffer: read }) as File);
    await settle(40);
    expect(root.querySelector('.toast-banner')!.textContent).toContain('NotReadableError');
    read.mockClear();
    const huge = Object.assign(new File(['x'], 'huge.pdf'), { arrayBuffer: read }) as File;
    Object.defineProperty(huge, 'size', { value: 900 * 1024 * 1024 });
    pick(huge);
    await settle(40);
    expect(read).not.toHaveBeenCalled();
    expect(root.querySelector('.toast-banner')!.textContent).toContain('200 MB');
  });

  it('never builds two full-library backups at the same time', async () => {
    makeNote('A');
    makeNote('B');
    makeNote('C');
    await mount();
    const zip = deferred<Uint8Array>();
    archive.exportFullLibraryBackup.mockReturnValue(zip.promise);
    button('Backup Recommended').click();
    button('Backup Recommended').click();
    await settle(40);
    expect(archive.exportFullLibraryBackup).toHaveBeenCalledTimes(1);
    zip.resolve(new Uint8Array(1));
    await settle(40);
    expect(archive.shareOrDownloadFile).toHaveBeenCalledTimes(1);
  });

  it('restores the real folder list when a folder delete fails', async () => {
    await mount();
    storage.deleteFolder.mockRejectedValueOnce(new Error('paused'));
    button('Delete folder').click();
    await settle();
    (root.querySelector('#btn-confirm-action') as HTMLButtonElement).click();
    await settle(60);
    expect(root.querySelector('.toast-banner')!.textContent).toContain('Could not save folder change');
    expect(button('Delete folder')).toBeTruthy();
  });

  it('does not replace a note the user opened while a PDF was still importing', async () => {
    const note = makeNote('Writing here');
    await mount();
    const running = deferred<unknown>();
    pdf.importPdfBytes.mockImplementation(() => running.promise);
    pick(fileOf('slow.pdf'));
    await settle();
    (root.querySelector('.note-card') as HTMLElement).click();
    await settle();
    running.resolve(importedPdf('b4'));
    await settle(60);
    expect(editor.props!.note.id).toBe(note.id);
    expect([...db.values()].some((n) => n.title === 'slow')).toBe(true);
  });

  it('keeps the Page Manager target page in range after pages are deleted', async () => {
    const note = makeNote('A', 3);
    window.history.replaceState(null, '', `#/note/${note.id}`);
    await mount();
    editor.props!.onOpenPageManager(2);
    await settle();
    for (const label of ['Delete page 3', 'Delete page 2']) {
      button(label).click();
      await settle();
      (root.querySelector('#btn-confirm-action') as HTMLButtonElement).click();
      await settle();
    }
    expect(root.querySelector('#btn-pm-insert-page')!.textContent).toContain('Insert After Page 1');
    (root.querySelector('#btn-pm-apply-current') as HTMLButtonElement).click();
    await settle();
    expect(db.get(note.id)!.pages[0].source).toMatchObject({ template: 'lined', theme: 'cream' });
  });

  it('puts a shared picture into a new note, in proportion and inside the page', async () => {
    storage.saveBlob = vi.fn(async () => {});
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 3000, height: 4000, close() {} })));
    await mount();
    pick(new File(['x'], 'photo.jpg', { type: 'image/jpeg' }));
    await vi.waitFor(() => expect(editor.props?.note.title).toBe('photo'));
    const saved = db.get(editor.props!.note.id)!;
    const page = saved.pages[0];
    const [img] = saved.imagesByPage[page.pageId];
    expect(storage.saveBlob).toHaveBeenCalledWith(img.blobKey, expect.any(File));
    expect(img.width / img.height).toBeCloseTo(0.75);
    expect(img.x + img.width).toBeLessThanOrEqual(page.widthPt);
    expect(img.y + img.height).toBeLessThanOrEqual(page.heightPt);
    expect(pdf.importPdfBytes).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('reports a shared picture that cannot be decoded and stores nothing', async () => {
    storage.saveBlob = vi.fn(async () => {});
    vi.stubGlobal('createImageBitmap', vi.fn(async () => Promise.reject(new Error('decode'))));
    await mount();
    pick(new File(['x'], 'photo.heic', { type: 'image/heic' }));
    await vi.waitFor(() => expect(root.textContent).toContain('format is not supported'));
    expect(storage.saveBlob).not.toHaveBeenCalled();
    expect(db.size).toBe(0);
    vi.unstubAllGlobals();
  });

  it('keeps a recording whose end could not be saved for one more Stop, then lets go', async () => {
    const n = makeNote('Lecture');
    const session = { id: 'aud_1', name: 'Recording 1', blobKey: 'b', mimeType: 'audio/webm', startedAt: 1, durationMs: 0, segments: [] };
    vi.spyOn(AudioSyncRecorder.prototype, 'start').mockResolvedValue(session as never);
    const stop = vi.spyOn(AudioSyncRecorder.prototype, 'stop').mockRejectedValue(new Error('disk full'));
    vi.spyOn(AudioSyncRecorder.prototype, 'recordingState', 'get').mockReturnValue('recording');
    window.history.replaceState(null, '', `#/note/${n.id}`);
    await mount();
    await editor.props!.onToggleRecording(n.id);
    await vi.waitFor(() => expect(editor.props!.recordingState).toBe('recording'));

    await expect(editor.props!.onStopRecording()).rejects.toThrow('disk full');
    await vi.waitFor(() => expect(editor.props!.recordingState).toBe('paused'));

    await editor.props!.onStopRecording();
    await vi.waitFor(() => expect(editor.props!.recordingState).toBe('idle'));
    expect(stop).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });
});
