import { Workbox } from 'workbox-window';
import { LOCK_NAMES } from '../config/constants';
import {
  type CrossTabSync,
  getTabId,
  hasWebLocks,
  type SyncEvent,
} from '../storage/locks';
import type { SwUpdateState } from '../types/geoproof';

export type WorkboxLifecycleEventType =
  | 'installed'
  | 'waiting'
  | 'activated'
  | 'controlling'
  | 'redundant';

export interface WorkboxLifecycleEventLike {
  isUpdate?: boolean;
  wasWaitingBeforeRegister?: boolean;
}

export interface WorkboxLike {
  addEventListener(
    type: WorkboxLifecycleEventType,
    listener: (event: WorkboxLifecycleEventLike) => void,
  ): void;
  removeEventListener?(
    type: WorkboxLifecycleEventType,
    listener: (event: WorkboxLifecycleEventLike) => void,
  ): void;
  register(options?: {
    immediate?: boolean;
  }): Promise<ServiceWorkerRegistration | undefined>;
}

export interface LaunchAssets {
  scripts: string[];
  stylesheets: string[];
  all: string[];
}

export interface OfflineShellInspection {
  complete: boolean;
  missing: string[];
  reason: string | null;
}

export interface PrecacheManifestEntry {
  url: string;
  pathname: string;
  revision: string | null;
}

export interface SwUpdateControllerDeps {
  sync: CrossTabSync;
  isLocallyBusy: () => boolean;
  onBeforeReload?: () => void;
  onUpdateLockChange?: (updating: boolean) => void;
  reloadPage?: () => void;
  pingWaitMs?: number;
  controllerChangeTimeoutMs?: number;
  serviceWorker?: ServiceWorkerContainer;
  createWorkbox?: (scriptUrl: string, opts: { scope: string }) => WorkboxLike;
  cachesApi?: CacheStorage;
  getDocumentAssets?: () => { scripts: string[]; stylesheets: string[] };
  fetchFn?: typeof fetch;
  isOnline?: () => boolean;
}

interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: string[];
  readonly userChoice: Promise<{
    outcome: 'accepted' | 'dismissed';
    platform: string;
  }>;
  prompt(): Promise<void>;
}

const SW_SCRIPT_URL = '/sw.js';
const SW_SCOPE = '/';
const PING_WAIT_MS = 250;
const CONTROLLER_CHANGE_TIMEOUT_MS = 5_000;

function createRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `upd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function defaultCreateWorkbox(
  scriptUrl: string,
  opts: { scope: string },
): WorkboxLike {
  const wb = new Workbox(scriptUrl, opts);
  return {
    addEventListener: (type, listener) => {
      wb.addEventListener(type, listener);
    },
    removeEventListener: (type, listener) => {
      wb.removeEventListener(type, listener);
    },
    register: (options) => wb.register(options),
  };
}

function describeRegisterError(err: unknown): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return 'Не удалось зарегистрировать сервис-воркер.';
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

function normalizeSameOriginAssetPath(
  rawUrl: string | null | undefined,
  origin: string,
): string | null {
  if (!rawUrl) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (
    trimmed.length === 0 ||
    /^(?:data|blob|javascript|mailto|tel):/i.test(trimmed)
  ) {
    return null;
  }
  try {
    const base = origin.endsWith('/') ? origin : `${origin}/`;
    const baseOrigin = new URL(base).origin;
    const parsed = new URL(trimmed, base);
    if (parsed.origin !== baseOrigin) {
      return null;
    }
    return parsed.pathname;
  } catch {
    return null;
  }
}

function getHtmlAttribute(attrs: string, name: string): string | null {
  const pattern = new RegExp(
    `(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` +
      '`' +
      `]+))`,
    'i',
  );
  const match = pattern.exec(attrs);
  if (!match) {
    return null;
  }
  return match[1] ?? match[2] ?? match[3] ?? null;
}

export function extractLaunchAssetsFromHtml(
  html: string,
  origin: string,
): LaunchAssets {
  const cleaned = html.replace(/<!--[\s\S]*?-->/g, '');
  const scripts: string[] = [];
  const stylesheets: string[] = [];

  const scriptTagRegex = /<script\b([^>]*)>/gi;
  let scriptMatch: RegExpExecArray | null = scriptTagRegex.exec(cleaned);
  while (scriptMatch !== null) {
    const src = getHtmlAttribute(scriptMatch[1], 'src');
    const normalized = normalizeSameOriginAssetPath(src, origin);
    if (normalized) {
      scripts.push(normalized);
    }
    scriptMatch = scriptTagRegex.exec(cleaned);
  }

  const linkTagRegex = /<link\b([^>]*)>/gi;
  let linkMatch: RegExpExecArray | null = linkTagRegex.exec(cleaned);
  while (linkMatch !== null) {
    const attrs = linkMatch[1];
    const rel = getHtmlAttribute(attrs, 'rel');
    const href = getHtmlAttribute(attrs, 'href');
    if (rel && href) {
      const relTokens = rel.toLowerCase().split(/\s+/).filter(Boolean);
      const normalized = normalizeSameOriginAssetPath(href, origin);
      if (normalized) {
        if (relTokens.includes('stylesheet')) {
          stylesheets.push(normalized);
        } else if (relTokens.includes('modulepreload')) {
          scripts.push(normalized);
        }
      }
    }
    linkMatch = linkTagRegex.exec(cleaned);
  }

  const uniqueScripts = dedupeStrings(scripts);
  const uniqueStylesheets = dedupeStrings(stylesheets);
  const all = dedupeStrings([...uniqueScripts, ...uniqueStylesheets]);

  return {
    scripts: uniqueScripts,
    stylesheets: uniqueStylesheets,
    all,
  };
}

