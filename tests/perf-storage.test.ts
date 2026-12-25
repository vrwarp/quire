import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoteDocument, VectorStroke } from '../src/types';

type Rpc = { id: number; method: string; params?: Record<string, unknown> };

/** Stand-in for StorageSyncWorker: records RPCs and answers them (in order) unless held. */
class FakeWorker {
  static calls: Rpc[] = [];
  static held: Array<() => void> = [];
  static hold = false;
  static respond: (rpc: Rpc) => unknown = () => null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: unknown = null;
  postMessage(rpc: Rpc, transfer: Transferable[] = []) {
    const received = structuredClone(rpc, { transfer });
    FakeWorker.calls.push(received);
    const reply = () => {
      let data: unknown;
      try {
        data = { id: rpc.id, ok: true, result: FakeWorker.respond(received) };
      } catch (err) {
        data = { id: rpc.id, ok: false, error: String(err) };
      }
      this.onmessage?.({ data });
    };
    if (FakeWorker.hold) FakeWorker.held.push(reply);
    else queueMicrotask(reply);
  }
  terminate() {}
}

const callsTo = (method: string) => FakeWorker.calls.filter((c) => c.method === method);

const stroke = (id: string, pageId: string): VectorStroke => ({
  id,
  pageId,
  tool: 'pen',
  color: '#18181b',
  width: 2,
  points: [{ x: 1, y: 2, pressure: 0.5, dtMs: 0, altitude: 1, azimuth: 0 }],
  bbox: { minX: 0, minY: 0, maxX: 3, maxY: 3 },
});

async function freshStorage() {
  vi.resetModules();
  return await import('../src/engine/storage');
}

async function threePageNote(mod: Awaited<ReturnType<typeof freshStorage>>): Promise<NoteDocument> {
  const base = mod.createNewNote(mod.DEFAULT_SETTINGS);
  const pages = ['a', 'b', 'c'].map((pageId) => ({ ...base.pages[0], pageId }));
  return {
    ...base,
    pages,
    strokesByPage: { a: [stroke('s1', 'a')], b: [stroke('s2', 'b')], c: [stroke('s3', 'c')] },
    textBoxesByPage: { a: [], b: [], c: [] },
    imagesByPage: { a: [], b: [], c: [] },
  };
}

describe('storage worker RPC payloads', () => {
  beforeEach(() => {
    FakeWorker.calls = [];
    FakeWorker.held = [];
    FakeWorker.hold = false;
    FakeWorker.respond = (rpc) => (rpc.method === 'getMeta' ? true : null);
    vi.stubGlobal('Worker', FakeWorker);
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { getDirectory: async () => ({}), persist: async () => true },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Object.defineProperty(navigator, 'storage', { configurable: true, value: undefined });
  });

  it('posts only the dirty pages content on an autosave, with full metadata', async () => {
    const mod = await freshStorage();
    const note = await threePageNote(mod);
    await mod.quireStorage.saveNote(note, ['b']);
    const [rpc] = callsTo('saveNote');
    const sent = rpc.params!.note as NoteDocument;
    expect(sent.strokesByPage).toEqual({ b: note.strokesByPage.b });
    expect(mod.noteToSummary(sent)).toEqual(mod.noteToSummary(note));
    expect(rpc.params!.dirtyPageIds).toEqual(['b']);
  });

  it('never posts ink with a metadata write', async () => {
    const mod = await freshStorage();
    const note = await threePageNote(mod);
    await mod.quireStorage.saveNoteMetadata(note);
    expect(callsTo('saveNoteMetadata')[0].params!.summary).toEqual(mod.noteToSummary(note));
  });
});
