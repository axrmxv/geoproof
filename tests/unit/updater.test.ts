import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCK_NAMES } from '../../src/config/constants';
import {
  SwUpdateController,
  type WorkboxLifecycleEventLike,
  type WorkboxLifecycleEventType,
  type WorkboxLike,
} from '../../src/pwa/updater';
import type { CrossTabSync, SyncEvent } from '../../src/storage/locks';

interface MockLockBucket {
  shared: number;
  exclusive: boolean;
}

class MockLockManager {
  private readonly buckets = new Map<string, MockLockBucket>();

  private getBucket(name: string): MockLockBucket {
    let bucket = this.buckets.get(name);
    if (!bucket) {
      bucket = { shared: 0, exclusive: false };
      this.buckets.set(name, bucket);
    }
    return bucket;
  }

  getSharedCount(name: string): number {
    return this.getBucket(name).shared;
  }

  holdExternalShared(name: string): () => void {
    const bucket = this.getBucket(name);
    bucket.shared += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        bucket.shared = Math.max(0, bucket.shared - 1);
      }
    };
  }

  readonly request = vi.fn(
    async (
      name: string,
      optionsOrCb: LockOptions | LockGrantedCallback,
      maybeCb?: LockGrantedCallback,
    ): Promise<unknown> => {
      const options: LockOptions =
        typeof optionsOrCb === 'function' ? {} : optionsOrCb;
      const callback: LockGrantedCallback =
        typeof optionsOrCb === 'function'
          ? optionsOrCb
          : (maybeCb as LockGrantedCallback);

      const mode: LockMode = options.mode ?? 'exclusive';
      const bucket = this.getBucket(name);

      if (mode === 'exclusive') {
        if (bucket.exclusive || bucket.shared > 0) {
          if (options.ifAvailable) {
            return await callback(null);
          }
          throw new Error(`Lock ${name} is contested in mock`);
        }
        bucket.exclusive = true;
        try {
          return await callback({ name, mode });
        } finally {
          bucket.exclusive = false;
        }
      }

      if (bucket.exclusive) {
        if (options.ifAvailable) {
          return await callback(null);
        }
        throw new Error(`Lock ${name} is held exclusively in mock`);
      }

      bucket.shared += 1;
      try {
        return await callback({ name, mode });
      } finally {
        bucket.shared = Math.max(0, bucket.shared - 1);
      }
    },
  );
}

interface MockSyncController {
  sync: CrossTabSync;
  posted: SyncEvent[];
  emitRemote: (event: SyncEvent) => void;
  setOnPost: (fn: (event: SyncEvent) => void) => void;
}

function createMockSync(): MockSyncController {
  const handlers = new Set<(event: SyncEvent) => void>();
  const posted: SyncEvent[] = [];
  let onPostHook: ((event: SyncEvent) => void) | null = null;

  const sync = {
    post: vi.fn((event: SyncEvent) => {
      posted.push(event);
      onPostHook?.(event);
    }),
    subscribe: vi.fn((handler: (event: SyncEvent) => void) => {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    }),
    close: vi.fn(() => {
      handlers.clear();
    }),
  } as unknown as CrossTabSync;

  return {
    sync,
    posted,
    emitRemote: (event: SyncEvent) => {
      for (const handler of handlers) {
        handler(event);
      }
    },
    setOnPost: (fn: (event: SyncEvent) => void) => {
      onPostHook = fn;
    },
  };
}

interface MockWaitingWorker {
  worker: ServiceWorker;
  postMessage: ReturnType<typeof vi.fn>;
}

function createMockWorker(state: ServiceWorkerState = 'installed'): MockWaitingWorker {
  const postMessage = vi.fn();
  const worker = {
    state,
    postMessage,
  } as unknown as ServiceWorker;
  return { worker, postMessage };
}

interface MockSwContainerEnv {
  container: ServiceWorkerContainer;
  setController: (sw: ServiceWorker | null) => void;
  setRegistration: (reg: ServiceWorkerRegistration | undefined) => void;
  dispatchControllerChange: () => void;
}

function createMockServiceWorkerContainer(initial?: {
  controller?: ServiceWorker | null;
  registration?: ServiceWorkerRegistration | undefined;
}): MockSwContainerEnv {
  const target = new EventTarget();
  let controller: ServiceWorker | null = initial?.controller ?? null;
  let registration: ServiceWorkerRegistration | undefined = initial?.registration;

  const container = {
    get controller() {
      return controller;
    },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
    getRegistration: vi.fn(async () => registration),
  } as unknown as ServiceWorkerContainer;

  return {
    container,
    setController: (sw: ServiceWorker | null) => {
      controller = sw;
    },
    setRegistration: (reg: ServiceWorkerRegistration | undefined) => {
      registration = reg;
    },
    dispatchControllerChange: () => {
      target.dispatchEvent(new Event('controllerchange'));
    },
  };
}

interface MockWorkboxEnv {
  createWorkbox: (scriptUrl: string, opts: { scope: string }) => WorkboxLike;
  emit: (
    type: WorkboxLifecycleEventType,
    event?: WorkboxLifecycleEventLike,
  ) => void;
  registerMock: ReturnType<typeof vi.fn>;
}

function createMockWorkboxEnv(
  registerImpl?: (options?: {
    immediate?: boolean;
  }) => Promise<ServiceWorkerRegistration | undefined>,
): MockWorkboxEnv {
  const listeners = new Map<
    WorkboxLifecycleEventType,
    Set<(event: WorkboxLifecycleEventLike) => void>
  >();

  const registerMock = vi.fn(
    registerImpl ?? (async (_options?: { immediate?: boolean }) => undefined),
  );

  const wb: WorkboxLike = {
    addEventListener: (type, listener) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener: (type, listener) => {
      listeners.get(type)?.delete(listener);
    },
    register: (options) => registerMock(options),
  };

  return {
    createWorkbox: () => wb,
    emit: (type, event = {}) => {
      const set = listeners.get(type);
      if (!set) {
        return;
      }
      for (const listener of set) {
        listener(event);
      }
    },
    registerMock,
  };
}

