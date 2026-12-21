import { registerSW } from 'virtual:pwa-register';
import { LOCK_NAMES } from '../config/constants';
import {
  type CrossTabSync,
  getTabId,
  hasWebLocks,
  type SyncEvent,
} from '../storage/locks';
import type { SwUpdateState } from '../types/geoproof';

export interface SwUpdateControllerDeps {
  sync: CrossTabSync;
  isLocallyBusy: () => boolean;
  onBeforeReload?: () => void;
}

interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: string[];
  readonly userChoice: Promise<{
    outcome: 'accepted' | 'dismissed';
    platform: string;
  }>;
  prompt(): Promise<void>;
}

const PING_WAIT_MS = 250;
const CONTROLLER_CHANGE_TIMEOUT_MS = 5_000;

function createRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `upd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export class SwUpdateController {
  private readonly deps: SwUpdateControllerDeps;
  private readonly listeners = new Set<(state: SwUpdateState) => void>();

  private state: SwUpdateState = {
    offlineReady: false,
    needRefresh: false,
    isUpdating: false,
    updateBlockedReason: null,
    canPromptInstall: false,
  };

  private started = false;
  private disposed = false;

  private updateSW: ((reloadPage?: boolean) => Promise<void>) | null = null;
  private deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
  private unsubscribeSync: (() => void) | null = null;

  private pendingPingRequestId: string | null = null;
  private pendingPingBusyDetected = false;

  private sharedClientLockWanted = false;
  private sharedClientLockRelease: (() => void) | null = null;
  private sharedClientLockDone: Promise<void> | null = null;

  private readonly onBeforeInstallPrompt = (event: Event): void => {
    event.preventDefault();
    if (this.disposed) {
      return;
    }
    this.deferredInstallPrompt = event as BeforeInstallPromptEvent;
    this.updateState({ canPromptInstall: true });
  };

  private readonly onAppInstalled = (): void => {
    this.deferredInstallPrompt = null;
    if (!this.disposed) {
      this.updateState({ canPromptInstall: false });
    }
  };

  constructor(deps: SwUpdateControllerDeps) {
    this.deps = deps;
  }

  start(): void {
    if (this.started || this.disposed) {
      return;
    }
    this.started = true;

    this.acquireSharedClientLock();

    if (typeof window !== 'undefined') {
      window.addEventListener('beforeinstallprompt', this.onBeforeInstallPrompt);
      window.addEventListener('appinstalled', this.onAppInstalled);
    }

    this.unsubscribeSync = this.deps.sync.subscribe((event: SyncEvent) => {
      if (this.disposed || event.tabId === getTabId()) {
        return;
      }

      if (event.type === 'sw-update-ping') {
        this.deps.sync.post({
          type: 'sw-update-pong',
          requestId: event.requestId,
          busy: this.deps.isLocallyBusy(),
          tabId: getTabId(),
        });
      } else if (
        event.type === 'sw-update-pong' &&
        this.pendingPingRequestId !== null &&
        event.requestId === this.pendingPingRequestId
      ) {
        if (event.busy) {
          this.pendingPingBusyDetected = true;
        }
      }
    });

    // Регистрируем SW в режиме prompt без автоперезагрузки на controllerchange для не-инициаторов.
    try {
      this.updateSW = registerSW({
        immediate: true,
        onOfflineReady: () => {
          if (!this.disposed) {
            this.updateState({ offlineReady: true });
          }
        },
        onNeedRefresh: () => {
          if (!this.disposed) {
            this.updateState({
              needRefresh: true,
              updateBlockedReason: null,
            });
          }
        },
        onRegisterError: () => {
          // Ошибка регистрации SW не должна нарушать локальную работу приложения.
        },
      });
    } catch {
      this.updateSW = null;
    }
  }

  getState(): SwUpdateState {
    return this.state;
  }

  subscribe(listener: (state: SwUpdateState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dismissUpdatePrompt(): void {
    if (this.disposed) {
      return;
    }
    this.updateState({
      needRefresh: false,
      updateBlockedReason: null,
    });
  }

  async promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
    if (this.disposed || !this.deferredInstallPrompt) {
      return 'unavailable';
    }
    const promptEvent = this.deferredInstallPrompt;
    this.deferredInstallPrompt = null;
    this.updateState({ canPromptInstall: false });

    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      return choice.outcome === 'accepted' ? 'accepted' : 'dismissed';
    } catch {
      return 'unavailable';
    }
  }

  async requestUpdate(): Promise<boolean> {
    if (this.disposed || this.state.isUpdating) {
      return false;
    }

    if (this.deps.isLocallyBusy()) {
      this.updateState({
        updateBlockedReason:
          'Дождитесь завершения сохранения снимков перед обновлением',
      });
      return false;
    }

    this.updateState({
      isUpdating: true,
      updateBlockedReason: null,
    });

    // Шаг 1: опрос других вкладок через BroadcastChannel (250 мс).
    const otherTabBusy = await this.pingOtherTabsForBusy();
    if (this.disposed) {
      return false;
    }

    if (otherTabBusy) {
      this.updateState({
        isUpdating: false,
        updateBlockedReason:
          'В другой вкладке GeoProof сейчас сохраняются снимки. Дождитесь завершения и повторите.',
      });
      return false;
    }

    // Шаг 2: без Web Locks состояние других окон неизвестно — не форсируем SKIP_WAITING.
    if (!hasWebLocks()) {
      this.updateState({
        isUpdating: false,
        updateBlockedReason:
          'Закройте остальные окна GeoProof и откройте приложение снова для безопасного обновления.',
      });
      return false;
    }

    // Шаг 3: освобождаем собственную shared-блокировку и пробуем взять exclusive.
    await this.releaseSharedClientLock();
    if (this.disposed) {
      return false;
    }

    let exclusiveAcquired = false;
    let blockedByLocalBusy = false;
    let reloading = false;
    let noWaitingSw = false;

    try {
      await navigator.locks.request(
        LOCK_NAMES.CLIENT,
        { mode: 'exclusive', ifAvailable: true },
        async (lock) => {
          if (!lock) {
            exclusiveAcquired = false;
            return;
          }
          exclusiveAcquired = true;

          if (this.deps.isLocallyBusy()) {
            blockedByLocalBusy = true;
            return;
          }

          const swContainer =
            typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
          const registration = swContainer
            ? await swContainer.getRegistration().catch(() => undefined)
            : undefined;

          if (!registration?.waiting && !this.updateSW) {
            noWaitingSw = true;
            return;
          }

          this.deps.sync.post({
            type: 'sw-updating',
            tabId: getTabId(),
          });

          const controllerChangePromise = this.waitForControllerChange(swContainer);

          if (this.updateSW) {
            await this.updateSW(false);
          } else if (registration?.waiting) {
            registration.waiting.postMessage({ type: 'SKIP_WAITING' });
          }

          await controllerChangePromise;

          // Заключительная проверка занятости перед перезагрузкой ТОЛЬКО инициатора.
          if (this.disposed || this.deps.isLocallyBusy()) {
            blockedByLocalBusy = true;
            return;
          }

          reloading = true;
          this.deps.onBeforeReload?.();
          if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
            window.location.reload();
          }
        },
      );
    } catch {
      reloading = false;
    }

    if (reloading) {
      return true;
    }

    // Возвращаем shared-блокировку перед продолжением обычной работы.
    if (!this.disposed) {
      this.acquireSharedClientLock();

      if (!exclusiveAcquired) {
        this.updateState({
          isUpdating: false,
          updateBlockedReason:
            'Закройте остальные вкладки GeoProof для безопасного обновления',
        });
      } else if (blockedByLocalBusy) {
        this.updateState({
          isUpdating: false,
          updateBlockedReason:
            'Дождитесь завершения сохранения снимков перед обновлением',
        });
      } else if (noWaitingSw) {
        this.updateState({
          isUpdating: false,
          needRefresh: false,
          updateBlockedReason: null,
        });
      } else {
        this.updateState({
          isUpdating: false,
          updateBlockedReason:
            'Не удалось завершить обновление. Повторите попытку позже.',
        });
      }
    }

    return false;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeinstallprompt', this.onBeforeInstallPrompt);
      window.removeEventListener('appinstalled', this.onAppInstalled);
    }

    if (this.unsubscribeSync) {
      this.unsubscribeSync();
      this.unsubscribeSync = null;
    }

    this.deferredInstallPrompt = null;
    this.pendingPingRequestId = null;
    void this.releaseSharedClientLock();
    this.listeners.clear();
  }

  private pingOtherTabsForBusy(): Promise<boolean> {
    const requestId = createRequestId();
    this.pendingPingRequestId = requestId;
    this.pendingPingBusyDetected = false;

    this.deps.sync.post({
      type: 'sw-update-ping',
      requestId,
      tabId: getTabId(),
    });

    return new Promise<boolean>((resolve) => {
      setTimeout(() => {
        const busy = this.pendingPingBusyDetected;
        if (this.pendingPingRequestId === requestId) {
          this.pendingPingRequestId = null;
        }
        resolve(busy);
      }, PING_WAIT_MS);
    });
  }

  private waitForControllerChange(
    swContainer: ServiceWorkerContainer | undefined,
  ): Promise<void> {
    if (!swContainer || typeof swContainer.addEventListener !== 'function') {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timerId);
        swContainer.removeEventListener('controllerchange', finish);
        resolve();
      };

      const timerId = setTimeout(finish, CONTROLLER_CHANGE_TIMEOUT_MS);
      swContainer.addEventListener('controllerchange', finish, { once: true });
    });
  }

  private acquireSharedClientLock(): void {
    if (!hasWebLocks() || this.disposed || this.sharedClientLockDone !== null) {
      return;
    }

    this.sharedClientLockWanted = true;
    const lockPromise = navigator.locks
      .request(LOCK_NAMES.CLIENT, { mode: 'shared' }, () => {
        if (!this.sharedClientLockWanted || this.disposed) {
          return;
        }
        return new Promise<void>((resolve) => {
          this.sharedClientLockRelease = resolve;
        });
      })
      .catch(() => undefined)
      .finally(() => {
        this.sharedClientLockRelease = null;
        this.sharedClientLockDone = null;
      });

    this.sharedClientLockDone = lockPromise;
  }

  private async releaseSharedClientLock(): Promise<void> {
    this.sharedClientLockWanted = false;
    if (this.sharedClientLockRelease) {
      const release = this.sharedClientLockRelease;
      this.sharedClientLockRelease = null;
      release();
    }
    if (this.sharedClientLockDone) {
      await this.sharedClientLockDone;
    }
  }

  private updateState(patch: Partial<SwUpdateState>): void {
    this.state = {
      ...this.state,
      ...patch,
    };
    for (const listener of this.listeners) {
      try {
        listener(this.state);
      } catch {
        // Игнорируем ошибку отдельного подписчика.
      }
    }
  }
}
