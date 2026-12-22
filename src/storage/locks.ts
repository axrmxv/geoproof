import {
  BROADCAST_CHANNEL_NAME,
  CAPTURE_CONFIG,
  LOCK_NAMES,
} from '../config/constants';
import type { GeoProofDB } from './db';

export interface DraftLockHandle {
  id: string;
  mode: 'web-lock' | 'lease';
  leaseTabId?: string;
  leaseToken?: number;
  isValid: () => boolean;
  release: () => Promise<void>;
}

export interface AcquireDraftLockOptions {
  ifAvailable?: boolean;
  isNewDraft?: boolean;
  forceFallbackLease?: boolean;
}

let cachedTabId: string | null = null;

export function getTabId(): string {
  if (cachedTabId) {
    return cachedTabId;
  }
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    cachedTabId = crypto.randomUUID();
  } else {
    cachedTabId = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
  return cachedTabId;
}

export function hasWebLocks(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.locks !== 'undefined' &&
    typeof navigator.locks.request === 'function'
  );
}

async function acquireWebLock(
  id: string,
  ifAvailable: boolean,
): Promise<DraftLockHandle | null> {
  let releaseHold: (() => void) | null = null;
  let valid = true;
  let settledAcquired = false;

  let resolveAcquired!: (acquired: boolean) => void;
  let rejectAcquired!: (reason: unknown) => void;
  const acquiredPromise = new Promise<boolean>((resolve, reject) => {
    resolveAcquired = resolve;
    rejectAcquired = reject;
  });

  const settleResolve = (value: boolean): void => {
    if (!settledAcquired) {
      settledAcquired = true;
      resolveAcquired(value);
    }
  };

  const settleReject = (reason: unknown): void => {
    if (!settledAcquired) {
      settledAcquired = true;
      rejectAcquired(reason);
    }
  };

  const holdPromise = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });

  let lockRequestPromise: Promise<void>;
  try {
    lockRequestPromise = Promise.resolve(
      navigator.locks.request(
        LOCK_NAMES.draft(id),
        { mode: 'exclusive', ifAvailable },
        async (lock) => {
          if (!lock) {
            valid = false;
            settleResolve(false);
            return;
          }
          settleResolve(true);
          await holdPromise;
        },
      ),
    )
      .then(() => undefined)
      .catch((err: unknown) => {
        valid = false;
        settleReject(err);
      });
  } catch (err: unknown) {
    valid = false;
    settleReject(err);
    lockRequestPromise = Promise.resolve();
  }

  const acquired = await acquiredPromise;
  if (!acquired) {
    await lockRequestPromise;
    return null;
  }

  return {
    id,
    mode: 'web-lock',
    isValid: () => valid,
    release: async () => {
      if (!valid) {
        return;
      }
      valid = false;
      releaseHold?.();
      await lockRequestPromise;
    },
  };
}