function createMockCachesApi(initialCached: boolean): {
  cachesApi: CacheStorage;
  setCached: (cached: boolean) => void;
} {
  let cached = initialCached;

  const cachesApi = {
    match: vi.fn(async (request: RequestInfo | URL) => {
      if (!cached) {
        return undefined;
      }
      const key = typeof request === 'string' ? request : String(request);
      if (key === '/index.html' || key === '/') {
        return { ok: true } as Response;
      }
      return undefined;
    }),
    keys: vi.fn(async () => (cached ? ['workbox-precache-v2-test'] : [])),
    open: vi.fn(async () => ({
      keys: vi.fn(async () => (cached ? [{ url: '/index.html' }] : [])),
    })),
  } as unknown as CacheStorage;

  return {
    cachesApi,
    setCached: (next: boolean) => {
      cached = next;
    },
  };
}

async function flushAsync(turns = 16): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

interface RealisticCacheStorageEnv {
  cachesApi: CacheStorage;
  cacheName: string;
  setEntry: (urlOrPath: string, body: string, contentType: string) => void;
  deletePath: (pathname: string) => boolean;
  getKeys: () => string[];
}

function createRealisticCacheStorage(
  origin: string,
  cacheName = `workbox-precache-v2-${origin}/`,
): RealisticCacheStorageEnv {
  const entries = new Map<string, { body: string; contentType: string }>();

  const toHref = (input: RequestInfo | URL): string => {
    const raw =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    return new URL(raw, `${origin}/`).href;
  };

  const makeResponse = (entry: { body: string; contentType: string }): Response =>
    new Response(entry.body, {
      status: 200,
      headers: { 'content-type': entry.contentType },
    });

  const findMatches = (
    request: RequestInfo | URL,
    options?: CacheQueryOptions,
  ): Response[] => {
    const targetUrl = new URL(toHref(request));
    const matches: Response[] = [];
    for (const [key, entry] of entries.entries()) {
      const keyUrl = new URL(key);
      if (options?.ignoreSearch) {
        if (
          keyUrl.origin === targetUrl.origin &&
          keyUrl.pathname === targetUrl.pathname
        ) {
          matches.push(makeResponse(entry));
        }
      } else if (keyUrl.href === targetUrl.href) {
        matches.push(makeResponse(entry));
      }
    }
    return matches;
  };

  const cacheObj = {
    match: vi.fn(
      async (request: RequestInfo | URL, options?: CacheQueryOptions) =>
        findMatches(request, options)[0],
    ),
    matchAll: vi.fn(
      async (request?: RequestInfo | URL, options?: CacheQueryOptions) => {
        if (request === undefined) {
          return Array.from(entries.values()).map((entry) =>
            makeResponse(entry),
          );
        }
        return findMatches(request, options);
      },
    ),
    put: vi.fn(async (request: RequestInfo | URL, response: Response) => {
      const href = toHref(request);
      const body =
        typeof response.clone === 'function'
          ? await response.clone().text()
          : await response.text();
      const contentType =
        response.headers.get('content-type') ?? 'application/octet-stream';
      entries.set(href, { body, contentType });
    }),
    delete: vi.fn(async (request: RequestInfo | URL) => {
      const href = toHref(request);
      return entries.delete(href);
    }),
    keys: vi.fn(async () =>
      Array.from(entries.keys()).map((url) => ({ url }) as Request),
    ),
  } as unknown as Cache;

  const cachesApi = {
    keys: vi.fn(async () => [cacheName]),
    open: vi.fn(async () => cacheObj),
    match: vi.fn(
      async (request: RequestInfo | URL, options?: CacheQueryOptions) =>
        findMatches(request, options)[0],
    ),
  } as unknown as CacheStorage;

  return {
    cachesApi,
    cacheName,
    setEntry: (urlOrPath: string, body: string, contentType: string) => {
      entries.set(toHref(urlOrPath), { body, contentType });
    },
    deletePath: (pathname: string) => {
      let deleted = false;
      for (const key of Array.from(entries.keys())) {
        if (new URL(key).pathname === pathname) {
          entries.delete(key);
          deleted = true;
        }
      }
      return deleted;
    },
    getKeys: () => Array.from(entries.keys()),
  };
}

