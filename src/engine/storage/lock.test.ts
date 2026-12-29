import { describe, expect, it } from 'vitest';
import { type ChannelLike, type LockLike, WriterLockController } from './lock';

function createMemoryBus() {
  const listeners = new Map<ChannelLike, Set<(event: MessageEvent) => void>>();
  const makeChannel = (): ChannelLike => {
    const set = new Set<(event: MessageEvent) => void>();
    const ch: ChannelLike = {
      postMessage(data) {
        for (const [peer, peerListeners] of listeners) {
          if (peer === ch) continue;
          for (const fn of peerListeners) fn({ data } as MessageEvent);
        }
      },
      addEventListener(_type, fn) {
        set.add(fn);
      },
      removeEventListener(_type, fn) {
        set.delete(fn);
      },
      close() {
        listeners.delete(ch);
      },
    };
    listeners.set(ch, set);
    return ch;
  };
  return makeChannel;
}

function createMemoryLocks(): LockLike {
  let held = false;
  let releaseCurrent: (() => void) | null = null;
  return {
    async request(_name, options, callback) {
      if (options.ifAvailable && held) {
        return callback(null);
      }
      if (options.steal && held) {
        releaseCurrent?.();
        held = false;
      }
      held = true;
      const done = callback({ name: 'datamind-writer' }).finally(() => {
        held = false;
        releaseCurrent = null;
      });
      releaseCurrent = () => {
        held = false;
      };
      return done;
    },
  };
}

describe('WriterLockController', () => {
  it('detects another active tab and supports takeOver', async () => {
    const locks = createMemoryLocks();
    const createChannel = createMemoryBus();

    const tab1 = new WriterLockController({ locks, createChannel, tabId: 'tab-1' });
    const tab2 = new WriterLockController({ locks, createChannel, tabId: 'tab-2' });

    expect(await tab1.acquire()).toBe('active');
    expect(await tab2.acquire()).toBe('held-elsewhere');

    expect(await tab2.takeOver()).toBe('active');
    expect(tab1.getState()).toBe('held-elsewhere');

    tab1.dispose();
    tab2.dispose();
  });

  it('reports unsupported when Web Locks are unavailable', async () => {
    const ctrl = new WriterLockController({
      locks: undefined as unknown as LockLike,
      createChannel: createMemoryBus(),
      tabId: 't',
    });
    // Override fallback global navigator check by testing unsupported state via throwing lock.
    const throwing = new WriterLockController({
      locks: {
        request() {
          return Promise.reject(new Error('SecurityError'));
        },
      },
      createChannel: createMemoryBus(),
    });
    expect(await throwing.acquire()).toBe('unsupported');
    ctrl.dispose();
    throwing.dispose();
  });
});