async function acquireFallbackLease(
  id: string,
  db: GeoProofDB,
  isNewDraft: boolean,
): Promise<DraftLockHandle | null> {
  const leaseTabId = getTabId();
  let currentToken = 1;
  let valid = true;
  let draftObserved = !isNewDraft;
  let renewing = false;
  let renewTimer: ReturnType<typeof setInterval> | null = null;

  if (!isNewDraft) {
    const existing = await db.getDraft(id);
    if (!existing) {
      return null;
    }

    const now = Date.now();
    const isSameOwner = existing.leaseTabId === leaseTabId;
    const isExpired =
      existing.leaseExpiresAt === undefined || existing.leaseExpiresAt <= now;

    if (!isSameOwner && !isExpired) {
      return null;
    }

    const expectedToken = existing.leaseToken;
    const nextToken = (existing.leaseToken ?? 0) + 1;
    const acquired = await db.updateDraftLease(
      id,
      leaseTabId,
      expectedToken,
      nextToken,
      now + CAPTURE_CONFIG.LEASE_TTL_MS,
    );

    if (!acquired) {
      return null;
    }

    currentToken = nextToken;
  }

  const stopTimer = (): void => {
    if (renewTimer !== null) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
  };

  renewTimer = setInterval(() => {
    if (!valid || renewing) {
      return;
    }
    renewing = true;
    void (async () => {
      try {
        const renewed = await db.updateDraftLease(
          id,
          leaseTabId,
          currentToken,
          currentToken,
          Date.now() + CAPTURE_CONFIG.LEASE_TTL_MS,
        );
        if (renewed) {
          draftObserved = true;
          return;
        }
        // Если это новый черновик до завершения транзакции A, дождёмся следующей попытки.
        if (!draftObserved) {
          const exists = await db.getDraft(id);
          if (!exists) {
            return;
          }
          draftObserved = true;
        }
        valid = false;
        stopTimer();
      } catch {
        // Игнорируем временную ошибку таймера; финализация перепроверит аренду в транзакции.
      } finally {
        renewing = false;
      }
    })();
  }, CAPTURE_CONFIG.LEASE_RENEW_INTERVAL_MS);

  return {
    id,
    mode: 'lease',
    leaseTabId,
    get leaseToken(): number {
      return currentToken;
    },
    isValid: () => valid,
    release: async () => {
      valid = false;
      stopTimer();
    },
  };
}

export async function acquireDraftLock(
  id: string,
  db: GeoProofDB,
  options?: AcquireDraftLockOptions,
): Promise<DraftLockHandle | null> {
  const useWebLocks = hasWebLocks() && !options?.forceFallbackLease;

  if (useWebLocks) {
    return acquireWebLock(id, Boolean(options?.ifAvailable));
  }

  return acquireFallbackLease(id, db, Boolean(options?.isNewDraft));
}

export type SyncEvent =
  | { type: 'dadata-consent-changed'; addressEnabled: boolean; tabId: string }
  | { type: 'gallery-updated'; tabId: string }
  | { type: 'sw-update-ping'; requestId: string; tabId: string }
  | { type: 'sw-update-pong'; requestId: string; busy: boolean; tabId: string }
  | { type: 'sw-updating'; tabId: string };

function isSyncEvent(data: unknown): data is SyncEvent {
  if (typeof data !== 'object' || data === null) {
    return false;
  }
  const rec = data as Record<string, unknown>;
  if (typeof rec.type !== 'string' || typeof rec.tabId !== 'string') {
    return false;
  }
  switch (rec.type) {
    case 'dadata-consent-changed':
      return typeof rec.addressEnabled === 'boolean';
    case 'gallery-updated':
    case 'sw-updating':
      return true;
    case 'sw-update-ping':
      return typeof rec.requestId === 'string';
    case 'sw-update-pong':
      return typeof rec.requestId === 'string' && typeof rec.busy === 'boolean';
    default:
      return false;
  }
}

export class CrossTabSync {
  private channel: BroadcastChannel | null = null;
  private readonly handlers = new Set<(event: SyncEvent) => void>();

  constructor(channelName: string = BROADCAST_CHANNEL_NAME) {
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.channel = new BroadcastChannel(channelName);
        this.channel.onmessage = (message: MessageEvent<unknown>) => {
          if (!isSyncEvent(message.data)) {
            return;
          }
          for (const handler of this.handlers) {
            try {
              handler(message.data);
            } catch {
              // Ошибка отдельного подписчика не должна ломать доставку остальным.
            }
          }
        };
      } catch {
        this.channel = null;
      }
    }
  }

  post(event: SyncEvent): void {
    if (!this.channel) {
      return;
    }
    try {
      this.channel.postMessage(event);
    } catch {
      // Канал может быть уже закрыт или недоступен в текущем контексте.
    }
  }

  subscribe(handler: (event: SyncEvent) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  close(): void {
    this.handlers.clear();
    if (this.channel) {
      try {
        this.channel.close();
      } catch {
        // Игнорируем повторное закрытие канала.
      }
      this.channel = null;
    }
  }
}