describe('SwUpdateController', () => {
  let originalLocksDescriptor: PropertyDescriptor | undefined;
  let originalSwDescriptor: PropertyDescriptor | undefined;
  let mockLocks: MockLockManager;
  let activeControllers: SwUpdateController[] = [];

  beforeEach(() => {
    originalLocksDescriptor = Object.getOwnPropertyDescriptor(navigator, 'locks');
    originalSwDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      'serviceWorker',
    );

    mockLocks = new MockLockManager();
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      writable: true,
      value: mockLocks,
    });
    activeControllers = [];
  });

  afterEach(() => {
    for (const ctrl of activeControllers) {
      ctrl.dispose();
    }
    activeControllers = [];

    if (originalLocksDescriptor) {
      Object.defineProperty(navigator, 'locks', originalLocksDescriptor);
    } else {
      delete (navigator as unknown as Record<string, unknown>).locks;
    }

    if (originalSwDescriptor) {
      Object.defineProperty(navigator, 'serviceWorker', originalSwDescriptor);
    } else {
      delete (navigator as unknown as Record<string, unknown>).serviceWorker;
    }

    vi.restoreAllMocks();
  });

  describe('Дефект 1: безопасное обновление без потери снимка и конкурирующего reload', () => {
    it('события controlling и controllerchange вне requestUpdate() не вызывают reloadPage()', async () => {
      const activeSw = createMockWorker('activated').worker;
      const reg = { active: activeSw, waiting: null } as unknown as ServiceWorkerRegistration;
      const swEnv = createMockServiceWorkerContainer({
        controller: activeSw,
        registration: reg,
      });
      const wbEnv = createMockWorkboxEnv(async () => reg);
      const { cachesApi } = createMockCachesApi(true);
      const syncEnv = createMockSync();
      const reloadPage = vi.fn();

      const controller = new SwUpdateController({
        sync: syncEnv.sync,
        isLocallyBusy: () => false,
        reloadPage,
        serviceWorker: swEnv.container,
        createWorkbox: wbEnv.createWorkbox,
        cachesApi,
        pingWaitMs: 10,
        controllerChangeTimeoutMs: 40,
      });
      activeControllers.push(controller);

      controller.start();
      await flushAsync();

      wbEnv.emit('controlling', { isUpdate: true });
      swEnv.dispatchControllerChange();
      await flushAsync();

      expect(reloadPage).not.toHaveBeenCalled();
    });

    it('вызывает onUpdateLockChange(true) синхронно до первого await при requestUpdate()', async () => {
      const activeSw = createMockWorker('activated').worker;
      const waiting = createMockWorker('installed');
      const reg = {
        active: activeSw,
        waiting: waiting.worker,
      } as unknown as ServiceWorkerRegistration;
      const swEnv = createMockServiceWorkerContainer({
        controller: activeSw,
        registration: reg,
      });
      const wbEnv = createMockWorkboxEnv(async () => reg);
      const { cachesApi } = createMockCachesApi(true);
      const syncEnv = createMockSync();
      const onUpdateLockChange = vi.fn();
      const reloadPage = vi.fn();

      waiting.postMessage.mockImplementation(() => {
        swEnv.dispatchControllerChange();
      });

      const controller = new SwUpdateController({
        sync: syncEnv.sync,
        isLocallyBusy: () => false,
        onUpdateLockChange,
        reloadPage,
        serviceWorker: swEnv.container,
        createWorkbox: wbEnv.createWorkbox,
        cachesApi,
        pingWaitMs: 10,
        controllerChangeTimeoutMs: 40,
      });
      activeControllers.push(controller);

      controller.start();
      await flushAsync();

      const updatePromise = controller.requestUpdate();

      // Синхронная проверка ДО любого await!
      expect(onUpdateLockChange).toHaveBeenCalledTimes(1);
      expect(onUpdateLockChange).toHaveBeenCalledWith(true);
      expect(controller.getState().isUpdating).toBe(true);

      const ok = await updatePromise;
      expect(ok).toBe(true);
      expect(reloadPage).toHaveBeenCalledTimes(1);
    });

    it('немедленно отклоняет requestUpdate(), если isLocallyBusy() === true, без SKIP_WAITING и reloadPage()', async () => {
      const activeSw = createMockWorker('activated').worker;
      const waiting = createMockWorker('installed');
      const reg = {
        active: activeSw,
        waiting: waiting.worker,
      } as unknown as ServiceWorkerRegistration;
      const swEnv = createMockServiceWorkerContainer({
        controller: activeSw,
        registration: reg,
      });
      const wbEnv = createMockWorkboxEnv(async () => reg);
      const { cachesApi } = createMockCachesApi(true);
      const syncEnv = createMockSync();
      const onUpdateLockChange = vi.fn();
      const reloadPage = vi.fn();

      const controller = new SwUpdateController({
        sync: syncEnv.sync,
        isLocallyBusy: () => true,
        onUpdateLockChange,
        reloadPage,
        serviceWorker: swEnv.container,
        createWorkbox: wbEnv.createWorkbox,
        cachesApi,
        pingWaitMs: 10,
        controllerChangeTimeoutMs: 40,
      });
      activeControllers.push(controller);

      controller.start();
      await flushAsync();

      const ok = await controller.requestUpdate();

      expect(ok).toBe(false);
      expect(onUpdateLockChange).not.toHaveBeenCalled();
      expect(waiting.postMessage).not.toHaveBeenCalled();
      expect(reloadPage).not.toHaveBeenCalled();
      expect(controller.getState().isUpdating).toBe(false);
      expect(controller.getState().updateBlockedReason).toMatch(
        /Дождитесь завершения сохранения/i,
      );
    });

    it('при обычном обновлении отправляет SKIP_WAITING, дожидается controllerchange и однократно вызывает onBeforeReload и reloadPage', async () => {
      const activeSw = createMockWorker('activated').worker;
      const waiting = createMockWorker('installed');
      const reg = {
        active: activeSw,
        waiting: waiting.worker,
      } as unknown as ServiceWorkerRegistration;
      const swEnv = createMockServiceWorkerContainer({
        controller: activeSw,
        registration: reg,
      });
      const wbEnv = createMockWorkboxEnv(async () => reg);
      const { cachesApi } = createMockCachesApi(true);
      const syncEnv = createMockSync();
      const onBeforeReload = vi.fn();
      const reloadPage = vi.fn();
      const callOrder: string[] = [];

      onBeforeReload.mockImplementation(() => callOrder.push('onBeforeReload'));
      reloadPage.mockImplementation(() => callOrder.push('reloadPage'));
      waiting.postMessage.mockImplementation(() => {
        callOrder.push('SKIP_WAITING');
        setTimeout(() => {
          swEnv.dispatchControllerChange();
        }, 5);
      });

      const controller = new SwUpdateController({
        sync: syncEnv.sync,
        isLocallyBusy: () => false,
        onBeforeReload,
        reloadPage,
        serviceWorker: swEnv.container,
        createWorkbox: wbEnv.createWorkbox,
        cachesApi,
        pingWaitMs: 10,
        controllerChangeTimeoutMs: 100,
      });
      activeControllers.push(controller);

      controller.start();
      await flushAsync();

      const ok = await controller.requestUpdate();

      expect(ok).toBe(true);
      expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
      expect(onBeforeReload).toHaveBeenCalledTimes(1);
      expect(reloadPage).toHaveBeenCalledTimes(1);
      expect(callOrder).toEqual(['SKIP_WAITING', 'onBeforeReload', 'reloadPage']);
    });

    it('при таймауте без controllerchange не перезагружает страницу, снимает блокировку и позволяет продолжить работу', async () => {
      const activeSw = createMockWorker('activated').worker;
      const waiting = createMockWorker('installed');
      const reg = {
        active: activeSw,
        waiting: waiting.worker,
      } as unknown as ServiceWorkerRegistration;
      const swEnv = createMockServiceWorkerContainer({
        controller: activeSw,
        registration: reg,
      });
      const wbEnv = createMockWorkboxEnv(async () => reg);
      const { cachesApi } = createMockCachesApi(true);
      const syncEnv = createMockSync();
      const onUpdateLockChange = vi.fn();
      const onBeforeReload = vi.fn();
      const reloadPage = vi.fn();

      const controller = new SwUpdateController({
        sync: syncEnv.sync,
        isLocallyBusy: () => false,
        onUpdateLockChange,
        onBeforeReload,
        reloadPage,
        serviceWorker: swEnv.container,
        createWorkbox: wbEnv.createWorkbox,
        cachesApi,
        pingWaitMs: 10,
        controllerChangeTimeoutMs: 40,
      });
      activeControllers.push(controller);

      controller.start();
      await flushAsync();

      const ok = await controller.requestUpdate();

      expect(ok).toBe(false);
      expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
      expect(reloadPage).not.toHaveBeenCalled();
      expect(onBeforeReload).not.toHaveBeenCalled();
      expect(controller.getState().isUpdating).toBe(false);
      expect(controller.getState().updateBlockedReason).toMatch(
        /Не удалось завершить обновление вовремя/i,
      );
      expect(onUpdateLockChange.mock.calls).toEqual([[true], [false]]);

      // После таймаута пользователь может повторить обновление, и оно успешно завершится.
      waiting.postMessage.mockImplementation(() => {
        swEnv.dispatchControllerChange();
      });
      const retryOk = await controller.requestUpdate();
      expect(retryOk).toBe(true);
      expect(reloadPage).toHaveBeenCalledTimes(1);
    });

    it('блокирует обновление, если вторая вкладка отвечает busy: true на sw-update-ping', async () => {
      const activeSw = createMockWorker('activated').worker;
      const waiting = createMockWorker('installed');
      const reg = {
        active: activeSw,
        waiting: waiting.worker,
      } as unknown as ServiceWorkerRegistration;
      const swEnv = createMockServiceWorkerContainer({
        controller: activeSw,
        registration: reg,
      });
      const wbEnv = createMockWorkboxEnv(async () => reg);
      const { cachesApi } = createMockCachesApi(true);
      const syncEnv = createMockSync();
      const onUpdateLockChange = vi.fn();
      const reloadPage = vi.fn();

      syncEnv.setOnPost((event) => {
        if (event.type === 'sw-update-ping') {
          syncEnv.emitRemote({
            type: 'sw-update-pong',
            requestId: event.requestId,
            busy: true,
            tabId: 'second-tab-id',
          });
        }
      });

      const controller = new SwUpdateController({
        sync: syncEnv.sync,
        isLocallyBusy: () => false,
        onUpdateLockChange,
        reloadPage,
        serviceWorker: swEnv.container,
        createWorkbox: wbEnv.createWorkbox,
        cachesApi,
        pingWaitMs: 10,
        controllerChangeTimeoutMs: 40,
      });
      activeControllers.push(controller);

      controller.start();
      await flushAsync();

      const ok = await controller.requestUpdate();

      expect(ok).toBe(false);
      expect(waiting.postMessage).not.toHaveBeenCalled();
      expect(reloadPage).not.toHaveBeenCalled();
      expect(controller.getState().isUpdating).toBe(false);
      expect(controller.getState().updateBlockedReason).toMatch(
        /другой вкладке/i,
      );
      expect(onUpdateLockChange.mock.calls).toEqual([[true], [false]]);
    });

    it('блокирует обновление, если другая вкладка держит shared Web Lock geoproof:client, и восстанавливает собственный shared lock', async () => {
      const activeSw = createMockWorker('activated').worker;
      const waiting = createMockWorker('installed');
      const reg = {
        active: activeSw,
        waiting: waiting.worker,
      } as unknown as ServiceWorkerRegistration;
      const swEnv = createMockServiceWorkerContainer({
        controller: activeSw,
        registration: reg,
      });
      const wbEnv = createMockWorkboxEnv(async () => reg);
      const { cachesApi } = createMockCachesApi(true);
      const syncEnv = createMockSync();
      const onUpdateLockChange = vi.fn();
      const reloadPage = vi.fn();

      const releaseOtherTabLock = mockLocks.holdExternalShared(LOCK_NAMES.CLIENT);

      const controller = new SwUpdateController({
        sync: syncEnv.sync,
        isLocallyBusy: () => false,
        onUpdateLockChange,
        reloadPage,
        serviceWorker: swEnv.container,
        createWorkbox: wbEnv.createWorkbox,
        cachesApi,
        pingWaitMs: 10,
        controllerChangeTimeoutMs: 40,
      });
      activeControllers.push(controller);

      controller.start();
      await flushAsync();
      expect(mockLocks.getSharedCount(LOCK_NAMES.CLIENT)).toBe(2);

      const ok = await controller.requestUpdate();
      await flushAsync();

      expect(ok).toBe(false);
      expect(waiting.postMessage).not.toHaveBeenCalled();
      expect(reloadPage).not.toHaveBeenCalled();
      expect(controller.getState().isUpdating).toBe(false);
      expect(controller.getState().updateBlockedReason).toMatch(
        /Закройте остальные вкладки/i,
      );
      expect(onUpdateLockChange.mock.calls).toEqual([[true], [false]]);
      // Собственный shared lock контроллера восстановлен (external + этот контроллер = 2).
      expect(mockLocks.getSharedCount(LOCK_NAMES.CLIENT)).toBe(2);

      releaseOtherTabLock();
    });

    it('безопасно блокирует принудительный SKIP_WAITING при отсутствии Web Locks API и снимает блокировку съёмки', async () => {
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        writable: true,
        value: undefined,
      });

      const activeSw = createMockWorker('activated').worker;
      const waiting = createMockWorker('installed');
      const reg = {
        active: activeSw,
        waiting: waiting.worker,
      } as unknown as ServiceWorkerRegistration;
      const swEnv = createMockServiceWorkerContainer({
        controller: activeSw,
        registration: reg,
      });
      const wbEnv = createMockWorkboxEnv(async () => reg);
      const { cachesApi } = createMockCachesApi(true);
      const syncEnv = createMockSync();
      const onUpdateLockChange = vi.fn();
      const reloadPage = vi.fn();

      const controller = new SwUpdateController({
        sync: syncEnv.sync,
        isLocallyBusy: () => false,
        onUpdateLockChange,
        reloadPage,
        serviceWorker: swEnv.container,
        createWorkbox: wbEnv.createWorkbox,
        cachesApi,
        pingWaitMs: 10,
        controllerChangeTimeoutMs: 40,
      });
      activeControllers.push(controller);

      controller.start();
      await flushAsync();

      const ok = await controller.requestUpdate();

      expect(ok).toBe(false);
      expect(waiting.postMessage).not.toHaveBeenCalled();
      expect(reloadPage).not.toHaveBeenCalled();
      expect(controller.getState().isUpdating).toBe(false);
      expect(controller.getState().updateBlockedReason).toMatch(
        /Закройте остальные окна/i,
      );
      expect(onUpdateLockChange.mock.calls).toEqual([[true], [false]]);
    });
  });

  describe('Дефект 7: точное определение готовности офлайн-оболочки', () => {
    it('первая установка: стартует в pending и переходит в ready после activated с заполненным precache', async () => {
      const reg: { active: ServiceWorker | null; waiting: ServiceWorker | null } = {
        active: null,
        waiting: null,
      };
      const swEnv = createMockServiceWorkerContainer({
        controller: null,
        registration: reg as unknown as ServiceWorkerRegistration,
      });
      const wbEnv = createMockWorkboxEnv(
        async () => reg as unknown as ServiceWorkerRegistration,
      );
      const { cachesApi, setCached } = createMockCachesApi(false);
      const syncEnv = createMockSync();

      const controller = new SwUpdateController({
        sync: syncEnv.sync,
        isLocallyBusy: () => false,
        serviceWorker: swEnv.container,
        createWorkbox: wbEnv.createWorkbox,
        cachesApi,
      });
      activeControllers.push(controller);

      controller.start();
      await flushAsync();

      expect(controller.getState().offlineReady).toBe(false);
      expect(controller.getState().offlineStatus).toBe('pending');

      // SW активируется и заполняет precache.
      reg.active = createMockWorker('activated').worker;
      setCached(true);
      wbEnv.emit('activated', { isUpdate: false });
      await flushAsync();

      expect(controller.getState().offlineReady).toBe(true);
      expect(controller.getState().offlineStatus).toBe('ready');
      expect(controller.getState().registerError).toBeNull();
    });

    it('повторный запуск с активным controller и кэшированной оболочкой сразу становится ready без события installed', async () => {
      const activeSw = createMockWorker('activated').worker;
      const reg = { active: activeSw, waiting: null } as unknown as ServiceWorkerRegistration;
      const swEnv = createMockServiceWorkerContainer({
        controller: activeSw,
        registration: reg,
      });
      const wbEnv = createMockWorkboxEnv(async () => reg);
      const { cachesApi } = createMockCachesApi(true);
      const syncEnv = createMockSync();

      const controller = new SwUpdateController({
        sync: syncEnv.sync,
        isLocallyBusy: () => false,
        serviceWorker: swEnv.container,
        createWorkbox: wbEnv.createWorkbox,
        cachesApi,
      });
      activeControllers.push(controller);

      controller.start();
      await flushAsync();

      expect(controller.getState().offlineReady).toBe(true);
      expect(controller.getState().offlineStatus).toBe('ready');
      expect(controller.getState().registerError).toBeNull();
    });

    it('холодный запуск офлайн (активный controller, wb.register() падает) остаётся ready', async () => {
      const activeSw = createMockWorker('activated').worker;
      const reg = { active: activeSw, waiting: null } as unknown as ServiceWorkerRegistration;
      const swEnv = createMockServiceWorkerContainer({
        controller: activeSw,
        registration: reg,
      });
      const wbEnv = createMockWorkboxEnv(async () => {
        throw new TypeError('Failed to fetch /sw.js');
      });
      const { cachesApi } = createMockCachesApi(true);
      const syncEnv = createMockSync();

      const controller = new SwUpdateController({
        sync: syncEnv.sync,
        isLocallyBusy: () => false,
        serviceWorker: swEnv.container,
        createWorkbox: wbEnv.createWorkbox,
        cachesApi,
      });
      activeControllers.push(controller);

      controller.start();
      await flushAsync();

      expect(controller.getState().offlineReady).toBe(true);
      expect(controller.getState().offlineStatus).toBe('ready');
      expect(controller.getState().registerError).toBeNull();
    });

    it('ошибка регистрации без активного SW/controller переводит статус в error с текстом registerError', async () => {
      const swEnv = createMockServiceWorkerContainer({
        controller: null,
        registration: undefined,
      });
      const wbEnv = createMockWorkboxEnv(async () => {
        throw new Error('Failed to register SW');
      });
      const { cachesApi } = createMockCachesApi(false);
      const syncEnv = createMockSync();

      const controller = new SwUpdateController({
        sync: syncEnv.sync,
        isLocallyBusy: () => false,
        serviceWorker: swEnv.container,
        createWorkbox: wbEnv.createWorkbox,
        cachesApi,
      });
      activeControllers.push(controller);

      controller.start();
      await flushAsync();

      expect(controller.getState().offlineReady).toBe(false);
      expect(controller.getState().offlineStatus).toBe('error');
      expect(controller.getState().registerError).toBe('Failed to register SW');
    });

    it('при ожидающем обновлении на активном SW с кэшем сохраняет offlineStatus === ready и needRefresh === true', async () => {
      const activeSw = createMockWorker('activated').worker;
      const waitingSw = createMockWorker('installed').worker;
      const reg = {
        active: activeSw,
        waiting: waitingSw,
      } as unknown as ServiceWorkerRegistration;
      const swEnv = createMockServiceWorkerContainer({
        controller: activeSw,
        registration: reg,
      });
      const wbEnv = createMockWorkboxEnv(async () => reg);
      const { cachesApi } = createMockCachesApi(true);
      const syncEnv = createMockSync();

      const controller = new SwUpdateController({
        sync: syncEnv.sync,
        isLocallyBusy: () => false,
        serviceWorker: swEnv.container,
        createWorkbox: wbEnv.createWorkbox,
        cachesApi,
      });
      activeControllers.push(controller);

      controller.start();
      await flushAsync();

      expect(controller.getState().offlineReady).toBe(true);
      expect(controller.getState().offlineStatus).toBe('ready');
      expect(controller.getState().needRefresh).toBe(true);
    });

    it('при отсутствии поддержки Service Worker устанавливает offlineStatus === unsupported', async () => {
      delete (navigator as unknown as Record<string, unknown>).serviceWorker;
      const syncEnv = createMockSync();

      const controller = new SwUpdateController({
        sync: syncEnv.sync,
        isLocallyBusy: () => false,
      });
      activeControllers.push(controller);

      controller.start();
      await flushAsync();

      expect(controller.getState().offlineReady).toBe(false);
      expect(controller.getState().offlineStatus).toBe('unsupported');
      expect(controller.getState().registerError).toBeNull();
    });
  });

  describe('Раунд 2 · Дефект 2: отказ Web Locks (SecurityError) в SwUpdateController', () => {
    it('при SecurityError для всех имён acquireSharedClientLock не зацикливается, а requestUpdate безопасно снимает блокировку без SKIP_WAITING и reload', async () => {
      const attemptsByName = new Map<string, number>();
      const rejectingLocks = {
        request: vi.fn((name: string) => {
          attemptsByName.set(name, (attemptsByName.get(name) ?? 0) + 1);
          return Promise.reject(
            new DOMException('Web Locks unavailable', 'SecurityError'),
          );
        }),
      } as unknown as LockManager;

      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        writable: true,
        value: rejectingLocks,
      });

      const activeSw = createMockWorker('activated').worker;
      const waiting = createMockWorker('installed');
      const reg = {
        active: activeSw,
        waiting: waiting.worker,
      } as unknown as ServiceWorkerRegistration;
      const swEnv = createMockServiceWorkerContainer({
        controller: activeSw,
        registration: reg,
      });
      const wbEnv = createMockWorkboxEnv(async () => reg);
      const { cachesApi } = createMockCachesApi(true);
      const syncEnv = createMockSync();
      const onUpdateLockChange = vi.fn();
      const reloadPage = vi.fn();

      const controller = new SwUpdateController({
        sync: syncEnv.sync,
        isLocallyBusy: () => false,
        onUpdateLockChange,
        reloadPage,
        serviceWorker: swEnv.container,
        createWorkbox: wbEnv.createWorkbox,
        cachesApi,
        pingWaitMs: 10,
        controllerChangeTimeoutMs: 40,
      });
      activeControllers.push(controller);

      controller.start();
      await flushAsync();
      await new Promise<void>((resolve) => setTimeout(resolve, 20));

      // acquireSharedClientLock делает ровно 1 попытку и не зацикливается.
      expect(attemptsByName.get(LOCK_NAMES.CLIENT)).toBe(1);

      const ok = await controller.requestUpdate();
      await flushAsync();
      await new Promise<void>((resolve) => setTimeout(resolve, 20));

      expect(ok).toBe(false);
      // 1 попытка shared при start() + 1 попытка exclusive при requestUpdate(), без повторного захвата!
      expect(attemptsByName.get(LOCK_NAMES.CLIENT)).toBe(2);
      expect(waiting.postMessage).not.toHaveBeenCalled();
      expect(reloadPage).not.toHaveBeenCalled();
      expect(onUpdateLockChange.mock.calls).toEqual([[true], [false]]);
      expect(controller.getState().isUpdating).toBe(false);
      expect(controller.getState().updateBlockedReason).toMatch(
        /блокировки браузера недоступны/i,
      );
    });
  });

  describe('Раунд 2 · Дефект 3: полнота офлайн-оболочки и восстановление кеша', () => {
    const HTML_V1 =
      '<!doctype html><html><head><link rel="stylesheet" href="/assets/index-v1.css"><script type="module" src="/assets/index-v1.js"></script></head><body><div id="root"></div></body></html>';
    const SW_V1_SCRIPT =
      'self.__WB_MANIFEST=precacheAndRoute([{url:"index.html",revision:"rev-v1"},{url:"assets/index-v1.js",revision:null},{url:"assets/index-v1.css",revision:null}]);';
    const SW_V2_SCRIPT =
      'self.__WB_MANIFEST=precacheAndRoute([{url:"index.html",revision:"rev-v2"},{url:"assets/index-v2.js",revision:null},{url:"assets/index-v2.css",revision:null}]);';

    function setupShellEnv(options?: {
      docScripts?: string[];
      docStylesheets?: string[];
      isOnline?: () => boolean;
      isLocallyBusy?: () => boolean;
      fetchFn?: typeof fetch;
      updateReg?: () => Promise<void>;
    }) {
      const origin = window.location.origin;
      const cacheEnv = createRealisticCacheStorage(origin);
      cacheEnv.setEntry(
        '/index.html?__WB_REVISION__=rev-v1',
        HTML_V1,
        'text/html; charset=utf-8',
      );
      cacheEnv.setEntry(
        '/assets/index-v1.js',
        'console.log("v1");',
        'application/javascript; charset=utf-8',
      );
      cacheEnv.setEntry(
        '/assets/index-v1.css',
        'body { margin: 0; }',
        'text/css; charset=utf-8',
      );

      const activeSw = createMockWorker('activated').worker;
      const reg = {
        active: activeSw,
        waiting: null as ServiceWorker | null,
        update: vi.fn(options?.updateReg ?? (async () => undefined)),
      } as unknown as ServiceWorkerRegistration;

      const swEnv = createMockServiceWorkerContainer({
        controller: activeSw,
        registration: reg,
      });
      const wbEnv = createMockWorkboxEnv(async () => reg);
      const syncEnv = createMockSync();

      const controller = new SwUpdateController({
        sync: syncEnv.sync,
        isLocallyBusy: options?.isLocallyBusy ?? (() => false),
        serviceWorker: swEnv.container,
        createWorkbox: wbEnv.createWorkbox,
        cachesApi: cacheEnv.cachesApi,
        getDocumentAssets: () => ({
          scripts: options?.docScripts ?? ['/assets/index-v1.js'],
          stylesheets: options?.docStylesheets ?? ['/assets/index-v1.css'],
        }),
        fetchFn: options?.fetchFn,
        isOnline: options?.isOnline ?? (() => true),
      });
      activeControllers.push(controller);

      return { origin, cacheEnv, swEnv, reg, controller };
    }

    it('полный кеш одной версии (HTML + JS + CSS с корректными MIME) даёт offlineStatus: ready и offlineReady: true', async () => {
      const { controller } = setupShellEnv();

      controller.start();
      await flushAsync();

      expect(controller.getState().offlineStatus).toBe('ready');
      expect(controller.getState().offlineReady).toBe(true);
      expect(controller.getState().missingShellResources).toEqual([]);
      expect(controller.getState().offlineCacheWarning).toBeNull();
    });

    it('удаление основного JS (/assets/index-v1.js) переводит статус в incomplete после controllerchange и visibilitychange (visible)', async () => {
      const { cacheEnv, swEnv, controller } = setupShellEnv();

      controller.start();
      await flushAsync();
      expect(controller.getState().offlineStatus).toBe('ready');

      // Удаляем основной JS из Cache Storage, оставляя HTML и CSS.
      expect(cacheEnv.deletePath('/assets/index-v1.js')).toBe(true);

      // Проверка по controllerchange.
      swEnv.dispatchControllerChange();
      await flushAsync();

      expect(controller.getState().offlineStatus).toBe('incomplete');
      expect(controller.getState().offlineReady).toBe(false);
      expect(controller.getState().missingShellResources).toContain(
        '/assets/index-v1.js',
      );
      expect(controller.getState().offlineCacheWarning).toBeTruthy();

      // Возвращаем JS и затем снова удаляем, чтобы проверить срабатывание по visibilitychange: visible.
      cacheEnv.setEntry(
        '/assets/index-v1.js',
        'console.log("v1");',
        'application/javascript',
      );
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
      await flushAsync();
      expect(controller.getState().offlineStatus).toBe('ready');

      cacheEnv.deletePath('/assets/index-v1.js');
      document.dispatchEvent(new Event('visibilitychange'));
      await flushAsync();

      expect(controller.getState().offlineStatus).toBe('incomplete');
      expect(controller.getState().offlineReady).toBe(false);
      expect(controller.getState().missingShellResources).toContain(
        '/assets/index-v1.js',
      );
      expect(controller.getState().offlineCacheWarning).toBeTruthy();
    });

    it('удаление /index.html (при наличии JS и CSS) переводит статус в incomplete с /index.html в missingShellResources', async () => {
      const { cacheEnv, swEnv, controller } = setupShellEnv();

      controller.start();
      await flushAsync();
      expect(controller.getState().offlineStatus).toBe('ready');

      expect(cacheEnv.deletePath('/index.html')).toBe(true);
      swEnv.dispatchControllerChange();
      await flushAsync();

      expect(controller.getState().offlineStatus).toBe('incomplete');
      expect(controller.getState().offlineReady).toBe(false);
      expect(controller.getState().missingShellResources).toContain(
        '/index.html',
      );
      expect(controller.getState().offlineCacheWarning).toBeTruthy();
    });

    it('удаление /assets/index-v1.css (при наличии HTML и JS) переводит статус в incomplete с /assets/index-v1.css в missingShellResources', async () => {
      const { cacheEnv, swEnv, controller } = setupShellEnv();

      controller.start();
      await flushAsync();
      expect(controller.getState().offlineStatus).toBe('ready');

      expect(cacheEnv.deletePath('/assets/index-v1.css')).toBe(true);
      swEnv.dispatchControllerChange();
      await flushAsync();

      expect(controller.getState().offlineStatus).toBe('incomplete');
      expect(controller.getState().offlineReady).toBe(false);
      expect(controller.getState().missingShellResources).toContain(
        '/assets/index-v1.css',
      );
      expect(controller.getState().offlineCacheWarning).toBeTruthy();
    });

    it('ресурсы другой версии в кеше (документ v2, в кеше только v1) переводят статус в incomplete с предупреждением о другой версии', async () => {
      const { controller } = setupShellEnv({
        docScripts: ['/assets/index-v2.js'],
        docStylesheets: ['/assets/index-v2.css'],
      });

      controller.start();
      await flushAsync();

      expect(controller.getState().offlineStatus).toBe('incomplete');
      expect(controller.getState().offlineReady).toBe(false);
      expect(controller.getState().offlineCacheWarning).toMatch(
        /другой версии/i,
      );
    });

    it('repairOfflineCache() восстанавливает отсутствующие HTML, JS и CSS по точным ключам Workbox из /sw.js и возвращает offlineStatus: ready', async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const raw =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.pathname
              : input.url;
        if (raw.endsWith('/sw.js')) {
          return new Response(SW_V1_SCRIPT, {
            status: 200,
            headers: { 'content-type': 'application/javascript' },
          });
        }
        if (raw.endsWith('/index.html')) {
          return new Response(HTML_V1, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (raw.endsWith('/assets/index-v1.js')) {
          return new Response('console.log("restored-v1");', {
            status: 200,
            headers: { 'content-type': 'application/javascript' },
          });
        }
        if (raw.endsWith('/assets/index-v1.css')) {
          return new Response('body { color: #fff; }', {
            status: 200,
            headers: { 'content-type': 'text/css' },
          });
        }
        return new Response('Not found', { status: 404 });
      }) as unknown as typeof fetch;

      const { origin, cacheEnv, swEnv, controller } = setupShellEnv({
        fetchFn: fetchMock,
      });

      controller.start();
      await flushAsync();
      expect(controller.getState().offlineStatus).toBe('ready');

      // Удаляем все обязательные ресурсы оболочки: HTML, JS и CSS.
      cacheEnv.deletePath('/index.html');
      cacheEnv.deletePath('/assets/index-v1.js');
      cacheEnv.deletePath('/assets/index-v1.css');
      swEnv.dispatchControllerChange();
      await flushAsync();
      expect(controller.getState().offlineStatus).toBe('incomplete');

      const repaired = await controller.repairOfflineCache();
      expect(repaired).toBe(true);

      const keys = cacheEnv.getKeys();
      expect(keys).toContain(`${origin}/index.html?__WB_REVISION__=rev-v1`);
      expect(keys).toContain(`${origin}/assets/index-v1.js`);
      expect(keys).toContain(`${origin}/assets/index-v1.css`);

      expect(controller.getState().offlineStatus).toBe('ready');
      expect(controller.getState().offlineReady).toBe(true);
      expect(controller.getState().isRepairingCache).toBe(false);
      expect(controller.getState().missingShellResources).toEqual([]);
      expect(controller.getState().offlineCacheWarning).toBeNull();
    });

    it('repairOfflineCache() отказывает при isLocallyBusy() === true и в офлайне, а при /sw.js новой версии переводит в needRefresh: true', async () => {
      let busy = true;
      let online = true;
      const waitingV2 = createMockWorker('installed').worker;
      let attachWaitingOnUpdate = false;

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const raw =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.pathname
              : input.url;
        if (raw.endsWith('/sw.js')) {
          return new Response(SW_V2_SCRIPT, {
            status: 200,
            headers: { 'content-type': 'application/javascript' },
          });
        }
        return new Response('Not found', { status: 404 });
      }) as unknown as typeof fetch;

      let regRef: { waiting: ServiceWorker | null } | null = null;
      const { cacheEnv, swEnv, reg, controller } = setupShellEnv({
        isLocallyBusy: () => busy,
        isOnline: () => online,
        fetchFn: fetchMock,
        updateReg: async () => {
          if (attachWaitingOnUpdate && regRef) {
            regRef.waiting = waitingV2;
          }
        },
      });
      regRef = reg as unknown as { waiting: ServiceWorker | null };

      controller.start();
      await flushAsync();

      cacheEnv.deletePath('/assets/index-v1.js');
      swEnv.dispatchControllerChange();
      await flushAsync();
      expect(controller.getState().offlineStatus).toBe('incomplete');

      // 1. Занятой пайплайн — восстановление отклоняется без сетевых запросов.
      const busyRes = await controller.repairOfflineCache();
      expect(busyRes).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(controller.getState().offlineCacheWarning).toMatch(
        /Дождитесь завершения сохранения/i,
      );

      // 2. Офлайн — восстановление отклоняется без сетевых запросов.
      busy = false;
      online = false;
      const offlineRes = await controller.repairOfflineCache();
      expect(offlineRes).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(controller.getState().offlineCacheWarning).toMatch(
        /подключение к сети/i,
      );

      // 3. Онлайн, но /sw.js на сервере принадлежит новой версии v2 — переводит в needRefresh: true.
      online = true;
      attachWaitingOnUpdate = true;
      const mismatchRes = await controller.repairOfflineCache();
      expect(mismatchRes).toBe(false);
      expect(controller.getState().isRepairingCache).toBe(false);
      expect(controller.getState().needRefresh).toBe(true);
      expect(controller.getState().offlineStatus).toBe('incomplete');
      expect(controller.getState().offlineCacheWarning).toMatch(
        /другая версия|отсутствуют обязательные файлы/i,
      );
    });
  });
});
