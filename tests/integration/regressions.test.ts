import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CapturePipeline } from '../../src/capture/pipeline';
import { captureTimestamp } from '../../src/capture/time';
import { LOCK_NAMES } from '../../src/config/constants';
import { SingleCanvasPool } from '../../src/imaging/canvas-pool';
import type { reverseGeocodeGeoapify } from '../../src/platform/geoapify';
import {
  ADDRESS_CONSENT_STORAGE_KEY,
  CONSENT_REVOCATION_MEMORY_ONLY_WARNING,
  ConsentSessionManager,
  persistAddressConsent,
  readLocalConsentMarker,
  resolveEffectiveAddressConsent,
} from '../../src/storage/consent';
import { GeoProofDB } from '../../src/storage/db';
import { CrossTabSync } from '../../src/storage/locks';
import type {
  DraftRecord,
  GeoPositionSnapshot,
  StampInput,
} from '../../src/types/geoproof';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Истекло время ожидания условия в регрессионном тесте.');
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

function createMockCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  const mockCtx = {
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D;

  vi.spyOn(canvas, 'getContext').mockImplementation(
    (() => mockCtx) as unknown as HTMLCanvasElement['getContext'],
  );
  vi.spyOn(canvas, 'toBlob').mockImplementation((callback, mimeType) => {
    Promise.resolve().then(() => {
      callback(new Blob(['synthetic-clean-png'], { type: mimeType ?? 'image/png' }));
    });
  });

  return canvas;
}

function createReadyVideo(width = 1920, height = 1080): HTMLVideoElement {
  const video = document.createElement('video');
  Object.defineProperties(video, {
    readyState: { value: 2, configurable: true },
    videoWidth: { value: width, configurable: true },
    videoHeight: { value: height, configurable: true },
    paused: { value: false, configurable: true },
    ended: { value: false, configurable: true },
  });
  return video;
}

function createValidPosition(
  baseEpochMs: number,
  overrides?: Partial<GeoPositionSnapshot>,
): GeoPositionSnapshot {
  return {
    latitude: 55.68342,
    longitude: 37.53018,
    accuracy: 12,
    timestamp: baseEpochMs - 1_500,
    receivedAtEpochMs: baseEpochMs - 1_400,
    ...overrides,
  };
}

function createDisconnectedSync(): CrossTabSync {
  return {
    post: vi.fn(),
    subscribe: vi.fn(() => () => undefined),
    close: vi.fn(),
  } as unknown as CrossTabSync;
}

function createWorkingMockLocks(): LockManager {
  const held = new Set<string>();
  return {
    request: vi.fn(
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
        if (mode === 'exclusive' && held.has(name)) {
          if (options.ifAvailable) {
            return await callback(null);
          }
          throw new Error(`Lock ${name} already held`);
        }

        if (mode === 'exclusive') {
          held.add(name);
        }
        try {
          return await callback({ name, mode });
        } finally {
          if (mode === 'exclusive') {
            held.delete(name);
          }
        }
      },
    ),
    query: vi.fn(async () => ({ held: [], pending: [] })),
  } as unknown as LockManager;
}