export function parseWorkboxPrecacheManifest(
  swText: string,
  origin: string,
): PrecacheManifestEntry[] {
  const entries: PrecacheManifestEntry[] = [];
  const seen = new Set<string>();
  const entryRegex =
    /\{\s*(?:["']?url["']?\s*:\s*["']([^"']+)["']\s*,\s*["']?revision["']?\s*:\s*(?:null|["']([^"']+)["'])|["']?revision["']?\s*:\s*(?:null|["']([^"']+)["'])\s*,\s*["']?url["']?\s*:\s*["']([^"']+)["'])\s*\}/g;

  let match: RegExpExecArray | null = entryRegex.exec(swText);
  while (match !== null) {
    const rawUrl = match[1] ?? match[4];
    const revision = match[2] ?? match[3] ?? null;
    const pathname = normalizeSameOriginAssetPath(rawUrl, origin);
    if (pathname && !seen.has(pathname)) {
      seen.add(pathname);
      entries.push({
        url: rawUrl,
        pathname,
        revision,
      });
    }
    match = entryRegex.exec(swText);
  }

  return entries;
}

function buildWorkboxCacheKey(
  pathname: string,
  revision: string | null,
  origin: string,
): string {
  const base = origin.endsWith('/') ? origin : `${origin}/`;
  const url = new URL(pathname, base);
  if (revision !== null) {
    url.searchParams.set('__WB_REVISION__', revision);
  }
  return url.href;
}

function isValidCachedAssetResponse(
  assetPath: string,
  response: Response | undefined,
): boolean {
  if (!response || !response.ok) {
    return false;
  }
  const contentType =
    response.headers && typeof response.headers.get === 'function'
      ? (response.headers.get('content-type') ?? '').toLowerCase()
      : '';
  const lowerPath = assetPath.toLowerCase();
  if (
    (lowerPath.endsWith('.js') || lowerPath.endsWith('.mjs')) &&
    contentType.includes('text/html')
  ) {
    return false;
  }
  if (lowerPath.endsWith('.css') && contentType.includes('text/html')) {
    return false;
  }
  return true;
}

function isEssentialPrecachePath(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return (
    lower === '/index.html' ||
    lower === '/manifest.webmanifest' ||
    (lower.startsWith('/assets/') &&
      (lower.endsWith('.js') ||
        lower.endsWith('.mjs') ||
        lower.endsWith('.css')))
  );
}

export class SwUpdateController {
  private readonly deps: SwUpdateControllerDeps;
  private readonly listeners = new Set<(state: SwUpdateState) => void>();

  private state: SwUpdateState = {
    offlineReady: false,
    offlineStatus: 'checking',
    registerError: null,
    offlineCacheWarning: null,
    missingShellResources: [],
    isRepairingCache: false,
    needRefresh: false,
    isUpdating: false,
    updateBlockedReason: null,
    canPromptInstall: false,
  };

  private started = false;
  private disposed = false;

  private currentRegistration: ServiceWorkerRegistration | undefined = undefined;
  private registrationFailed = false;
  private dismissedWaitingSw: ServiceWorker | null = null;
  private readinessCheckSeq = 0;

  private deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
  private unsubscribeSync: (() => void) | null = null;
  private workboxCleanups: Array<() => void> = [];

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

  private readonly onContainerControllerChange = (): void => {
    if (!this.disposed) {
      // Никогда не перезагружаем окно автоматически на controllerchange — только обновляем статус.
      void this.refreshOfflineReadiness();
    }
  };

  private readonly onOnline = (): void => {
    if (!this.disposed) {
      void this.refreshOfflineReadiness();
    }
  };

  private readonly onVisibilityChange = (): void => {
    if (
      !this.disposed &&
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible'
    ) {
      void this.refreshOfflineReadiness();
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
          busy: this.deps.isLocallyBusy() || this.state.isUpdating,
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

    const swContainer = this.getServiceWorkerContainer();
    if (!swContainer) {
      this.updateState({
        offlineReady: false,
        offlineStatus: 'unsupported',
        registerError: null,
        offlineCacheWarning: null,
        missingShellResources: [],
      });
      return;
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.onOnline);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }

    if (typeof swContainer.addEventListener === 'function') {
      swContainer.addEventListener(
        'controllerchange',
        this.onContainerControllerChange,
      );
    }

    // Немедленно проверяем фактическую готовность активного SW и полноту кэша оболочки.
    void this.refreshOfflineReadiness();

    const createWb = this.deps.createWorkbox ?? defaultCreateWorkbox;
    let wb: WorkboxLike;
    try {
      wb = createWb(SW_SCRIPT_URL, { scope: SW_SCOPE });
    } catch (err: unknown) {
      this.handleRegisterFailure(err);
      return;
    }

    const addWbListener = (
      type: WorkboxLifecycleEventType,
      listener: (event: WorkboxLifecycleEventLike) => void,
    ): void => {
      wb.addEventListener(type, listener);
      if (typeof wb.removeEventListener === 'function') {
        this.workboxCleanups.push(() => {
          wb.removeEventListener?.(type, listener);
        });
      }
    };

    // Важно: ни один обработчик событий Workbox не вызывает reload!
    addWbListener('waiting', () => {
      if (this.disposed) {
        return;
      }
      this.dismissedWaitingSw = null;
      this.updateState({
        needRefresh: true,
        updateBlockedReason: null,
      });
      void this.refreshOfflineReadiness();
    });

    addWbListener('installed', (event) => {
      if (this.disposed) {
        return;
      }
      if (event.isUpdate) {
        this.dismissedWaitingSw = null;
        this.updateState({
          needRefresh: true,
          updateBlockedReason: null,
        });
      }
      void this.refreshOfflineReadiness();
    });

    addWbListener('activated', () => {
      if (!this.disposed) {
        void this.refreshOfflineReadiness();
      }
    });

    addWbListener('controlling', () => {
      if (!this.disposed) {
        void this.refreshOfflineReadiness();
      }
    });

    addWbListener('redundant', () => {
      if (!this.disposed) {
        void this.refreshOfflineReadiness();
      }
    });

    void wb
      .register({ immediate: true })
      .then((registration) => {
        if (this.disposed) {
          return;
        }
        this.registrationFailed = false;
        if (registration) {
          this.currentRegistration = registration;
        }
        void this.refreshOfflineReadiness(registration);
      })
      .catch((err: unknown) => {
        if (this.disposed) {
          return;
        }
        this.handleRegisterFailure(err);
      });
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
    this.dismissedWaitingSw = this.currentRegistration?.waiting ?? null;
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

    // Синхронно блокируем приём новых кадров ДО первой асинхронной операции обновления.
    this.deps.onUpdateLockChange?.(true);
    this.updateState({
      isUpdating: true,
      updateBlockedReason: null,
    });

    const unlockAndAbort = (
      patch: Partial<SwUpdateState>,
      options?: { skipReacquireLock?: boolean },
    ): false => {
      if (!this.disposed) {
        if (!options?.skipReacquireLock) {
          this.acquireSharedClientLock();
        }
        this.deps.onUpdateLockChange?.(false);
        this.updateState({
          isUpdating: false,
          ...patch,
        });
      }
      return false;
    };

    // Шаг 1: опрос других вкладок через BroadcastChannel.
    const otherTabBusy = await this.pingOtherTabsForBusy();
    if (this.disposed) {
      this.deps.onUpdateLockChange?.(false);
      return false;
    }

    if (otherTabBusy) {
      return unlockAndAbort({
        updateBlockedReason:
          'В другой вкладке GeoProof сейчас сохраняются снимки. Дождитесь завершения и повторите.',
      });
    }

    // Шаг 2: без Web Locks состояние других окон неизвестно — не форсируем SKIP_WAITING.
    if (!hasWebLocks()) {
      return unlockAndAbort({
        updateBlockedReason:
          'Закройте остальные окна GeoProof и откройте приложение снова для безопасного обновления.',
      });
    }

    // Шаг 3: освобождаем собственную shared-блокировку и пробуем взять exclusive.
    await this.releaseSharedClientLock();
    if (this.disposed) {
      this.deps.onUpdateLockChange?.(false);
      return false;
    }

    let exclusiveAcquired = false;
    let lockError = false;
    let blockedByLocalBusy = false;
    let reloading = false;
    let noWaitingSw = false;
    let timedOut = false;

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

          const swContainer = this.getServiceWorkerContainer();
          const registration =
            swContainer && typeof swContainer.getRegistration === 'function'
              ? await swContainer.getRegistration().catch(() => undefined)
              : undefined;
          if (registration) {
            this.currentRegistration = registration;
          }

          const waitingWorker =
            registration?.waiting ?? this.currentRegistration?.waiting ?? null;

          if (!waitingWorker) {
            noWaitingSw = true;
            return;
          }

          this.deps.sync.post({
            type: 'sw-updating',
            tabId: getTabId(),
          });

          const controllerChangePromise =
            this.waitForControllerChange(swContainer);

          // Единый путь активации без скрытых обработчиков перезагрузки.
          waitingWorker.postMessage({ type: 'SKIP_WAITING' });

          const changeResult = await controllerChangePromise;
          if (changeResult !== 'changed') {
            timedOut = true;
            return;
          }

          // Заключительная проверка занятости перед перезагрузкой ТОЛЬКО инициатора.
          if (this.disposed || this.deps.isLocallyBusy()) {
            blockedByLocalBusy = true;
            return;
          }

          reloading = true;
          this.deps.onBeforeReload?.();
          this.triggerReload();
        },
      );
    } catch {
      reloading = false;
      if (!exclusiveAcquired) {
        lockError = true;
      }
    }

    if (reloading) {
      return true;
    }

    if (this.disposed) {
      this.deps.onUpdateLockChange?.(false);
      return false;
    }

    if (lockError) {
      return unlockAndAbort(
        {
          updateBlockedReason:
            'Не удалось подтвердить безопасность обновления: блокировки браузера недоступны. Закройте остальные окна и перезагрузите приложение после завершения съёмки.',
        },
        { skipReacquireLock: true },
      );
    }

    if (!exclusiveAcquired) {
      return unlockAndAbort({
        updateBlockedReason:
          'Закройте остальные вкладки GeoProof для безопасного обновления',
      });
    }

    if (blockedByLocalBusy) {
      return unlockAndAbort({
        updateBlockedReason:
          'Дождитесь завершения сохранения снимков перед обновлением',
      });
    }

    if (noWaitingSw) {
      return unlockAndAbort({
        needRefresh: false,
        updateBlockedReason: null,
      });
    }

    if (timedOut) {
      return unlockAndAbort({
        updateBlockedReason:
          'Не удалось завершить обновление вовремя. Можно продолжить работу и повторить позже.',
      });
    }

    return unlockAndAbort({
      updateBlockedReason:
        'Не удалось завершить обновление. Повторите попытку позже.',
    });
  }

  public async inspectOfflineShell(): Promise<OfflineShellInspection> {
    const cachesApi = this.getCachesApi();
    if (!cachesApi) {
      // В тестовых окружениях без Cache Storage API доверяем активному сервис-воркеру.
      return { complete: true, missing: [], reason: null };
    }

    const origin = this.getOrigin();

    try {
      const precacheCaches: Cache[] = [];
      const otherCaches: Cache[] = [];

      if (
        typeof cachesApi.keys === 'function' &&
        typeof cachesApi.open === 'function'
      ) {
        const cacheNames = await cachesApi.keys();
        for (const name of cacheNames) {
          try {
            const cache = await cachesApi.open(name);
            if (name.includes('workbox-precache')) {
              precacheCaches.push(cache);
            } else {
              otherCaches.push(cache);
            }
          } catch {
            // Пропускаем недоступный кеш.
          }
        }
      }

      const targetCaches =
        precacheCaches.length > 0 ? precacheCaches : otherCaches;

      let checkedAnyCacheWithMatch = false;
      const htmlCandidates: Response[] = [];

      for (const cache of targetCaches) {
        if (typeof cache.matchAll === 'function') {
          checkedAnyCacheWithMatch = true;
          let matches = await cache.matchAll('/index.html', {
            ignoreSearch: true,
          });
          if (matches.length === 0) {
            matches = await cache.matchAll(
              new URL('/index.html', `${origin}/`).href,
              { ignoreSearch: true },
            );
          }
          if (matches.length === 0) {
            matches = await cache.matchAll('/', { ignoreSearch: true });
          }
          for (const res of matches) {
            if (res && res.ok) {
              htmlCandidates.push(res);
            }
          }
        } else if (typeof cache.match === 'function') {
          checkedAnyCacheWithMatch = true;
          const res =
            (await cache.match('/index.html', { ignoreSearch: true })) ??
            (await cache.match(new URL('/index.html', `${origin}/`).href, {
              ignoreSearch: true,
            })) ??
            (await cache.match('/', { ignoreSearch: true }));
          if (res && res.ok) {
            htmlCandidates.push(res);
          }
        }
      }

      if (
        !checkedAnyCacheWithMatch &&
        htmlCandidates.length === 0 &&
        typeof cachesApi.match === 'function'
      ) {
        const res =
          (await cachesApi.match('/index.html', { ignoreSearch: true })) ??
          (await cachesApi.match('/', { ignoreSearch: true }));
        if (res && res.ok) {
          htmlCandidates.push(res);
        }
      }

      if (htmlCandidates.length === 0) {
        return {
          complete: false,
          missing: ['/index.html'],
          reason: 'Отсутствует HTML оболочки (/index.html) в офлайн-кеше.',
        };
      }

      const runningAssets = this.getRunningDocumentLaunchAssets(origin);

      const hasValidCachedAsset = async (assetPath: string): Promise<boolean> => {
        const fullUrl = new URL(assetPath, `${origin}/`).href;
        if (checkedAnyCacheWithMatch) {
          for (const cache of targetCaches) {
            if (typeof cache.match === 'function') {
              const res =
                (await cache.match(assetPath, { ignoreSearch: true })) ??
                (await cache.match(fullUrl, { ignoreSearch: true }));
              if (isValidCachedAssetResponse(assetPath, res)) {
                return true;
              }
            } else if (typeof cache.matchAll === 'function') {
              let matches = await cache.matchAll(assetPath, {
                ignoreSearch: true,
              });
              if (matches.length === 0) {
                matches = await cache.matchAll(fullUrl, { ignoreSearch: true });
              }
              if (
                matches.some((res) => isValidCachedAssetResponse(assetPath, res))
              ) {
                return true;
              }
            }
          }
          return false;
        }
        if (typeof cachesApi.match === 'function') {
          const res =
            (await cachesApi.match(assetPath, { ignoreSearch: true })) ??
            (await cachesApi.match(fullUrl, { ignoreSearch: true }));
          return isValidCachedAssetResponse(assetPath, res);
        }
        return false;
      };

      let matchedVersionMissing: string[] | null = null;

      for (const candidate of htmlCandidates) {
        let htmlText: string | null = null;
        try {
          if (typeof candidate.clone === 'function') {
            htmlText = await candidate.clone().text();
          } else if (typeof candidate.text === 'function') {
            htmlText = await candidate.text();
          }
        } catch {
          htmlText = '';
        }

        if (htmlText === null) {
          // Минимальный мок Response без .text() в юнит-тестах.
          if (runningAssets.all.length === 0) {
            return { complete: true, missing: [], reason: null };
          }
          const missing: string[] = [];
          for (const asset of runningAssets.all) {
            if (!(await hasValidCachedAsset(asset))) {
              missing.push(asset);
            }
          }
          if (missing.length === 0) {
            return { complete: true, missing: [], reason: null };
          }
          if (
            matchedVersionMissing === null ||
            missing.length < matchedVersionMissing.length
          ) {
            matchedVersionMissing = missing;
          }
          continue;
        }

        if (htmlText.trim().length === 0) {
          continue;
        }

        const htmlAssets = extractLaunchAssetsFromHtml(htmlText, origin);

        if (runningAssets.all.length > 0) {
          const matchesRunningVersion = runningAssets.all.every((asset) =>
            htmlAssets.all.includes(asset),
          );
          if (!matchesRunningVersion) {
            continue;
          }

          const requiredAssets = dedupeStrings([
            ...htmlAssets.all,
            ...runningAssets.all,
          ]);
          const missing: string[] = [];
          for (const asset of requiredAssets) {
            if (!(await hasValidCachedAsset(asset))) {
              missing.push(asset);
            }
          }
          if (missing.length === 0) {
            return { complete: true, missing: [], reason: null };
          }
          if (
            matchedVersionMissing === null ||
            missing.length < matchedVersionMissing.length
          ) {
            matchedVersionMissing = missing;
          }
        } else {
          if (htmlAssets.all.length === 0) {
            const hasUnparsedAssetTag =
              /<script\b[^>]*\bsrc\s*=/i.test(htmlText) ||
              /<link\b[^>]*\brel\s*=\s*["']?[^"']*stylesheet/i.test(htmlText);
            if (!hasUnparsedAssetTag) {
              return { complete: true, missing: [], reason: null };
            }
            continue;
          }

          const missing: string[] = [];
          for (const asset of htmlAssets.all) {
            if (!(await hasValidCachedAsset(asset))) {
              missing.push(asset);
            }
          }
          if (missing.length === 0) {
            return { complete: true, missing: [], reason: null };
          }
          if (
            matchedVersionMissing === null ||
            missing.length < matchedVersionMissing.length
          ) {
            matchedVersionMissing = missing;
          }
        }
      }

      if (matchedVersionMissing !== null) {
        return {
          complete: false,
          missing: matchedVersionMissing,
          reason: `В офлайн-кеше отсутствуют обязательные файлы запуска: ${matchedVersionMissing.join(', ')}`,
        };
      }

      if (runningAssets.all.length > 0) {
        return {
          complete: false,
          missing: [...runningAssets.all],
          reason: 'В офлайн-кеше находятся ресурсы другой версии приложения.',
        };
      }

      return {
        complete: false,
        missing: ['/index.html'],
        reason: 'Отсутствует HTML оболочки (/index.html) в офлайн-кеше.',
      };
    } catch {
      return {
        complete: false,
        missing: ['/index.html'],
        reason: 'Не удалось проверить полноту офлайн-кеша.',
      };
    }
  }

  public async refreshOfflineReadiness(
    registrationOverride?: ServiceWorkerRegistration,
  ): Promise<void> {
    if (this.disposed) {
      return;
    }

    const seq = ++this.readinessCheckSeq;

    const swContainer = this.getServiceWorkerContainer();
    if (!swContainer) {
      this.updateState({
        offlineReady: false,
        offlineStatus: 'unsupported',
        registerError: null,
        offlineCacheWarning: null,
        missingShellResources: [],
      });
      return;
    }

    let registration = registrationOverride;
    if (!registration && typeof swContainer.getRegistration === 'function') {
      registration = await swContainer.getRegistration().catch(() => undefined);
    }
    if (!registration) {
      registration = this.currentRegistration;
    }

    if (this.disposed || seq !== this.readinessCheckSeq) {
      return;
    }

    if (registration) {
      this.currentRegistration = registration;
    }

    const waitingSw = registration?.waiting ?? null;
    const hasUnseenWaiting =
      waitingSw !== null && waitingSw !== this.dismissedWaitingSw;
    const hasActiveSw =
      Boolean(swContainer.controller) ||
      registration?.active?.state === 'activated';
    const isFirstInstallInProgress =
      !swContainer.controller && Boolean(registration?.installing);

    const shellCheck = hasActiveSw ? await this.inspectOfflineShell() : null;
    if (this.disposed || seq !== this.readinessCheckSeq) {
      return;
    }

    const patch: Partial<SwUpdateState> = {};

    if (hasUnseenWaiting && !this.state.needRefresh) {
      patch.needRefresh = true;
      patch.updateBlockedReason = null;
    }

    if (hasActiveSw && shellCheck?.complete) {
      patch.offlineReady = true;
      patch.offlineStatus = 'ready';
      patch.offlineCacheWarning = null;
      patch.missingShellResources = [];
      patch.registerError = null;
    } else if (hasActiveSw && shellCheck && !shellCheck.complete) {
      if (isFirstInstallInProgress) {
        patch.offlineReady = false;
        patch.offlineStatus = 'pending';
        patch.offlineCacheWarning = null;
        patch.missingShellResources = [];
      } else {
        patch.offlineReady = false;
        patch.offlineStatus = 'incomplete';
        patch.offlineCacheWarning = shellCheck.reason;
        patch.missingShellResources = shellCheck.missing;
      }
    } else if (this.registrationFailed && !hasActiveSw) {
      patch.offlineReady = false;
      patch.offlineStatus = 'error';
      patch.offlineCacheWarning = null;
      patch.missingShellResources = [];
    } else {
      patch.offlineReady = false;
      patch.offlineStatus = 'pending';
      patch.offlineCacheWarning = null;
      patch.missingShellResources = [];
    }

    this.updateState(patch);
  }

  public async repairOfflineCache(): Promise<boolean> {
    if (
      this.disposed ||
      this.state.isRepairingCache ||
      this.state.isUpdating
    ) {
      return false;
    }

    if (this.deps.isLocallyBusy()) {
      this.updateState({
        offlineCacheWarning:
          'Дождитесь завершения сохранения снимков перед восстановлением офлайн-кеша.',
      });
      return false;
    }

    if (!this.getIsOnline()) {
      this.updateState({
        offlineCacheWarning:
          'Для восстановления офлайн-кеша требуется подключение к сети.',
      });
      return false;
    }

    const cachesApi = this.getCachesApi();
    const fetchFn = this.getFetchFn();
    if (!cachesApi || !fetchFn) {
      this.updateState({
        offlineCacheWarning:
          'Восстановление офлайн-кеша недоступно в этом браузере.',
      });
      return false;
    }

    this.updateState({ isRepairingCache: true });

    const origin = this.getOrigin();
    const swContainer = this.getServiceWorkerContainer();

    try {
      let registration =
        swContainer && typeof swContainer.getRegistration === 'function'
          ? await swContainer.getRegistration().catch(() => undefined)
          : undefined;
      if (!registration) {
        registration = this.currentRegistration;
      }
      if (registration) {
        this.currentRegistration = registration;
      }

      const waitingBefore = registration?.waiting ?? null;
      if (registration && typeof registration.update === 'function') {
        try {
          await registration.update();
        } catch {
          // Игнорируем ошибку проверки обновления SW, продолжаем проверку кеша.
        }
      }

      if (this.disposed) {
        return false;
      }

      if (swContainer && typeof swContainer.getRegistration === 'function') {
        const refreshedReg = await swContainer
          .getRegistration()
          .catch(() => undefined);
        if (refreshedReg) {
          registration = refreshedReg;
          this.currentRegistration = refreshedReg;
        }
      }

      if (registration?.waiting && registration.waiting !== waitingBefore) {
        this.dismissedWaitingSw = null;
        this.updateState({
          needRefresh: true,
          isRepairingCache: false,
          updateBlockedReason: null,
        });
        await this.refreshOfflineReadiness(registration);
        return false;
      }

      // Получаем precache-манифест из /sw.js, чтобы восстановить точные ключи Workbox.
      let manifestEntries: PrecacheManifestEntry[] = [];
      try {
        const swRes = await fetchFn(SW_SCRIPT_URL, { cache: 'no-store' });
        if (swRes.ok) {
          const swText = await swRes.text();
          manifestEntries = parseWorkboxPrecacheManifest(swText, origin);
        }
      } catch {
        // Если /sw.js недоступен для разбора (например, в моке), продолжаем по списку ресурсов документа.
      }

      if (this.disposed) {
        return false;
      }

      const runningAssets = this.getRunningDocumentLaunchAssets(origin);
      if (manifestEntries.length > 0 && runningAssets.all.length > 0) {
        const manifestPaths = new Set(manifestEntries.map((e) => e.pathname));
        const manifestMatchesRunning = runningAssets.all.every((asset) =>
          manifestPaths.has(asset),
        );
        if (!manifestMatchesRunning) {
          if (registration && typeof registration.update === 'function') {
            await registration.update().catch(() => undefined);
          }
          const hasWaiting = Boolean(registration?.waiting);
          this.updateState({
            isRepairingCache: false,
            ...(hasWaiting ? { needRefresh: true, updateBlockedReason: null } : {}),
          });
          await this.refreshOfflineReadiness(registration);
          if (!this.disposed) {
            this.updateState({
              offlineCacheWarning:
                'На сервере доступна другая версия приложения. Обновите приложение после завершения съёмки для восстановления офлайн-кеша.',
            });
          }
          return false;
        }
      }

      // Открываем активный кеш Workbox precache (никогда не затрагивая IndexedDB).
      let precacheCacheName = `workbox-precache-v2-${origin}/`;
      if (typeof cachesApi.keys === 'function') {
        const cacheNames = await cachesApi.keys();
        const exactMatch = cacheNames.find(
          (name) =>
            name.includes('workbox-precache') && name.includes(origin),
        );
        const anyPrecache =
          exactMatch ??
          cacheNames.find((name) => name.includes('workbox-precache'));
        if (anyPrecache) {
          precacheCacheName = anyPrecache;
        }
      }

      const precacheCache = await cachesApi.open(precacheCacheName);

      const manifestByPath = new Map<string, PrecacheManifestEntry>();
      for (const entry of manifestEntries) {
        manifestByPath.set(entry.pathname, entry);
      }

      interface RestoreTarget {
        pathname: string;
        revision: string | null;
        cacheKey: string;
        required: boolean;
      }

      const targets = new Map<string, RestoreTarget>();
      const addTarget = (pathname: string, required: boolean): void => {
        const existing = targets.get(pathname);
        if (existing) {
          if (required) {
            existing.required = true;
          }
          return;
        }
        const manifestEntry = manifestByPath.get(pathname);
        const revision = manifestEntry?.revision ?? null;
        targets.set(pathname, {
          pathname,
          revision,
          cacheKey: buildWorkboxCacheKey(pathname, revision, origin),
          required,
        });
      };

      addTarget('/index.html', true);
      for (const entry of manifestEntries) {
        if (isEssentialPrecachePath(entry.pathname)) {
          addTarget(
            entry.pathname,
            entry.pathname !== '/manifest.webmanifest',
          );
        }
      }
      for (const asset of runningAssets.all) {
        addTarget(asset, true);
      }
      for (const missingPath of this.state.missingShellResources ?? []) {
        const normalized = normalizeSameOriginAssetPath(missingPath, origin);
        if (normalized) {
          addTarget(normalized, true);
        }
      }

      // 1. Сначала проверяем и при необходимости восстанавливаем /index.html.
      const indexTarget = targets.get('/index.html');
      if (indexTarget) {
        let indexAlreadyValid = false;
        const existingIndex =
          indexTarget.revision !== null
            ? await precacheCache.match(indexTarget.cacheKey)
            : (await precacheCache.match('/index.html', {
                ignoreSearch: true,
              })) ??
              (await precacheCache.match(indexTarget.cacheKey, {
                ignoreSearch: true,
              }));
        if (existingIndex && existingIndex.ok) {
          try {
            const existingHtml =
              typeof existingIndex.clone === 'function'
                ? await existingIndex.clone().text()
                : await existingIndex.text();
            const existingAssets = extractLaunchAssetsFromHtml(
              existingHtml,
              origin,
            );
            if (
              runningAssets.all.length === 0 ||
              runningAssets.all.every((asset) =>
                existingAssets.all.includes(asset),
              )
            ) {
              indexAlreadyValid = existingHtml.trim().length > 0;
              for (const asset of existingAssets.all) {
                addTarget(asset, true);
              }
            }
          } catch {
            indexAlreadyValid = false;
          }
        }

        if (!indexAlreadyValid) {
          const res = await fetchFn('/index.html', { cache: 'reload' });
          if (!res.ok) {
            throw new Error(`HTTP ${res.status} for /index.html`);
          }
          const htmlText =
            typeof res.clone === 'function'
              ? await res.clone().text()
              : await res.text();
          const fetchedAssets = extractLaunchAssetsFromHtml(htmlText, origin);
          if (
            runningAssets.all.length > 0 &&
            !runningAssets.all.every((asset) =>
              fetchedAssets.all.includes(asset),
            )
          ) {
            this.updateState({ isRepairingCache: false });
            await this.refreshOfflineReadiness(registration);
            if (!this.disposed) {
              this.updateState({
                offlineCacheWarning:
                  'На сервере доступна другая версия приложения. Обновите приложение после завершения съёмки для восстановления офлайн-кеша.',
              });
            }
            return false;
          }
          for (const asset of fetchedAssets.all) {
            addTarget(asset, true);
          }
          await precacheCache.put(indexTarget.cacheKey, res);
        }

        // Удаляем только устаревшие ключи /index.html чужой ревизии, если нет ожидающего SW
        // и мы подтвердили/записали точный ключ текущей версии.
        if (
          (indexTarget.revision !== null || !indexAlreadyValid) &&
          !registration?.waiting &&
          typeof precacheCache.keys === 'function' &&
          typeof precacheCache.delete === 'function'
        ) {
          const existingKeys = await precacheCache.keys();
          for (const req of existingKeys) {
            try {
              const reqUrl = new URL(req.url, `${origin}/`);
              if (
                (reqUrl.pathname === '/index.html' || reqUrl.pathname === '/') &&
                reqUrl.href !== indexTarget.cacheKey
              ) {
                await precacheCache.delete(req);
              }
            } catch {
              // Игнорируем некорректный URL ключа.
            }
          }
        }
      }

      // 2. Восстанавливаем все недостающие обязательные ресурсы запуска и манифест.
      for (const target of targets.values()) {
        if (target.pathname === '/index.html') {
          continue;
        }
        if (this.disposed) {
          return false;
        }

        const existingRes =
          target.revision !== null
            ? await precacheCache.match(target.cacheKey)
            : (await precacheCache.match(target.pathname, {
                ignoreSearch: true,
              })) ??
              (await precacheCache.match(target.cacheKey, {
                ignoreSearch: true,
              }));

        if (isValidCachedAssetResponse(target.pathname, existingRes)) {
          continue;
        }

        const res = await fetchFn(target.pathname, { cache: 'reload' });
        if (!isValidCachedAssetResponse(target.pathname, res)) {
          if (target.required) {
            throw new Error(`Invalid response for ${target.pathname}`);
          }
          continue;
        }
        await precacheCache.put(target.cacheKey, res);
      }

      if (this.disposed) {
        return false;
      }

      await this.refreshOfflineReadiness(registration);
      if (!this.disposed) {
        this.updateState({ isRepairingCache: false });
      }
      return this.state.offlineStatus === 'ready';
    } catch {
      if (!this.disposed) {
        this.updateState({
          isRepairingCache: false,
          offlineReady: false,
          offlineStatus: 'incomplete',
          offlineCacheWarning:
            'Не удалось восстановить офлайн-кеш. Проверьте подключение к сети и повторите попытку.',
        });
      }
      return false;
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    this.deps.onUpdateLockChange?.(false);

    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeinstallprompt', this.onBeforeInstallPrompt);
      window.removeEventListener('appinstalled', this.onAppInstalled);
      window.removeEventListener('online', this.onOnline);
    }

    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }

    const swContainer = this.getServiceWorkerContainer();
    if (swContainer && typeof swContainer.removeEventListener === 'function') {
      swContainer.removeEventListener(
        'controllerchange',
        this.onContainerControllerChange,
      );
    }

    for (const cleanup of this.workboxCleanups) {
      cleanup();
    }
    this.workboxCleanups = [];

    if (this.unsubscribeSync) {
      this.unsubscribeSync();
      this.unsubscribeSync = null;
    }

    this.deferredInstallPrompt = null;
    this.pendingPingRequestId = null;
    void this.releaseSharedClientLock();
    this.listeners.clear();
  }

  private getServiceWorkerContainer(): ServiceWorkerContainer | undefined {
    if (this.deps.serviceWorker !== undefined) {
      return this.deps.serviceWorker;
    }
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      return navigator.serviceWorker;
    }
    return undefined;
  }

  private getCachesApi(): CacheStorage | undefined {
    if (this.deps.cachesApi !== undefined) {
      return this.deps.cachesApi;
    }
    if (typeof window !== 'undefined' && 'caches' in window && window.caches) {
      return window.caches;
    }
    if (typeof caches !== 'undefined') {
      return caches;
    }
    return undefined;
  }

  private getOrigin(): string {
    if (
      typeof window !== 'undefined' &&
      window.location?.origin &&
      window.location.origin !== 'null'
    ) {
      return window.location.origin;
    }
    if (
      typeof location !== 'undefined' &&
      location.origin &&
      location.origin !== 'null'
    ) {
      return location.origin;
    }
    return 'http://localhost';
  }

  private getFetchFn(): typeof fetch | undefined {
    if (this.deps.fetchFn) {
      return this.deps.fetchFn;
    }
    if (typeof globalThis.fetch === 'function') {
      return globalThis.fetch.bind(globalThis);
    }
    return undefined;
  }

  private getIsOnline(): boolean {
    if (this.deps.isOnline) {
      return this.deps.isOnline();
    }
    if (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean') {
      return navigator.onLine;
    }
    return true;
  }

  private getRunningDocumentLaunchAssets(origin: string): LaunchAssets {
    if (this.deps.getDocumentAssets) {
      const provided = this.deps.getDocumentAssets();
      const scripts = dedupeStrings(
        provided.scripts
          .map((item) => normalizeSameOriginAssetPath(item, origin))
          .filter((item): item is string => item !== null),
      );
      const stylesheets = dedupeStrings(
        provided.stylesheets
          .map((item) => normalizeSameOriginAssetPath(item, origin))
          .filter((item): item is string => item !== null),
      );
      return {
        scripts,
        stylesheets,
        all: dedupeStrings([...scripts, ...stylesheets]),
      };
    }

    if (
      typeof document === 'undefined' ||
      typeof document.querySelectorAll !== 'function'
    ) {
      return { scripts: [], stylesheets: [], all: [] };
    }

    const scripts: string[] = [];
    const stylesheets: string[] = [];

    const scriptNodes = document.querySelectorAll('script[src]');
    for (const node of scriptNodes) {
      const rawSrc = node.getAttribute('src');
      const normalized = normalizeSameOriginAssetPath(rawSrc, origin);
      if (!normalized) {
        continue;
      }
      if (normalized.startsWith('/@') || normalized.startsWith('/src/')) {
        continue;
      }
      const scriptType = (node.getAttribute('type') ?? '').toLowerCase();
      if (normalized.startsWith('/assets/') || scriptType === 'module') {
        scripts.push(normalized);
      }
    }

    const linkNodes = document.querySelectorAll('link[rel][href]');
    for (const node of linkNodes) {
      const rel = (node.getAttribute('rel') ?? '').toLowerCase();
      const relTokens = rel.split(/\s+/).filter(Boolean);
      const rawHref = node.getAttribute('href');
      const normalized = normalizeSameOriginAssetPath(rawHref, origin);
      if (!normalized) {
        continue;
      }
      if (normalized.startsWith('/@') || normalized.startsWith('/src/')) {
        continue;
      }
      if (
        relTokens.includes('stylesheet') &&
        (normalized.startsWith('/assets/') || normalized.endsWith('.css'))
      ) {
        stylesheets.push(normalized);
      } else if (
        relTokens.includes('modulepreload') &&
        normalized.startsWith('/assets/')
      ) {
        scripts.push(normalized);
      }
    }

    const uniqueScripts = dedupeStrings(scripts);
    const uniqueStylesheets = dedupeStrings(stylesheets);
    return {
      scripts: uniqueScripts,
      stylesheets: uniqueStylesheets,
      all: dedupeStrings([...uniqueScripts, ...uniqueStylesheets]),
    };
  }

  private handleRegisterFailure(err: unknown): void {
    const swContainer = this.getServiceWorkerContainer();
    const errorMessage = describeRegisterError(err);

    // Если приложение уже запущено под активным контроллером (например, холодный запуск офлайн),
    // не сбрасываем статус готовности офлайн в ошибку регистрации.
    if (
      swContainer?.controller ||
      this.currentRegistration?.active?.state === 'activated'
    ) {
      this.registrationFailed = false;
      void this.refreshOfflineReadiness();
      return;
    }

    this.registrationFailed = true;
    this.updateState({
      offlineReady: false,
      offlineStatus: 'error',
      registerError: errorMessage,
      offlineCacheWarning: null,
      missingShellResources: [],
    });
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

    const waitMs = this.deps.pingWaitMs ?? PING_WAIT_MS;
    return new Promise<boolean>((resolve) => {
      setTimeout(() => {
        const busy = this.pendingPingBusyDetected;
        if (this.pendingPingRequestId === requestId) {
          this.pendingPingRequestId = null;
        }
        resolve(busy);
      }, waitMs);
    });
  }

  private waitForControllerChange(
    swContainer: ServiceWorkerContainer | undefined,
  ): Promise<'changed' | 'timeout'> {
    if (!swContainer || typeof swContainer.addEventListener !== 'function') {
      return Promise.resolve('timeout');
    }

    const timeoutMs =
      this.deps.controllerChangeTimeoutMs ?? CONTROLLER_CHANGE_TIMEOUT_MS;

    return new Promise<'changed' | 'timeout'>((resolve) => {
      let settled = false;

      const onChanged = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timerId);
        swContainer.removeEventListener('controllerchange', onChanged);
        resolve('changed');
      };

      const timerId = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        swContainer.removeEventListener('controllerchange', onChanged);
        resolve('timeout');
      }, timeoutMs);

      swContainer.addEventListener('controllerchange', onChanged, { once: true });
    });
  }

  private triggerReload(): void {
    if (this.deps.reloadPage) {
      this.deps.reloadPage();
      return;
    }
    if (
      typeof window !== 'undefined' &&
      typeof window.location?.reload === 'function'
    ) {
      window.location.reload();
    }
  }

  private acquireSharedClientLock(): void {
    if (!hasWebLocks() || this.disposed || this.sharedClientLockDone !== null) {
      return;
    }

    this.sharedClientLockWanted = true;
    try {
      const lockPromise = navigator.locks
        .request(LOCK_NAMES.CLIENT, { mode: 'shared' }, () => {
          if (!this.sharedClientLockWanted || this.disposed) {
            return;
          }
          return new Promise<void>((resolve) => {
            this.sharedClientLockRelease = resolve;
          });
        })
        .catch(() => {
          // При отказе Web Locks (например, SecurityError) не запускаем цикл повторов.
          this.sharedClientLockWanted = false;
        })
        .finally(() => {
          this.sharedClientLockRelease = null;
          this.sharedClientLockDone = null;
        });

      this.sharedClientLockDone = lockPromise;
    } catch {
      this.sharedClientLockWanted = false;
      this.sharedClientLockRelease = null;
      this.sharedClientLockDone = null;
    }
  }

  private async releaseSharedClientLock(): Promise<void> {
    this.sharedClientLockWanted = false;
    if (this.sharedClientLockRelease) {
      const release = this.sharedClientLockRelease;
      this.sharedClientLockRelease = null;
      release();
    }
    if (this.sharedClientLockDone) {
      await this.sharedClientLockDone.catch(() => undefined);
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
