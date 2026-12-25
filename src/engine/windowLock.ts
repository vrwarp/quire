/**
 * Single-Active-Window OPFS Lock Coordinator via BroadcastChannel.
 *
 * OPFS `FileSystemSyncAccessHandle` (used by SQLite `opfs-sahpool` VFS) takes an exclusive
 * lock per origin. When a user opens Quire in a second tab or iPadOS Split View window:
 * 1. The newly active window broadcasts `claim-lock`.
 * 2. Any previous owner immediately flushes pending saves, pauses its OPFS VFS handles,
 *    shows a calm "Paused in another tab" overlay, and replies `lock-released`.
 * 3. The claiming window acquires/unpauses its OPFS handles cleanly with zero
 *    `NoModificationAllowedError` crashes.
 *
 * Silence on the channel only proves "no other window" after the full timeout, which
 * would delay every cold launch. Each window therefore also holds a presence Web Lock;
 * see `canSkipAckWait` for when an empty presence list is trusted instead.
 */

export type WindowLockMessage =
  | { type: 'claim-lock'; tabId: string; ts: number }
  | { type: 'lock-released'; tabId: string; forTabId: string };

const ACK_TIMEOUT_MS = 350;
const PRESENCE_PREFIX = 'quire-window-presence:';
/** sessionStorage: this browser tab already hosted a Quire document (reload, PWA update). */
const TAB_SEEN_KEY = 'quire-lock-tab-seen';
/** localStorage: a full wait went unanswered, so no window predating presence locks is left. */
const PRESENCE_TRUSTED_KEY = 'quire-lock-presence-trusted';

export class WindowLockCoordinator {
  private readonly tabId: string;
  private channel: BroadcastChannel | null = null;
  private isOwner = true;
  private onYieldLock: () => Promise<void>;
  private onResumeLock: () => Promise<void>;
  private pendingAckResolve: (() => void) | null = null;
  private releasePresence: (() => void) | null = null;
  private readonly freshTab: boolean;
  private sawLegacyWindow = false;

  constructor(options: {
    onYieldLock: () => Promise<void>;
    onResumeLock: () => Promise<void>;
  }) {
    this.tabId =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `tab_${Math.random().toString(36).slice(2, 10)}`;
    this.onYieldLock = options.onYieldLock;
    this.onResumeLock = options.onResumeLock;
    this.freshTab = this.markTabSeen();
    this.announcePresence();

    if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel('quire-window-lock-v1');
      this.channel.onmessage = (ev: MessageEvent<WindowLockMessage>) => {
        const msg = ev.data;
        if (!msg || msg.tabId === this.tabId) return;

        if (msg.type === 'claim-lock') {
          void this.distrustIfLegacy(msg.tabId);
          if (this.isOwner) {
            this.isOwner = false;
            void this.onYieldLock().finally(() => {
              this.channel?.postMessage({
                type: 'lock-released',
                tabId: this.tabId,
                forTabId: msg.tabId,
              } satisfies WindowLockMessage);
            });
          } else {
            this.channel?.postMessage({
              type: 'lock-released',
              tabId: this.tabId,
              forTabId: msg.tabId,
            } satisfies WindowLockMessage);
          }
        } else if (msg.type === 'lock-released' && msg.forTabId === this.tabId) {
          void this.distrustIfLegacy(msg.tabId);
          this.pendingAckResolve?.();
          this.pendingAckResolve = null;
        }
      };
    }
  }

  get ownsLock(): boolean {
    return this.isOwner;
  }

  /**
   * Claims exclusive OPFS ownership, waiting briefly (up to 350ms) for any other tab to yield.
   * A cold launch with provably no other window does not wait.
   */
  async claimOwnership(): Promise<void> {
    if (!this.channel) {
      this.isOwner = true;
      return;
    }

    const acked = await new Promise<boolean>((resolve) => {
      let settled = false;
      const settle = (gotAck: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingAckResolve = null;
        resolve(gotAck);
      };
      const timer = setTimeout(() => settle(false), ACK_TIMEOUT_MS);
      this.pendingAckResolve = () => settle(true);

      this.channel?.postMessage({
        type: 'claim-lock',
        tabId: this.tabId,
        ts: Date.now(),
      } satisfies WindowLockMessage);

      void this.canSkipAckWait().then((skip) => {
        if (skip) settle(false);
      });
    });
    if (!acked) this.trustPresence();

    const wasPaused = !this.isOwner;
    this.isOwner = true;
    if (wasPaused) {
      await this.onResumeLock();
    }
  }

  private markTabSeen(): boolean {
    try {
      const seen = sessionStorage.getItem(TAB_SEEN_KEY) !== null;
      sessionStorage.setItem(TAB_SEEN_KEY, '1');
      return !seen;
    } catch {
      return false;
    }
  }

  private announcePresence(): void {
    if (typeof navigator === 'undefined' || !navigator.locks) return;
    const held = new Promise<void>((resolve) => {
      this.releasePresence = resolve;
    });
    navigator.locks.request(PRESENCE_PREFIX + this.tabId, () => held).catch(() => {});
  }

  /** Tab ids currently holding (or queued for) a presence lock; null if unavailable. */
  private async presentTabIds(): Promise<Set<string> | null> {
    try {
      const { held = [], pending = [] } = await navigator.locks.query();
      const ids = new Set<string>();
      for (const { name } of [...held, ...pending]) {
        if (name?.startsWith(PRESENCE_PREFIX)) ids.add(name.slice(PRESENCE_PREFIX.length));
      }
      return ids;
    } catch {
      return null;
    }
  }

  /**
   * True when nobody can answer the claim. Excluded on purpose: a tab that already hosted
   * Quire (its previous document's worker may still be releasing OPFS handles) and
   * browsers where an older build without presence locks may still be open.
   */
  private async canSkipAckWait(): Promise<boolean> {
    if (!this.freshTab || !this.isOwner) return false;
    try {
      if (localStorage.getItem(PRESENCE_TRUSTED_KEY) !== '1') return false;
    } catch {
      return false;
    }
    const ids = await this.presentTabIds();
    // Our own lock must be visible, otherwise the list proves nothing.
    return ids !== null && ids.size === 1 && ids.has(this.tabId);
  }

  private trustPresence(): void {
    if (this.sawLegacyWindow) return;
    try {
      if (localStorage.getItem(PRESENCE_TRUSTED_KEY) !== '1') {
        localStorage.setItem(PRESENCE_TRUSTED_KEY, '1');
      }
    } catch {
      // Without storage every launch simply keeps the full wait
    }
  }

  /** A message from a window with no presence lock means an older build is still running. */
  private async distrustIfLegacy(otherTabId: string): Promise<void> {
    const ids = await this.presentTabIds();
    if (ids?.has(otherTabId)) return;
    this.sawLegacyWindow = true;
    try {
      localStorage.removeItem(PRESENCE_TRUSTED_KEY);
    } catch {
      // ignore
    }
  }

  dispose(): void {
    this.releasePresence?.();
    this.releasePresence = null;
    this.channel?.close();
    this.channel = null;
  }
}
