/**
 * Single-Active-Window OPFS Lock Coordinator via BroadcastChannel.
 *
 * OPFS `FileSystemSyncAccessHandle` (used by SQLite `opfs-sahpool` VFS) takes an exclusive
 * lock per origin. When a user opens Quire in a second tab or iPadOS Split View window:
 * 1. The newly active window broadcasts `claim-lock`.
 * 2. Any previous owner replies `lock-yielding` at once, flushes pending saves, pauses its
 *    OPFS VFS handles, shows a calm "Paused in another tab" overlay, and only then replies
 *    `lock-released`. Windows that hold nothing stay silent: their answer would let the
 *    claimer start while the real owner still has the handles open.
 * 3. The claiming window acquires/unpauses its OPFS handles cleanly with zero
 *    `NoModificationAllowedError` crashes.
 *
 * When two windows claim at the same moment the newest claim wins and the other one pauses,
 * so exactly one window is ever active.
 */

import { logDiagnostic } from './diagnostics';

export type WindowLockMessage =
  | { type: 'claim-lock'; tabId: string; ts: number }
  | { type: 'lock-yielding'; tabId: string; forTabId: string; claimTs?: number }
  | { type: 'lock-released'; tabId: string; forTabId: string; claimTs?: number };

/** How long to wait for any owner to answer a claim before assuming there is none. */
const CLAIM_ACK_TIMEOUT_MS = 350;
/** How long a live owner that answered may take to flush saves and close its handles. */
const YIELD_TIMEOUT_MS = 10_000;
/** How long to wait for an owner that is alive but too busy to answer (e.g. opening a big PDF). */
const BUSY_OWNER_TIMEOUT_MS = 3000;
const LOCK_NAME = 'quire-window-lock-v1';

interface PendingClaim {
  ts: number;
  yieldingTabs: Set<string>;
  timer: ReturnType<typeof setTimeout>;
  settle: (won: boolean) => void;
}

export class WindowLockCoordinator {
  private readonly tabId: string;
  private channel: BroadcastChannel | null = null;
  private isOwner = true;
  /** True while this window may have OPFS handles open, i.e. until a yield has completed. */
  private holdsHandles = false;
  /** Releases the Web Lock that tells other windows this one is alive and holds the handles. */
  private releaseWebLock: (() => void) | null = null;
  /** True from the start of a yield until a resume has completed. */
  private paused = false;
  private disposed = false;
  private claim: PendingClaim | null = null;
  private claiming = false;
  private ownershipWaiters: Array<() => void> = [];
  /** Yield and resume run strictly one after the other, in the order they were requested. */
  private transition: Promise<void> = Promise.resolve();
  private onYieldLock: () => Promise<void>;
  private onResumeLock: () => Promise<void>;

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

