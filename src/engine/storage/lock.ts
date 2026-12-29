// Web Locks single-writer coordination across browser tabs (ARCHITECTURE §6, FR-WS-006).
// Framework-free: no React or DOM imports.

export const WRITER_LOCK_NAME = 'datamind-writer';
export const WRITER_CHANNEL_NAME = 'datamind-writer-channel';

export type WriterLockState = 'acquiring' | 'active' | 'held-elsewhere' | 'unsupported';

export interface LockLike {
  request<T>(
    name: string,
    options: { ifAvailable?: boolean; steal?: boolean; mode?: 'exclusive' | 'shared' },
    callback: (lock: unknown | null) => Promise<T>,
  ): Promise<T>;
}

export interface ChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  close(): void;
}

export interface WriterLockDeps {
  readonly locks?: LockLike;
  readonly createChannel?: () => ChannelLike;
  readonly tabId?: string;
}

export class WriterLockController {
  private readonly locks: LockLike | undefined;
  private readonly channel: ChannelLike | undefined;
  private readonly tabId: string;
  private readonly listeners = new Set<(state: WriterLockState) => void>();
  private state: WriterLockState = 'acquiring';
  private releaseCurrent: (() => void) | null = null;
  private disposed = false;

  constructor(deps: WriterLockDeps = {}) {
    this.locks =
      deps.locks ?? (typeof navigator !== 'undefined' ? (navigator.locks as LockLike | undefined) : undefined);
    this.tabId = deps.tabId ?? crypto.randomUUID();
    if (deps.createChannel) {
      this.channel = deps.createChannel();
    } else if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(WRITER_CHANNEL_NAME);
    }
    this.channel?.addEventListener('message', this.onChannelMessage);
  }

  private readonly onChannelMessage = (event: MessageEvent) => {
    const data = event.data as { type?: string; from?: string } | null;
    if (!data || data.from === this.tabId) return;
    if (data.type === 'yield-writer' && this.state === 'active') {
      this.release();
      this.setState('held-elsewhere');
    } else if (data.type === 'writer-released' && this.state === 'held-elsewhere' && !this.disposed) {
      void this.acquire();
    }
  };

  getState(): WriterLockState {
    return this.state;
  }

  subscribe(listener: (state: WriterLockState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private setState(next: WriterLockState): void {
    if (this.state === next) return;
    this.state = next;
    for (const listener of this.listeners) listener(next);
  }

  async acquire(): Promise<WriterLockState> {
    if (this.disposed) return this.state;
    if (!this.locks) {
      this.setState('unsupported');
      return 'unsupported';
    }
    if (this.state === 'active' && this.releaseCurrent) return 'active';

    this.setState('acquiring');
    return new Promise<WriterLockState>((resolve) => {
      void this.locks
        ?.request(WRITER_LOCK_NAME, { ifAvailable: true, mode: 'exclusive' }, (lock) => {
          if (!lock) {
            this.setState('held-elsewhere');
            resolve('held-elsewhere');
            return Promise.resolve();
          }
          this.setState('active');
          resolve('active');
          return new Promise<void>((holdResolve) => {
            this.releaseCurrent = holdResolve;
          });
        })
        .catch(() => {
          this.setState('unsupported');
          resolve('unsupported');
        });
    });
  }

  /** Requests the holding tab to yield cleanly and acquires the writer lock here ("Use here"). */
  async takeOver(): Promise<WriterLockState> {
    if (!this.locks) {
      this.setState('unsupported');
      return 'unsupported';
    }
    this.channel?.postMessage({ type: 'yield-writer', from: this.tabId });
    await new Promise((r) => setTimeout(r, 80));
    const result = await this.acquire();
    if (result === 'active') return 'active';

    // Fallback: steal the lock if the other tab did not respond (e.g. frozen tab).
    this.setState('acquiring');
    return new Promise<WriterLockState>((resolve) => {
      void this.locks
        ?.request(WRITER_LOCK_NAME, { steal: true, mode: 'exclusive' }, (lock) => {
          if (!lock) {
            this.setState('held-elsewhere');
            resolve('held-elsewhere');
            return Promise.resolve();
          }
          this.setState('active');
          resolve('active');
          return new Promise<void>((holdResolve) => {
            this.releaseCurrent = holdResolve;
          });
        })
        .catch(() => {
          this.setState('held-elsewhere');
          resolve('held-elsewhere');
        });
    });
  }

  release(): void {
    const fn = this.releaseCurrent;
    this.releaseCurrent = null;
    if (fn) {
      fn();
      this.channel?.postMessage({ type: 'writer-released', from: this.tabId });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.release();
    this.channel?.removeEventListener('message', this.onChannelMessage);
    this.channel?.close();
    this.listeners.clear();
  }
}