describe('Регрессионные интеграционные тесты (дефекты 3, 4, 5)', () => {
  let db: GeoProofDB;
  let dbName: string;
  let activePipelines: CapturePipeline[] = [];
  let originalLocksDescriptor: PropertyDescriptor | undefined;

  beforeEach(async () => {
    originalLocksDescriptor = Object.getOwnPropertyDescriptor(navigator, 'locks');
    window.localStorage.removeItem(ADDRESS_CONSENT_STORAGE_KEY);
    dbName = `geoproof-regressions-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    db = new GeoProofDB({ dbName });
    await db.open();
    activePipelines = [];
  });

  afterEach(() => {
    for (const p of activePipelines) {
      p.dispose();
    }
    activePipelines = [];
    db.close();
    window.localStorage.removeItem(ADDRESS_CONSENT_STORAGE_KEY);

    if (originalLocksDescriptor) {
      Object.defineProperty(navigator, 'locks', originalLocksDescriptor);
    } else {
      delete (navigator as unknown as Record<string, unknown>).locks;
    }

    vi.restoreAllMocks();
  });

  describe('Дефект 3: приватность и отзыв согласия на передачу координат', () => {
    it('QuotaExceededError при отключении адреса записывает forceDisabled, держит передачу выключенной после перезагрузки и восстанавливает работу после нового согласия', async () => {
      // 1. Включаем согласие в обычном режиме.
      const enableInitial = await persistAddressConsent(db, true, true);
      expect(enableInitial.ok).toBe(true);
      expect(enableInitial.effectiveEnabled).toBe(true);

      // 2. Имитируем QuotaExceededError при попытке сохранить отключение в IndexedDB.
      const saveSettingsSpy = vi
        .spyOn(db, 'saveSettings')
        .mockRejectedValue(new DOMException('Quota exceeded', 'QuotaExceededError'));

      const disableRes = await persistAddressConsent(db, false, true);
      expect(disableRes.ok).toBe(false);
      expect(disableRes.effectiveEnabled).toBe(false);
      expect(disableRes.persistedInDb).toBe(false);
      expect(disableRes.fallbackSaved).toBe(true);
      expect(disableRes.errorMessage).toBeTruthy();

      const markerAfterFail = readLocalConsentMarker();
      expect(markerAfterFail?.forceDisabled).toBe(true);
      expect(markerAfterFail?.addressEnabled).toBe(false);

      // 3. Имитируем перезагрузку страницы при сохраняющейся нехватке квоты.
      const resolvedAfterReload = await resolveEffectiveAddressConsent(db, true);
      expect(resolvedAfterReload.addressEnabled).toBe(false);
      expect(resolvedAfterReload.pendingSync).toBe(true);

      const reverseGeocode = vi.fn<typeof reverseGeocodeGeoapify>(async () => ({
        status: 'resolved',
        address: {
          displayText: 'Москва, ул. Строителей, 12',
          attributionText: '© OpenStreetMap contributors · Geoapify',
        },
      }));

      const renderPhoto = vi.fn(async () => ({
        jpegBlob: new Blob(['jpeg-1'], { type: 'image/jpeg' }),
        thumbnailBlob: new Blob(['thumb-1'], { type: 'image/jpeg' }),
        width: 1920,
        height: 1080,
      }));

      const fixedDate1 = new Date('2026-12-21T10:00:00.000Z');
      const pipelineAfterReload = new CapturePipeline({
        db,
        sync: createDisconnectedSync(),
        canvasPool: new SingleCanvasPool(createMockCanvas),
        now: () => fixedDate1,
        reverseGeocode,
        isOnline: () => true,
        getApiKey: () => 'synthetic-geoapify-key',
        renderPhoto,
        generateId: () => 'photo-after-quota-disable',
        forceFallbackLease: true,
        verifyAddressConsent: async () =>
          (await resolveEffectiveAddressConsent(db, true)).addressEnabled,
      });
      activePipelines.push(pipelineAfterReload);
      pipelineAfterReload.setAddressEnabled(resolvedAfterReload.addressEnabled, false);

      const outcome1 = await pipelineAfterReload.captureFromVideo(
        createReadyVideo(),
        createValidPosition(fixedDate1.getTime()),
      );
      expect(outcome1).toBe('accepted');
      await waitForCondition(() => !pipelineAfterReload.isBusy());

      expect(reverseGeocode).toHaveBeenCalledTimes(0);
      const saved1 = await db.getPhotoMetadata('photo-after-quota-disable');
      expect(saved1?.addressStatus).toBe('disabled');
      expect(saved1?.address).toBeNull();

      // 4. Квота освободилась: пользователь явно снова включает определение адреса.
      saveSettingsSpy.mockRestore();

      const reEnableRes = await persistAddressConsent(db, true, true);
      expect(reEnableRes.ok).toBe(true);
      expect(reEnableRes.effectiveEnabled).toBe(true);
      expect(reEnableRes.persistedInDb).toBe(true);
      expect(readLocalConsentMarker()?.forceDisabled).toBe(false);
      expect(readLocalConsentMarker()?.addressEnabled).toBe(true);

      const fixedDate2 = new Date('2026-12-21T10:05:00.000Z');
      const pipelineReEnabled = new CapturePipeline({
        db,
        sync: createDisconnectedSync(),
        canvasPool: new SingleCanvasPool(createMockCanvas),
        now: () => fixedDate2,
        reverseGeocode,
        isOnline: () => true,
        getApiKey: () => 'synthetic-geoapify-key',
        renderPhoto,
        generateId: () => 'photo-after-reenable',
        forceFallbackLease: true,
        verifyAddressConsent: async () =>
          (await resolveEffectiveAddressConsent(db, true)).addressEnabled,
      });
      activePipelines.push(pipelineReEnabled);
      pipelineReEnabled.setAddressEnabled(true, false);

      const outcome2 = await pipelineReEnabled.captureFromVideo(
        createReadyVideo(),
        createValidPosition(fixedDate2.getTime()),
      );
      expect(outcome2).toBe('accepted');
      await waitForCondition(() => !pipelineReEnabled.isBusy());

      expect(reverseGeocode).toHaveBeenCalledTimes(1);
      const saved2 = await db.getPhotoMetadata('photo-after-reenable');
      expect(saved2?.addressStatus).toBe('resolved');
      expect(saved2?.address?.displayText).toBe('Москва, ул. Строителей, 12');
    });

    it('две вкладки без BroadcastChannel: отзыв во второй вкладке блокирует Geoapify в первой через verifyAddressConsent', async () => {
      await persistAddressConsent(db, true, true);

      const reverseGeocode = vi.fn<typeof reverseGeocodeGeoapify>(async () => ({
        status: 'resolved',
        address: {
          displayText: 'Москва, Тверская ул., 1',
          attributionText: '© OpenStreetMap contributors · Geoapify',
        },
      }));
      const onConsentRevoked = vi.fn();

      const fixedDate = new Date('2026-12-21T11:00:00.000Z');
      const tab1Pipeline = new CapturePipeline({
        db,
        sync: createDisconnectedSync(),
        canvasPool: new SingleCanvasPool(createMockCanvas),
        now: () => fixedDate,
        reverseGeocode,
        isOnline: () => true,
        getApiKey: () => 'synthetic-geoapify-key',
        renderPhoto: vi.fn(async () => ({
          jpegBlob: new Blob(['tab1-jpeg'], { type: 'image/jpeg' }),
          thumbnailBlob: new Blob(['tab1-thumb'], { type: 'image/jpeg' }),
          width: 1280,
          height: 720,
        })),
        generateId: () => 'photo-tab1-revoked',
        forceFallbackLease: true,
        verifyAddressConsent: async () =>
          (await resolveEffectiveAddressConsent(db, true)).addressEnabled,
        onConsentRevoked,
      });
      activePipelines.push(tab1Pipeline);
      // Вкладка 1 ещё считает, что адрес включён (BroadcastChannel отсутствует).
      tab1Pipeline.setAddressEnabled(true, false);

      // Вкладка 2 отзывает согласие напрямую в общей БД.
      await db.saveSettings({ addressEnabled: false });

      const outcome = await tab1Pipeline.captureFromVideo(
        createReadyVideo(),
        createValidPosition(fixedDate.getTime()),
      );
      expect(outcome).toBe('accepted');
      await waitForCondition(() => !tab1Pipeline.isBusy());

      expect(reverseGeocode).toHaveBeenCalledTimes(0);
      expect(onConsentRevoked).toHaveBeenCalledTimes(1);
      const saved = await db.getPhotoMetadata('photo-tab1-revoked');
      expect(saved?.addressStatus).toBe('disabled');
      expect(saved?.address).toBeNull();
    });

    it('при ошибке чтения settings (неопределённое состояние) resolveEffectiveAddressConsent возвращает indeterminate: true и Geoapify не вызывается', async () => {
      vi.spyOn(db, 'getSettings').mockRejectedValue(new Error('IDB read failed'));

      const resolved = await resolveEffectiveAddressConsent(db, true);
      expect(resolved.addressEnabled).toBe(false);
      expect(resolved.indeterminate).toBe(true);

      const reverseGeocode = vi.fn<typeof reverseGeocodeGeoapify>();
      const fixedDate = new Date('2026-12-21T12:00:00.000Z');

      const pipeline = new CapturePipeline({
        db,
        sync: createDisconnectedSync(),
        canvasPool: new SingleCanvasPool(createMockCanvas),
        now: () => fixedDate,
        reverseGeocode,
        isOnline: () => true,
        getApiKey: () => 'synthetic-geoapify-key',
        renderPhoto: vi.fn(async () => ({
          jpegBlob: new Blob(['indet-jpeg'], { type: 'image/jpeg' }),
          thumbnailBlob: new Blob(['indet-thumb'], { type: 'image/jpeg' }),
          width: 1280,
          height: 720,
        })),
        generateId: () => 'photo-indeterminate',
        forceFallbackLease: true,
        verifyAddressConsent: async () =>
          (await resolveEffectiveAddressConsent(db, true)).addressEnabled,
      });
      activePipelines.push(pipeline);
      pipeline.setAddressEnabled(true, false);

      const outcome = await pipeline.captureFromVideo(
        createReadyVideo(),
        createValidPosition(fixedDate.getTime()),
      );
      expect(outcome).toBe('accepted');
      await waitForCondition(() => !pipeline.isBusy());

      expect(reverseGeocode).toHaveBeenCalledTimes(0);
      const saved = await db.getPhotoMetadata('photo-indeterminate');
      expect(saved?.addressStatus).toBe('disabled');
    });

    it('восстановление черновика никогда не вызывает Geoapify даже при включённом адресе', async () => {
      await persistAddressConsent(db, true, true);
      const ts = captureTimestamp(new Date('2026-12-21T09:00:00.000Z'));

      const draft: DraftRecord = {
        id: 'draft-recover-no-geocode',
        cleanBlob: new Blob(['clean-png'], { type: 'image/png' }),
        width: 1280,
        height: 720,
        timestamp: ts,
        position: createValidPosition(ts.capturedAtEpochMs),
        positionAgeMs: 1_500,
        addressMode: 'enabled',
        draftFormatVersion: 1,
        createdAtEpochMs: ts.capturedAtEpochMs,
      };
      await db.putDraft(draft);

      const reverseGeocode = vi.fn<typeof reverseGeocodeGeoapify>();
      const pipeline = new CapturePipeline({
        db,
        sync: createDisconnectedSync(),
        canvasPool: new SingleCanvasPool(createMockCanvas),
        reverseGeocode,
        isOnline: () => true,
        getApiKey: () => 'synthetic-geoapify-key',
        renderPhoto: vi.fn(async () => ({
          jpegBlob: new Blob(['rec-jpeg'], { type: 'image/jpeg' }),
          thumbnailBlob: new Blob(['rec-thumb'], { type: 'image/jpeg' }),
          width: 1280,
          height: 720,
        })),
        forceFallbackLease: true,
      });
      activePipelines.push(pipeline);
      pipeline.setAddressEnabled(true, false);

      await pipeline.recoverDrafts();

      expect(reverseGeocode).toHaveBeenCalledTimes(0);
      const meta = await db.getPhotoMetadata('draft-recover-no-geocode');
      expect(meta?.recovered).toBe(true);
      expect(meta?.addressStatus).toBe('unavailable');
    });
  });

  describe('Дефект 4: занятость SingleCanvasPool при рендере JPEG и честный отказ rejected-busy', () => {
    it('выставляет isCanvasBusy === true на время отложенного рендера, немедленно возвращает rejected-busy и принимает следующий кадр со своими данными после освобождения', async () => {
      const t1 = new Date('2026-12-21T13:00:01.000Z');
      const t2 = new Date('2026-12-21T13:00:05.000Z');
      let currentDate = t1;
      const ids = ['frame-1', 'frame-2'];
      let idIdx = 0;

      const render1Deferred = createDeferred<void>();
      let renderCall = 0;

      const canvasPool = new SingleCanvasPool(createMockCanvas);
      const renderPhoto = vi.fn(
        async (
          _cleanBlob: Blob,
          _stampInput: StampInput,
          pool?: SingleCanvasPool,
        ) => {
          renderCall += 1;
          const myCall = renderCall;
          const activePool = pool ?? canvasPool;
          return activePool.acquireExclusive(async () => {
            if (myCall === 1) {
              await render1Deferred.promise;
            }
            return {
              jpegBlob: new Blob([`jpeg-${myCall}`], { type: 'image/jpeg' }),
              thumbnailBlob: new Blob([`thumb-${myCall}`], { type: 'image/jpeg' }),
              width: 1920,
              height: 1080,
            };
          });
        },
      );

      const pipeline = new CapturePipeline({
        db,
        sync: createDisconnectedSync(),
        canvasPool,
        now: () => currentDate,
        renderPhoto,
        generateId: () => ids[idIdx++] ?? `extra-${idIdx}`,
        forceFallbackLease: true,
      });
      activePipelines.push(pipeline);

      const pos1 = createValidPosition(t1.getTime(), {
        latitude: 55.11111,
        longitude: 37.11111,
      });
      const outcome1 = await pipeline.captureFromVideo(createReadyVideo(), pos1);
      expect(outcome1).toBe('accepted');

      // Ждём, пока рендер 1 займёт SingleCanvasPool.
      await waitForCondition(() => renderCall === 1 && pipeline.getState().isCanvasBusy);
      expect(pipeline.getState().isCapturingCanvas).toBe(false);
      expect(pipeline.getState().isCanvasBusy).toBe(true);
      expect(pipeline.getState().queueCount).toBe(1);

      // Попытка нажать спуск во время рендера JPEG немедленно возвращает rejected-busy.
      currentDate = t2;
      const pos2 = createValidPosition(t2.getTime(), {
        latitude: 59.99999,
        longitude: 30.99999,
      });
      const rejectedOutcome = await pipeline.captureFromVideo(
        createReadyVideo(),
        pos2,
      );
      expect(rejectedOutcome).toBe('rejected-busy');
      expect(idIdx).toBe(1);
      expect(pipeline.getState().queueCount).toBe(1);

      // Завершаем рендер 1.
      render1Deferred.resolve();
      await waitForCondition(() => !pipeline.isBusy());
      expect(pipeline.getState().isCanvasBusy).toBe(false);

      // Следующий спуск принимается и сохраняется со своим ID, временем и координатами.
      const outcome2 = await pipeline.captureFromVideo(createReadyVideo(), pos2);
      expect(outcome2).toBe('accepted');
      await waitForCondition(() => !pipeline.isBusy());

      const meta1 = await db.getPhotoMetadata('frame-1');
      const meta2 = await db.getPhotoMetadata('frame-2');
      expect(meta1).toBeDefined();
      expect(meta2).toBeDefined();
      expect(meta1?.capturedAtEpochMs).toBe(t1.getTime());
      expect(meta1?.position?.latitude).toBe(55.11111);
      expect(meta2?.capturedAtEpochMs).toBe(t2.getTime());
      expect(meta2?.position?.latitude).toBe(59.99999);
    });
  });

  describe('Дефект 5: Web Locks API (отсутствие, чужой черновик, SecurityError и восстановление)', () => {
    it('при отсутствии Web Locks API (navigator.locks === undefined) сохраняет снимок через fallback-аренду', async () => {
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        writable: true,
        value: undefined,
      });

      const fixedDate = new Date('2026-12-21T14:00:00.000Z');
      const pipeline = new CapturePipeline({
        db,
        sync: createDisconnectedSync(),
        canvasPool: new SingleCanvasPool(createMockCanvas),
        now: () => fixedDate,
        renderPhoto: vi.fn(async () => ({
          jpegBlob: new Blob(['fallback-lease-jpeg'], { type: 'image/jpeg' }),
          thumbnailBlob: new Blob(['fallback-lease-thumb'], { type: 'image/jpeg' }),
          width: 1920,
          height: 1080,
        })),
        generateId: () => 'photo-no-weblocks',
      });
      activePipelines.push(pipeline);

      const outcome = await pipeline.captureFromVideo(
        createReadyVideo(),
        createValidPosition(fixedDate.getTime()),
      );
      expect(outcome).toBe('accepted');

      await waitForCondition(
        () => pipeline.getState().statusMessage === 'Сохранено в GeoProof',
      );

      expect(pipeline.getState().failure).toBeNull();
      expect(await db.getPhotoMetadata('photo-no-weblocks')).toBeDefined();
      expect(await db.getDraft('photo-no-weblocks')).toBeUndefined();
    });

    it('при занятом другим окном черновике (ifAvailable: true возвращает null) recoverDrafts пропускает его без ошибок и дубликатов', async () => {
      const ts = captureTimestamp(new Date('2026-12-21T14:10:00.000Z'));
      await db.putDraft({
        id: 'draft-held-by-other',
        cleanBlob: new Blob(['other-tab-clean'], { type: 'image/png' }),
        width: 1280,
        height: 720,
        timestamp: ts,
        position: createValidPosition(ts.capturedAtEpochMs),
        positionAgeMs: 1_500,
        addressMode: 'disabled',
        draftFormatVersion: 1,
        createdAtEpochMs: ts.capturedAtEpochMs,
      });

      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        writable: true,
        value: {
          request: vi.fn(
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

              if (name === 'geoproof:draft:draft-held-by-other' && options.ifAvailable) {
                return await callback(null);
              }
              return await callback({ name, mode: options.mode ?? 'exclusive' });
            },
          ),
        } as unknown as LockManager,
      });

      const renderPhoto = vi.fn();
      const pipeline = new CapturePipeline({
        db,
        sync: createDisconnectedSync(),
        canvasPool: new SingleCanvasPool(createMockCanvas),
        renderPhoto,
      });
      activePipelines.push(pipeline);

      await pipeline.recoverDrafts();

      expect(renderPhoto).not.toHaveBeenCalled();
      expect(pipeline.getState().failure).toBeNull();
      expect(pipeline.getState().isRecovering).toBe(false);
      expect(await db.getDraft('draft-held-by-other')).toBeDefined();
      expect(await db.getPhotoMetadata('draft-held-by-other')).toBeUndefined();
    });

    it('при SecurityError в navigator.locks.request для geoproof:draft:* не даёт unhandled rejection, сохраняет JPEG в памяти, 0 Geoapify и позволяет повторить запись без дубликатов', async () => {
      await persistAddressConsent(db, true, true);

      const unhandledRejections: unknown[] = [];
      const onWindowUnhandled = (event: PromiseRejectionEvent): void => {
        unhandledRejections.push(event.reason);
      };
      const nodeProcess = (
        globalThis as unknown as {
          process?: {
            on: (ev: string, fn: (reason: unknown) => void) => void;
            off: (ev: string, fn: (reason: unknown) => void) => void;
          };
        }
      ).process;
      const onProcessUnhandled = (reason: unknown): void => {
        unhandledRejections.push(reason);
      };
      window.addEventListener('unhandledrejection', onWindowUnhandled);
      nodeProcess?.on('unhandledRejection', onProcessUnhandled);

      try {
        const rejectDraftLocks = {
          request: vi.fn(
            async (
              name: string,
              optionsOrCb: LockOptions | LockGrantedCallback,
              maybeCb?: LockGrantedCallback,
            ): Promise<unknown> => {
              if (name.startsWith('geoproof:draft:')) {
                throw new DOMException('Blocked', 'SecurityError');
              }
              const callback: LockGrantedCallback =
                typeof optionsOrCb === 'function'
                  ? optionsOrCb
                  : (maybeCb as LockGrantedCallback);
              return await callback({ name, mode: 'shared' });
            },
          ),
        } as unknown as LockManager;

        Object.defineProperty(navigator, 'locks', {
          configurable: true,
          writable: true,
          value: rejectDraftLocks,
        });

        const reverseGeocode = vi.fn<typeof reverseGeocodeGeoapify>(async () => ({
          status: 'resolved',
          address: {
            displayText: 'Москва, Тестовая ул., 1',
            attributionText: '© OpenStreetMap contributors · Geoapify',
          },
        }));

        const ids = ['photo-lock-err-1', 'photo-lock-ok-2'];
        let idIdx = 0;
        const dates = [
          new Date('2026-12-21T15:00:00.000Z'),
          new Date('2026-12-21T15:01:00.000Z'),
        ];
        let currentDate = dates[0];

        const pipeline = new CapturePipeline({
          db,
          sync: createDisconnectedSync(),
          canvasPool: new SingleCanvasPool(createMockCanvas),
          now: () => currentDate,
          reverseGeocode,
          isOnline: () => true,
          getApiKey: () => 'synthetic-geoapify-key',
          renderPhoto: vi.fn(async () => ({
            jpegBlob: new Blob(['in-memory-jpeg'], { type: 'image/jpeg' }),
            thumbnailBlob: new Blob(['in-memory-thumb'], { type: 'image/jpeg' }),
            width: 1920,
            height: 1080,
          })),
          generateId: () => ids[idIdx++] ?? `extra-${idIdx}`,
        });
        activePipelines.push(pipeline);
        pipeline.setAddressEnabled(true, false);

        const outcome1 = await pipeline.captureFromVideo(
          createReadyVideo(),
          createValidPosition(dates[0].getTime()),
        );
        expect(outcome1).toBe('accepted');

        await waitForCondition(() => pipeline.getState().failure !== null);

        const failure = pipeline.getState().failure;
        expect(pipeline.getState().queueCount).toBe(0);
        expect(failure?.stage).toBe('lock');
        expect(failure?.errorName).toBe('SecurityError');
        expect(failure?.finalJpegBlob).not.toBeNull();
        expect(reverseGeocode).toHaveBeenCalledTimes(0);

        // Повтор при всё ещё неисправных Web Locks остаётся безопасным.
        await pipeline.retryFailure();
        expect(pipeline.getState().failure?.stage).toBe('lock');
        expect(pipeline.getState().failure?.errorName).toBe('SecurityError');
        expect(pipeline.getState().failure?.finalJpegBlob).not.toBeNull();
        expect(await db.getAllPhotoMetadata()).toHaveLength(0);

        // Восстанавливаем рабочий Web Locks API и повторяем запись.
        Object.defineProperty(navigator, 'locks', {
          configurable: true,
          writable: true,
          value: createWorkingMockLocks(),
        });

        await pipeline.retryFailure();

        expect(pipeline.getState().failure).toBeNull();
        expect(pipeline.getState().statusMessage).toBe('Сохранено в GeoProof');
        const allAfterRetry = await db.getAllPhotoMetadata();
        expect(allAfterRetry).toHaveLength(1);
        expect(allAfterRetry[0]?.id).toBe('photo-lock-err-1');
        expect(await db.getDraft('photo-lock-err-1')).toBeUndefined();

        // Следующий снимок проходит штатно без дубликатов.
        currentDate = dates[1];
        const outcome2 = await pipeline.captureFromVideo(
          createReadyVideo(),
          createValidPosition(dates[1].getTime()),
        );
        expect(outcome2).toBe('accepted');
        await waitForCondition(() => !pipeline.isBusy());

        const allFinal = await db.getAllPhotoMetadata();
        expect(allFinal).toHaveLength(2);
        expect(new Set(allFinal.map((p) => p.id))).toEqual(
          new Set(['photo-lock-err-1', 'photo-lock-ok-2']),
        );

        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        expect(unhandledRejections).toHaveLength(0);
      } finally {
        window.removeEventListener('unhandledrejection', onWindowUnhandled);
        nodeProcess?.off('unhandledRejection', onProcessUnhandled);
      }
    });

    it('подтверждённый отказ (discardFailureConfirmed) из состояния lock очищает сбой и позволяет выполнить следующий снимок', async () => {
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        writable: true,
        value: {
          request: vi.fn(
            async (
              name: string,
              optionsOrCb: LockOptions | LockGrantedCallback,
              maybeCb?: LockGrantedCallback,
            ): Promise<unknown> => {
              if (name.startsWith('geoproof:draft:')) {
                throw new DOMException('Blocked', 'SecurityError');
              }
              const callback: LockGrantedCallback =
                typeof optionsOrCb === 'function'
                  ? optionsOrCb
                  : (maybeCb as LockGrantedCallback);
              return await callback({ name, mode: 'shared' });
            },
          ),
        } as unknown as LockManager,
      });

      const ids = ['photo-discard-1', 'photo-after-discard-2'];
      let idIdx = 0;
      const dates = [
        new Date('2026-12-21T16:00:00.000Z'),
        new Date('2026-12-21T16:01:00.000Z'),
      ];
      let currentDate = dates[0];

      const pipeline = new CapturePipeline({
        db,
        sync: createDisconnectedSync(),
        canvasPool: new SingleCanvasPool(createMockCanvas),
        now: () => currentDate,
        renderPhoto: vi.fn(async () => ({
          jpegBlob: new Blob(['discard-jpeg'], { type: 'image/jpeg' }),
          thumbnailBlob: new Blob(['discard-thumb'], { type: 'image/jpeg' }),
          width: 1920,
          height: 1080,
        })),
        generateId: () => ids[idIdx++] ?? `extra-${idIdx}`,
      });
      activePipelines.push(pipeline);

      const outcome1 = await pipeline.captureFromVideo(
        createReadyVideo(),
        createValidPosition(dates[0].getTime()),
      );
      expect(outcome1).toBe('accepted');

      await waitForCondition(() => pipeline.getState().failure !== null);
      expect(pipeline.getState().failure?.stage).toBe('lock');

      await pipeline.discardFailureConfirmed();

      expect(pipeline.getState().failure).toBeNull();
      expect(pipeline.getState().queueCount).toBe(0);
      expect(pipeline.isBusy()).toBe(false);
      expect(await db.getAllPhotoMetadata()).toHaveLength(0);

      // Восстанавливаем Web Locks и снимаем следующий кадр.
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        writable: true,
        value: createWorkingMockLocks(),
      });

      currentDate = dates[1];
      const outcome2 = await pipeline.captureFromVideo(
        createReadyVideo(),
        createValidPosition(dates[1].getTime()),
      );
      expect(outcome2).toBe('accepted');
      await waitForCondition(() => !pipeline.isBusy());

      const allSaved = await db.getAllPhotoMetadata();
      expect(allSaved).toHaveLength(1);
      expect(allSaved[0]?.id).toBe('photo-after-discard-2');
    });
  });

  describe('Раунд 2 · Дефект 1: отзыв согласия при одновременном отказе IndexedDB и localStorage', () => {
    it('сохраняет отзыв в памяти при двойном QuotaExceededError, автозалечивает хранилища при восстановлении и возобновляет Geoapify только после нового явного согласия', async () => {
      const manager = new ConsentSessionManager();

      // 1. Включаем согласие в обычном режиме.
      const enabledRes = await manager.enableConsent(db, true);
      expect(enabledRes.ok).toBe(true);
      expect(enabledRes.effectiveEnabled).toBe(true);

      // 2. Имитируем двойной сбой: QuotaExceededError и в db.saveSettings, и в localStorage.setItem.
      const saveSettingsSpy = vi
        .spyOn(db, 'saveSettings')
        .mockRejectedValue(
          new DOMException('IDB quota exceeded', 'QuotaExceededError'),
        );
      const localSetItemSpy = vi
        .spyOn(Storage.prototype, 'setItem')
        .mockImplementation(() => {
          throw new DOMException(
            'localStorage quota exceeded',
            'QuotaExceededError',
          );
        });

      const revokeRes = await manager.revokeConsent(db, true);
      expect(revokeRes.ok).toBe(false);
      expect(revokeRes.effectiveEnabled).toBe(false);
      expect(revokeRes.persistedInDb).toBe(false);
      expect(revokeRes.fallbackSaved).toBe(false);
      expect(revokeRes.warningMessage).toBe(
        CONSENT_REVOCATION_MEMORY_ONLY_WARNING,
      );
      expect(revokeRes.warningMessage).toMatch(/закрытии или перезагрузке/i);

      // 3. Пока оба хранилища всё ещё недоступны: visibilitychange (hidden -> visible) вызывает syncAndHealConsent.
      const syncWhileBroken = await manager.syncAndHealConsent(db, true);
      expect(syncWhileBroken.superseded).toBe(false);
      expect(syncWhileBroken.addressEnabled).toBe(false);
      expect(syncWhileBroken.pendingSync).toBe(true);
      expect(syncWhileBroken.warningMessage).toMatch(
        /закрытии или перезагрузке/i,
      );

      const reverseGeocode = vi.fn<typeof reverseGeocodeGeoapify>(async () => ({
        status: 'resolved',
        address: {
          displayText: 'Москва, ул. Строителей, 12',
          attributionText: '© OpenStreetMap contributors · Geoapify',
        },
      }));
      const renderPhoto = vi.fn(async () => ({
        jpegBlob: new Blob(['jpeg-data'], { type: 'image/jpeg' }),
        thumbnailBlob: new Blob(['thumb-data'], { type: 'image/jpeg' }),
        width: 1920,
        height: 1080,
      }));

      const t1 = new Date('2026-12-21T17:00:00.000Z');
      const pipeline1 = new CapturePipeline({
        db,
        sync: createDisconnectedSync(),
        canvasPool: new SingleCanvasPool(createMockCanvas),
        now: () => t1,
        reverseGeocode,
        isOnline: () => true,
        getApiKey: () => 'synthetic-geoapify-key',
        renderPhoto,
        generateId: () => 'photo-double-fail-1',
        forceFallbackLease: true,
        verifyAddressConsent: () => manager.verifyForGeocode(db, true),
      });
      activePipelines.push(pipeline1);
      // Даже если бы пайплайн ошибочно считал флаг включённым, verifyForGeocode обязан заблокировать запрос.
      pipeline1.setAddressEnabled(true, false);

      expect(
        await pipeline1.captureFromVideo(
          createReadyVideo(),
          createValidPosition(t1.getTime()),
        ),
      ).toBe('accepted');
      await waitForCondition(() => !pipeline1.isBusy());

      expect(reverseGeocode).toHaveBeenCalledTimes(0);
      expect((await db.getPhotoMetadata('photo-double-fail-1'))?.addressStatus).toBe(
        'disabled',
      );

      // 4. Восстанавливаем оба хранилища -> syncAndHealConsent автозалечивает БД и localStorage.
      saveSettingsSpy.mockRestore();
      localSetItemSpy.mockRestore();

      const syncHealed = await manager.syncAndHealConsent(db, true);
      expect(syncHealed.superseded).toBe(false);
      expect(syncHealed.addressEnabled).toBe(false);
      expect(syncHealed.pendingSync).toBe(false);
      expect(syncHealed.warningMessage).toBeNull();
      expect((await db.getSettings()).addressEnabled).toBe(false);
      expect(readLocalConsentMarker()?.addressEnabled).toBe(false);
      expect(readLocalConsentMarker()?.forceDisabled).toBe(false);

      const t2 = new Date('2026-12-21T17:01:00.000Z');
      const pipeline2 = new CapturePipeline({
        db,
        sync: createDisconnectedSync(),
        canvasPool: new SingleCanvasPool(createMockCanvas),
        now: () => t2,
        reverseGeocode,
        isOnline: () => true,
        getApiKey: () => 'synthetic-geoapify-key',
        renderPhoto,
        generateId: () => 'photo-after-heal-2',
        forceFallbackLease: true,
        verifyAddressConsent: () => manager.verifyForGeocode(db, true),
      });
      activePipelines.push(pipeline2);
      pipeline2.setAddressEnabled(false, false);

      expect(
        await pipeline2.captureFromVideo(
          createReadyVideo(),
          createValidPosition(t2.getTime()),
        ),
      ).toBe('accepted');
      await waitForCondition(() => !pipeline2.isBusy());
      expect(reverseGeocode).toHaveBeenCalledTimes(0);

      // 5. Имитация перезагрузки (новый ConsentSessionManager + resolveEffectiveAddressConsent).
      const reloadedManager = new ConsentSessionManager();
      const effectiveReload = await resolveEffectiveAddressConsent(db, true);
      expect(effectiveReload.addressEnabled).toBe(false);
      expect(effectiveReload.pendingSync).toBe(false);

      const syncReload = await reloadedManager.syncAndHealConsent(db, true);
      expect(syncReload.addressEnabled).toBe(false);
      expect(syncReload.warningMessage).toBeNull();

      const t3 = new Date('2026-12-21T17:02:00.000Z');
      const pipeline3 = new CapturePipeline({
        db,
        sync: createDisconnectedSync(),
        canvasPool: new SingleCanvasPool(createMockCanvas),
        now: () => t3,
        reverseGeocode,
        isOnline: () => true,
        getApiKey: () => 'synthetic-geoapify-key',
        renderPhoto,
        generateId: () => 'photo-after-reload-3',
        forceFallbackLease: true,
        verifyAddressConsent: () => reloadedManager.verifyForGeocode(db, true),
      });
      activePipelines.push(pipeline3);
      pipeline3.setAddressEnabled(syncReload.addressEnabled, false);

      expect(
        await pipeline3.captureFromVideo(
          createReadyVideo(),
          createValidPosition(t3.getTime()),
        ),
      ).toBe('accepted');
      await waitForCondition(() => !pipeline3.isBusy());
      expect(reverseGeocode).toHaveBeenCalledTimes(0);

      // 6. Новое явное включение согласия сохраняет true и возобновляет Geoapify.
      const reEnableRes = await reloadedManager.enableConsent(db, true);
      expect(reEnableRes.ok).toBe(true);
      expect(reEnableRes.effectiveEnabled).toBe(true);
      expect(reEnableRes.persistedInDb).toBe(true);
      expect((await db.getSettings()).addressEnabled).toBe(true);

      const t4 = new Date('2026-12-21T17:03:00.000Z');
      const pipeline4 = new CapturePipeline({
        db,
        sync: createDisconnectedSync(),
        canvasPool: new SingleCanvasPool(createMockCanvas),
        now: () => t4,
        reverseGeocode,
        isOnline: () => true,
        getApiKey: () => 'synthetic-geoapify-key',
        renderPhoto,
        generateId: () => 'photo-after-explicit-enable-4',
        forceFallbackLease: true,
        verifyAddressConsent: () => reloadedManager.verifyForGeocode(db, true),
      });
      activePipelines.push(pipeline4);
      pipeline4.setAddressEnabled(true, false);

      expect(
        await pipeline4.captureFromVideo(
          createReadyVideo(),
          createValidPosition(t4.getTime()),
        ),
      ).toBe('accepted');
      await waitForCondition(() => !pipeline4.isBusy());

      expect(reverseGeocode).toHaveBeenCalledTimes(1);
      const saved4 = await db.getPhotoMetadata('photo-after-explicit-enable-4');
      expect(saved4?.addressStatus).toBe('resolved');
      expect(saved4?.address?.displayText).toBe('Москва, ул. Строителей, 12');
    });

    it('запоздалое завершение старого enableConsent после более нового revokeConsent помечается superseded и автоматически откатывает true обратно в false в БД', async () => {
      const manager = new ConsentSessionManager();
      const origSaveSettings = db.saveSettings.bind(db);
      const staleEnableDeferred = createDeferred<void>();
      let interceptFirstEnable = true;

      vi.spyOn(db, 'saveSettings').mockImplementation(async (patch) => {
        if (interceptFirstEnable && patch.addressEnabled === true) {
          interceptFirstEnable = false;
          await staleEnableDeferred.promise;
        }
        return origSaveSettings(patch);
      });

      // Запускаем включение, которое «зависает» до более нового отзыва.
      const staleEnablePromise = manager.enableConsent(db, true);

      // Пользователь отзывает согласие, пока старое включение ещё не завершилось.
      const revokeRes = await manager.revokeConsent(db, true);
      expect(revokeRes.superseded).toBe(false);
      expect(revokeRes.ok).toBe(true);
      expect(revokeRes.effectiveEnabled).toBe(false);

      // Теперь старое включение всё же записывает true в БД и завершается.
      staleEnableDeferred.resolve();
      const staleEnableRes = await staleEnablePromise;

      expect(staleEnableRes.superseded).toBe(true);
      expect(staleEnableRes.ok).toBe(false);
      expect(staleEnableRes.effectiveEnabled).toBe(false);

      // Менеджер обязан откатить запоздалую запись true обратно в false.
      expect((await db.getSettings()).addressEnabled).toBe(false);
      expect(await manager.verifyForGeocode(db, true)).toBe(false);
      expect(manager.isRevocationPending()).toBe(false);
    });
  });

  describe('Раунд 2 · Дефект 2: отказ Web Locks (SecurityError) для всех имён с предохранителем', () => {
    it('при SecurityError для всех имён (предохранитель 100 попыток) число попыток geoproof:busy стабилизируется на 1, таймеры выполняются, statusMessage === null, кадр доступен в памяти и сохраняется при повторе без дубликатов', async () => {
      const fallbackLocks = createWorkingMockLocks();
      const attemptsByName = new Map<string, number>();

      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        writable: true,
        value: {
          request: vi.fn(
            (
              name: string,
              optionsOrCb: LockOptions | LockGrantedCallback,
              maybeCb?: LockGrantedCallback,
            ): Promise<unknown> => {
              const count = (attemptsByName.get(name) ?? 0) + 1;
              attemptsByName.set(name, count);
              if (count <= 100) {
                return Promise.reject(
                  new DOMException('Web Locks blocked', 'SecurityError'),
                );
              }
              return fallbackLocks.request(
                name,
                optionsOrCb as LockOptions,
                maybeCb as LockGrantedCallback,
              );
            },
          ),
        } as unknown as LockManager,
      });

      const ids = ['photo-all-locks-1', 'photo-all-locks-2'];
      let idIdx = 0;
      const dates = [
        new Date('2026-12-21T18:00:00.000Z'),
        new Date('2026-12-21T18:01:00.000Z'),
      ];
      let currentDate = dates[0];

      const pipeline = new CapturePipeline({
        db,
        sync: createDisconnectedSync(),
        canvasPool: new SingleCanvasPool(createMockCanvas),
        now: () => currentDate,
        renderPhoto: vi.fn(async () => ({
          jpegBlob: new Blob(['all-locks-jpeg'], { type: 'image/jpeg' }),
          thumbnailBlob: new Blob(['all-locks-thumb'], { type: 'image/jpeg' }),
          width: 1920,
          height: 1080,
        })),
        generateId: () => ids[idIdx++] ?? `extra-${idIdx}`,
      });
      activePipelines.push(pipeline);

      const outcome1 = await pipeline.captureFromVideo(
        createReadyVideo(),
        createValidPosition(dates[0].getTime()),
      );
      expect(outcome1).toBe('accepted');

      await waitForCondition(() => pipeline.getState().failure !== null);

      // Проверяем отсутствие микротаск-голодания: таймер setTimeout выполняется штатно.
      let timerFired = false;
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          timerFired = true;
          resolve();
        }, 25);
      });
      expect(timerFired).toBe(true);

      const busyAttempts = attemptsByName.get(LOCK_NAMES.BUSY) ?? 0;
      const draftAttempts = attemptsByName.get('geoproof:draft:photo-all-locks-1') ?? 0;
      expect(busyAttempts).toBe(1);
      expect(busyAttempts).toBeLessThan(5);
      expect(draftAttempts).toBe(1);

      expect(pipeline.getState().failure?.stage).toBe('lock');
      expect(pipeline.getState().failure?.errorName).toBe('SecurityError');
      expect(pipeline.getState().statusMessage).toBeNull();
      expect(pipeline.getState().failure?.finalJpegBlob).not.toBeNull();

      // Восстанавливаем Web Locks и повторяем запись — ровно 1 снимок, 0 дубликатов.
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        writable: true,
        value: createWorkingMockLocks(),
      });

      await pipeline.retryFailure();
      expect(pipeline.getState().failure).toBeNull();
      expect(pipeline.getState().statusMessage).toBe('Сохранено в GeoProof');
      expect(await db.getAllPhotoMetadata()).toHaveLength(1);
      expect(await db.getDraft('photo-all-locks-1')).toBeUndefined();

      // Следующий снимок проходит без ошибок.
      currentDate = dates[1];
      const outcome2 = await pipeline.captureFromVideo(
        createReadyVideo(),
        createValidPosition(dates[1].getTime()),
      );
      expect(outcome2).toBe('accepted');
      await waitForCondition(() => !pipeline.isBusy());

      const allFinal = await db.getAllPhotoMetadata();
      expect(allFinal).toHaveLength(2);
      expect(new Set(allFinal.map((p) => p.id))).toEqual(
        new Set(['photo-all-locks-1', 'photo-all-locks-2']),
      );
    });

    it('при SecurityError только для geoproof:busy (черновики работают) число попыток geoproof:busy стабилизируется на 1, а снимок штатно сохраняется в IndexedDB', async () => {
      const workingLocks = createWorkingMockLocks();
      const attemptsByName = new Map<string, number>();

      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        writable: true,
        value: {
          request: vi.fn(
            (
              name: string,
              optionsOrCb: LockOptions | LockGrantedCallback,
              maybeCb?: LockGrantedCallback,
            ): Promise<unknown> => {
              const count = (attemptsByName.get(name) ?? 0) + 1;
              attemptsByName.set(name, count);
              if (name === LOCK_NAMES.BUSY && count <= 100) {
                return Promise.reject(
                  new DOMException('Busy lock blocked', 'SecurityError'),
                );
              }
              return workingLocks.request(
                name,
                optionsOrCb as LockOptions,
                maybeCb as LockGrantedCallback,
              );
            },
          ),
        } as unknown as LockManager,
      });

      const fixedDate = new Date('2026-12-21T18:10:00.000Z');
      const pipeline = new CapturePipeline({
        db,
        sync: createDisconnectedSync(),
        canvasPool: new SingleCanvasPool(createMockCanvas),
        now: () => fixedDate,
        renderPhoto: vi.fn(async () => ({
          jpegBlob: new Blob(['busy-err-jpeg'], { type: 'image/jpeg' }),
          thumbnailBlob: new Blob(['busy-err-thumb'], { type: 'image/jpeg' }),
          width: 1920,
          height: 1080,
        })),
        generateId: () => 'photo-busy-only-err',
      });
      activePipelines.push(pipeline);

      const outcome = await pipeline.captureFromVideo(
        createReadyVideo(),
        createValidPosition(fixedDate.getTime()),
      );
      expect(outcome).toBe('accepted');

      await waitForCondition(() => !pipeline.isBusy());
      await new Promise<void>((resolve) => setTimeout(resolve, 25));

      expect(attemptsByName.get(LOCK_NAMES.BUSY)).toBe(1);
      expect(pipeline.getState().failure).toBeNull();
      expect(pipeline.getState().statusMessage).toBe('Сохранено в GeoProof');
      expect(await db.getPhotoMetadata('photo-busy-only-err')).toBeDefined();
      expect(await db.getDraft('photo-busy-only-err')).toBeUndefined();
    });
  });
});