    if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(LOCK_NAME);
      this.channel.onmessage = (ev: MessageEvent<WindowLockMessage>) => {
        const msg = ev.data;
        if (!msg || msg.tabId === this.tabId) return;

        if (msg.type === 'claim-lock') {
          this.handlePeerClaim(msg.tabId, msg.ts);
          return;
        }
        const claim = this.claim;
        if (!claim || msg.forTabId !== this.tabId) return;
        if (msg.claimTs !== undefined && msg.claimTs !== claim.ts) return; // Answers an older claim
        if (msg.type === 'lock-yielding') {
          claim.yieldingTabs.add(msg.tabId);
          clearTimeout(claim.timer);
          claim.timer = setTimeout(() => claim.settle(true), YIELD_TIMEOUT_MS);
        } else if (msg.type === 'lock-released') {
          claim.yieldingTabs.delete(msg.tabId);
          if (claim.yieldingTabs.size === 0) claim.settle(true);
        }
      };
    }
  }

  get ownsLock(): boolean {
    return this.isOwner;
  }

  /**
   * Claims exclusive OPFS ownership, waiting briefly for any other tab to yield. Resolves once
   * this window owns the lock: if a newer claim from another window wins, this window pauses
   * and the promise stays pending until a later claim here ("Resume Here") succeeds.
   */
  claimOwnership(): Promise<void> {
    if (!this.channel) {
      this.isOwner = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.ownershipWaiters.push(resolve);
      if (!this.claiming) {
        this.claiming = true;
        void this.runClaim();
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    this.claim?.settle(false);
    this.setHoldsHandles(false);
    this.ownershipWaiters = [];
    this.channel?.close();
    this.channel = null;
  }

  private postClaim(ts: number): void {
    this.channel?.postMessage({
      type: 'claim-lock',
      tabId: this.tabId,
      ts,
    } satisfies WindowLockMessage);
  }

  private handlePeerClaim(peerId: string, peerTs: number): void {
    const own = this.claim;
    if (own) {
      const ownIsNewer = own.ts > peerTs || (own.ts === peerTs && this.tabId > peerId);
      if (ownIsNewer) {
        // The peer may have opened its channel after our claim went out: repeat it so it yields.
        this.postClaim(own.ts);
        return;
      }
    }

    this.isOwner = false;
    if (this.holdsHandles) {
      const reply = { tabId: this.tabId, forTabId: peerId, claimTs: peerTs };
      this.channel?.postMessage({ type: 'lock-yielding', ...reply } satisfies WindowLockMessage);
      void this.enqueue(() => this.yieldNow()).then(() => {
        this.channel?.postMessage({ type: 'lock-released', ...reply } satisfies WindowLockMessage);
      });
    } else if (own) {
      void this.enqueue(() => this.yieldNow());
    }
    own?.settle(false);
  }

  private requestLock(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const claim: PendingClaim = {
        ts: Date.now(),
        yieldingTabs: new Set(),
        timer: setTimeout(() => void this.settleUnanswered(claim), CLAIM_ACK_TIMEOUT_MS),
        settle: (won) => {
          clearTimeout(claim.timer);
          if (this.claim === claim) this.claim = null;
          resolve(won);
        },
      };
      this.claim = claim;
      this.postClaim(claim.ts);
    });
  }

  /** Nobody answered: take over, unless a Web Lock shows that a busy window holds the handles. */
  private async settleUnanswered(claim: PendingClaim): Promise<void> {
    let ownerIsBusy = false;
    if (!this.holdsHandles && Math.abs(Date.now() - claim.ts) < BUSY_OWNER_TIMEOUT_MS) {
      claim.timer = setTimeout(() => claim.settle(true), BUSY_OWNER_TIMEOUT_MS); // If query() hangs
      try {
        const { held } = (await navigator.locks?.query()) ?? {};
        ownerIsBusy = Boolean(held?.some((lock) => lock.name === LOCK_NAME));
      } catch {
        // Web Locks unavailable: rely on the channel alone
      }
    }
    if (this.claim !== claim || claim.yieldingTabs.size > 0) return; // Answered in the meantime
    if (ownerIsBusy) {
      clearTimeout(claim.timer);
      claim.timer = setTimeout(() => void this.settleUnanswered(claim), CLAIM_ACK_TIMEOUT_MS);
    } else {
      claim.settle(true);
    }
  }

  private setHoldsHandles(holds: boolean): void {
    this.holdsHandles = holds;
    if (!holds) {
      this.releaseWebLock?.();
      this.releaseWebLock = null;
    } else if (!this.releaseWebLock && navigator.locks) {
      const released = new Promise<void>((resolve) => (this.releaseWebLock = resolve));
      navigator.locks.request(LOCK_NAME, () => released).catch(() => undefined);
    }
  }

  private async runClaim(): Promise<void> {
    const won = await this.requestLock();
    if (won && !this.disposed) {
      this.isOwner = true;
      this.setHoldsHandles(true);
      await this.enqueue(() => this.resumeNow());
    }
    this.claiming = false;
    if (!won || !this.isOwner || this.disposed) return;
    const waiters = this.ownershipWaiters;
    this.ownershipWaiters = [];
    waiters.forEach((resolve) => resolve());
  }

  private enqueue(step: () => Promise<void>): Promise<void> {
    this.transition = this.transition.then(step);
    return this.transition;
  }

  /** Never rejects: a peer is waiting for the answer that follows. */
  private async yieldNow(): Promise<void> {
    if (!this.paused) {
      this.paused = true;
      try {
        await this.onYieldLock();
      } catch (err) {
        logDiagnostic('error', 'windowLock', 'Failed to release storage for another window', err);
      }
    }
    if (!this.isOwner) this.setHoldsHandles(false);
  }

  /** Never rejects: on failure this window stays paused so that "Resume Here" can be retried. */
  private async resumeNow(): Promise<void> {
    if (!this.paused || !this.isOwner || this.disposed) return;
    try {
      await this.onResumeLock();
      this.paused = false;
    } catch (err) {
      logDiagnostic('error', 'windowLock', 'Failed to resume storage in this window', err);
      this.isOwner = false;
      // Close whatever the failed resume had already reopened.
      this.paused = false;
      await this.yieldNow();
    }
  }
}
