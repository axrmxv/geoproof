import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CapturePipeline } from '../../src/capture/pipeline';
import { captureTimestamp } from '../../src/capture/time';
import { SingleCanvasPool } from '../../src/imaging/canvas-pool';
import type { reverseGeocodeDaData } from '../../src/platform/dadata';
import { GeoProofDB } from '../../src/storage/db';
import { CrossTabSync } from '../../src/storage/locks';
import type {
  DraftRecord,
  GeocoderResult,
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
      throw new Error('Истекло время ожидания условия в интеграционном тесте.');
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

describe('CapturePipeline integration', () => {
  let db: GeoProofDB;
  let sync: CrossTabSync;
  let dbName: string;
  let activePipelines: CapturePipeline[] = [];

  beforeEach(async () => {
    dbName = `geoproof-pipeline-test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    db = new GeoProofDB({ dbName });
    await db.open();
    sync = new CrossTabSync(`geoproof-sync-test-${dbName}`);
    activePipelines = [];
  });

  afterEach(() => {
    for (const p of activePipelines) {
      p.dispose();
    }
    activePipelines = [];
    sync.close();
    db.close();
    vi.restoreAllMocks();
  });

  it('выполняет полный цикл A → DaData → рендер → B с верным порядком и статусом после tx.done', async () => {
    const fixedDate = new Date('2026-12-21T09:41:08.125Z');
    const geocodeDeferred = createDeferred<GeocoderResult>();
    const orderEvents: string[] = [];

    const origPutDraft = db.putDraft.bind(db);
    vi.spyOn(db, 'putDraft').mockImplementation(async (draft) => {
      orderEvents.push('tx-a:start');
      await origPutDraft(draft);
      orderEvents.push('tx-a:done');
    });

    const origCommit = db.commitPhotoFromDraft.bind(db);
    vi.spyOn(db, 'commitPhotoFromDraft').mockImplementation(async (params) => {
      orderEvents.push('tx-b:start');
      const res = await origCommit(params);
      orderEvents.push('tx-b:done');
      return res;
    });

    let draftPresentDuringGeocode = false;
    let statusDuringGeocode: string | null = null;
    const reverseGeocode = vi.fn(async () => {
      orderEvents.push('geocode:start');
      const existingDraft = await db.getDraft('photo-1');
      draftPresentDuringGeocode = existingDraft !== undefined;
      statusDuringGeocode = pipeline.getState().statusMessage;
      const result = await geocodeDeferred.promise;
      orderEvents.push('geocode:done');
      return result;
    });

    const renderedInputs: StampInput[] = [];
    const renderPhoto = vi.fn(async (_blob: Blob, stampInput: StampInput) => {
      orderEvents.push('render');
      renderedInputs.push(stampInput);
      return {
        jpegBlob: new Blob(['final-jpeg-bytes'], { type: 'image/jpeg' }),
        thumbnailBlob: new Blob(['thumb-jpeg-bytes'], { type: 'image/jpeg' }),
        width: 1920,
        height: 1080,
      };
    });

    const pipeline = new CapturePipeline({
      db,
      sync,
      canvasPool: new SingleCanvasPool(createMockCanvas),
      now: () => fixedDate,
      reverseGeocode,
      isOnline: () => true,
      renderPhoto,
      generateId: () => 'photo-1',
      forceFallbackLease: true,
    });
    activePipelines.push(pipeline);
    pipeline.setAddressEnabled(true, false);

    const outcome = await pipeline.captureFromVideo(
      createReadyVideo(),
      createValidPosition(fixedDate.getTime()),
    );
    expect(outcome).toBe('accepted');

    await waitForCondition(() => reverseGeocode.mock.calls.length === 1);

    // Черновик уже записан в БД ДО запроса DaData, а статус ещё не "Сохранено в GeoProof".
    expect(draftPresentDuringGeocode).toBe(true);
    expect(statusDuringGeocode).not.toBe('Сохранено в GeoProof');
    expect(await db.getPhotoMetadata('photo-1')).toBeUndefined();

    geocodeDeferred.resolve({
      status: 'resolved',
      address: {
        displayText: 'Москва, ул. Строителей, 12',
        city: 'Москва',
        street: 'ул. Строителей',
        housenumber: '12',
        attributionText: 'DaData',
      },
    });

    await waitForCondition(
      () => pipeline.getState().statusMessage === 'Сохранено в GeoProof',
    );

    expect(orderEvents).toEqual([
      'tx-a:start',
      'tx-a:done',
      'geocode:start',
      'geocode:done',
      'render',
      'tx-b:start',
      'tx-b:done',
    ]);
    expect(reverseGeocode).toHaveBeenCalledTimes(1);
    expect(renderedInputs[0]?.addressStatus).toBe('resolved');
    expect(renderedInputs[0]?.address?.displayText).toBe('Москва, ул. Строителей, 12');

    // После транзакции B черновик удалён, а все три таблицы заполнены.
    expect(await db.getDraft('photo-1')).toBeUndefined();
    const savedMeta = await db.getPhotoMetadata('photo-1');
    expect(savedMeta?.addressStatus).toBe('resolved');
    expect(savedMeta?.address?.displayText).toBe('Москва, ул. Строителей, 12');
    expect(await db.getImageBlob('photo-1')).toBeDefined();
    expect(await db.getThumbnailBlob('photo-1')).toBeDefined();
    expect(pipeline.getState().lastSavedPhoto?.metadata.id).toBe('photo-1');
    expect(pipeline.isBusy()).toBe(false);
  });

  it.each([12, 85])('исключает геоданные до записи черновика при точности ±%i м', async (accuracy) => {
    const now = new Date('2026-12-31T23:59:59.125Z');
    const timestamp = captureTimestamp(now);
    const putDraft = vi.spyOn(db, 'putDraft');
    const reverseGeocode = vi.fn<typeof reverseGeocodeDaData>();
    const renderPhoto = vi.fn(async (_blob: Blob, _input: StampInput) => ({
      jpegBlob: new Blob(['jpeg'], { type: 'image/jpeg' }),
      thumbnailBlob: new Blob(['thumb'], { type: 'image/jpeg' }),
      width: 1920,
      height: 1080,
    }));
    const pipeline = new CapturePipeline({
      db, sync, reverseGeocode, renderPhoto,
      canvasPool: new SingleCanvasPool(createMockCanvas),
      now: () => now,
      isOnline: () => true,
      generateId: () => 'without-geo',
      forceFallbackLease: true,
    });
    activePipelines.push(pipeline);
    pipeline.setAddressEnabled(true, false);

    const position = createValidPosition(now.getTime(), { accuracy });
    if (accuracy === 12) {
      expect(await pipeline.captureFromVideo(createReadyVideo(), position, {
        forceNoCoords: true,
      })).toBe('accepted');
    } else {
      expect(await pipeline.captureFromVideo(createReadyVideo(), position)).toBe('needs-confirmation');
      now.setTime(now.getTime() + 60_000);
      await pipeline.confirmPendingCapture('without-coords');
    }

    await waitForCondition(() => pipeline.getState().lastSavedPhoto !== null);
    expect(putDraft.mock.calls[0][0]).toMatchObject({
      timestamp, position: null, positionAgeMs: null, addressMode: 'no-coords',
    });
    const stamp = { timestamp, omitLocation: true, position: null, address: null, addressStatus: 'no-coords' };
    expect(renderPhoto.mock.calls[0][1]).toEqual(stamp);
    expect(await db.getPhotoMetadata('without-geo')).toMatchObject({
      ...stamp, positionAgeMs: null, fileName: timestamp.fileName,
    });
    expect(reverseGeocode).not.toHaveBeenCalled();
  });

  it('отменяет запрос DaData при отзыве согласия и игнорирует поздний ответ', async () => {
    const fixedDate = new Date('2026-12-21T10:00:00.000Z');
    const geocodeDeferred = createDeferred<GeocoderResult>();
    let capturedSignal: AbortSignal | undefined;

    const reverseGeocode = vi.fn(async (params: { signal?: AbortSignal }) => {
      capturedSignal = params.signal;
      return geocodeDeferred.promise;
    });

    const renderPhoto = vi.fn(async (_blob: Blob, _stampInput: StampInput) => ({
      jpegBlob: new Blob(['jpeg-no-addr'], { type: 'image/jpeg' }),
      thumbnailBlob: new Blob(['thumb-no-addr'], { type: 'image/jpeg' }),
      width: 1280,
      height: 720,
    }));

    const pipeline = new CapturePipeline({
      db,
      sync,
      canvasPool: new SingleCanvasPool(createMockCanvas),
      now: () => fixedDate,
      reverseGeocode,
      isOnline: () => true,
      renderPhoto,
      generateId: () => 'photo-revoked',
      forceFallbackLease: true,
    });
    activePipelines.push(pipeline);
    pipeline.setAddressEnabled(true, false);

    const outcome = await pipeline.captureFromVideo(
      createReadyVideo(),
      createValidPosition(fixedDate.getTime()),
    );
    expect(outcome).toBe('accepted');

    await waitForCondition(() => reverseGeocode.mock.calls.length === 1);

    // Пользователь отключает адрес во время сетевого запроса.
    pipeline.setAddressEnabled(false, false);
    expect(capturedSignal?.aborted).toBe(true);

    // Имитируем поздний ответ, который всё равно пришёл с адресом.
    geocodeDeferred.resolve({
      status: 'resolved',
      address: {
        displayText: 'Москва, Поздняя ул., 99',
        attributionText: 'DaData',
      },
    });

    await waitForCondition(() => !pipeline.isBusy());

    const meta = await db.getPhotoMetadata('photo-revoked');
    expect(meta).toBeDefined();
    expect(meta?.addressStatus).toBe('disabled');
    expect(meta?.address).toBeNull();
    expect(renderPhoto.mock.calls[0]?.[1].addressStatus).toBe('disabled');
  });

  it('не смешивает переставленные ответы DaData для двух кадров с разными ID', async () => {
    const t1 = new Date('2026-12-21T11:00:01.000Z');
    const t2 = new Date('2026-12-21T11:00:02.000Z');
    const dates = [t1, t2];
    const ids = ['frame-1', 'frame-2'];
    let callIdx = 0;

    const deferred1 = createDeferred<GeocoderResult>();
    const deferred2 = createDeferred<GeocoderResult>();

    const reverseGeocode = vi.fn(async (params: { lat: number }) => {
      if (Math.abs(params.lat - 55.1) < 0.01) {
        return deferred1.promise;
      }
      return deferred2.promise;
    });

    const renderPhoto = vi.fn(async (_blob: Blob, _stampInput: StampInput) => ({
      jpegBlob: new Blob(['jpeg-bytes'], { type: 'image/jpeg' }),
      thumbnailBlob: new Blob(['thumb-bytes'], { type: 'image/jpeg' }),
      width: 1920,
      height: 1080,
    }));

    const pipeline = new CapturePipeline({
      db,
      sync,
      canvasPool: new SingleCanvasPool(createMockCanvas),
      now: () => dates[Math.min(callIdx, dates.length - 1)],
      reverseGeocode,
      isOnline: () => true,
      renderPhoto,
      generateId: () => {
        const id = ids[callIdx];
        callIdx += 1;
        return id;
      },
      forceFallbackLease: true,
    });
    activePipelines.push(pipeline);
    pipeline.setAddressEnabled(true, false);

    const r1 = await pipeline.captureFromVideo(
      createReadyVideo(),
      createValidPosition(t1.getTime(), { latitude: 55.1, longitude: 37.6 }),
    );
    expect(r1).toBe('accepted');

    const r2 = await pipeline.captureFromVideo(
      createReadyVideo(),
      createValidPosition(t2.getTime(), { latitude: 59.9, longitude: 30.3 }),
    );
    expect(r2).toBe('accepted');

    await waitForCondition(() => reverseGeocode.mock.calls.length === 2);

    // Второй кадр получает ответ РАНЬШЕ первого!
    deferred2.resolve({
      status: 'resolved',
      address: {
        displayText: 'Санкт-Петербург, Невский пр., 1',
        attributionText: 'DaData',
      },
    });

    await waitForCondition(() => pipeline.getState().lastSavedPhoto?.metadata.id === 'frame-2');

    // Теперь завершается первый кадр.
    deferred1.resolve({
      status: 'resolved',
      address: {
        displayText: 'Москва, Тверская ул., 5',
        attributionText: 'DaData',
      },
    });

    await waitForCondition(() => !pipeline.isBusy());

    const meta1 = await db.getPhotoMetadata('frame-1');
    const meta2 = await db.getPhotoMetadata('frame-2');

    expect(meta1?.position?.latitude).toBe(55.1);
    expect(meta1?.address?.displayText).toBe('Москва, Тверская ул., 5');

    expect(meta2?.position?.latitude).toBe(59.9);
    expect(meta2?.address?.displayText).toBe('Санкт-Петербург, Невский пр., 1');

    // Последним снимком остаётся более свежий frame-2.
    expect(pipeline.getState().lastSavedPhoto?.metadata.id).toBe('frame-2');
  });

  it('восстанавливает черновики без DaData, пропускает занятые другим окном и не зацикливается на нечитаемом', async () => {
    const ts1 = captureTimestamp(new Date('2026-12-21T08:00:00.000Z'));
    const ts2 = captureTimestamp(new Date('2026-12-21T08:01:00.000Z'));
    const ts3 = captureTimestamp(new Date('2026-12-21T08:02:00.000Z'));

    const validDraft: DraftRecord = {
      id: 'draft-ok',
      cleanBlob: new Blob(['valid-clean'], { type: 'image/png' }),
      width: 1280,
      height: 720,
      timestamp: ts1,
      position: createValidPosition(ts1.capturedAtEpochMs),
      positionAgeMs: 1_500,
      addressMode: 'enabled',
      draftFormatVersion: 1,
      createdAtEpochMs: ts1.capturedAtEpochMs,
      leaseTabId: 'crashed-tab',
      leaseToken: 1,
      leaseExpiresAt: Date.now() - 5_000, // просроченная аренда
    };

    const busyOtherTabDraft: DraftRecord = {
      id: 'draft-busy',
      cleanBlob: new Blob(['busy-clean'], { type: 'image/png' }),
      width: 1280,
      height: 720,
      timestamp: ts2,
      position: createValidPosition(ts2.capturedAtEpochMs),
      positionAgeMs: 1_500,
      addressMode: 'disabled',
      draftFormatVersion: 1,
      createdAtEpochMs: ts2.capturedAtEpochMs,
      leaseTabId: 'other-active-tab',
      leaseToken: 3,
      leaseExpiresAt: Date.now() + 60_000, // активная аренда другого окна
    };

    const corruptDraft: DraftRecord = {
      id: 'draft-corrupt',
      cleanBlob: new Blob([], { type: 'image/png' }), // пустой невалидный Blob
      width: 1280,
      height: 720,
      timestamp: ts3,
      position: null,
      positionAgeMs: null,
      addressMode: 'no-coords',
      draftFormatVersion: 1,
      createdAtEpochMs: ts3.capturedAtEpochMs,
    };

    await db.putDraft(validDraft);
    await db.putDraft(busyOtherTabDraft);
    await db.putDraft(corruptDraft);

    const reverseGeocode = vi.fn<typeof reverseGeocodeDaData>();
    const renderPhoto = vi.fn(async () => ({
      jpegBlob: new Blob(['recovered-jpeg'], { type: 'image/jpeg' }),
      thumbnailBlob: new Blob(['recovered-thumb'], { type: 'image/jpeg' }),
      width: 1280,
      height: 720,
    }));

    const pipeline = new CapturePipeline({
      db,
      sync,
      canvasPool: new SingleCanvasPool(createMockCanvas),
      reverseGeocode,
      isOnline: () => true,
      renderPhoto,
      forceFallbackLease: true,
    });
    activePipelines.push(pipeline);
    pipeline.setAddressEnabled(true, false);

    await pipeline.recoverDrafts();

    expect(reverseGeocode).not.toHaveBeenCalled();
    expect(renderPhoto).toHaveBeenCalledTimes(1);

    const recoveredMeta = await db.getPhotoMetadata('draft-ok');
    expect(recoveredMeta?.recovered).toBe(true);
    expect(recoveredMeta?.addressStatus).toBe('unavailable');
    expect(await db.getDraft('draft-ok')).toBeUndefined();

    // Черновик другого окна не тронут.
    expect(await db.getDraft('draft-busy')).toBeDefined();
    expect(await db.getPhotoMetadata('draft-busy')).toBeUndefined();

    // Нечитаемый черновик помечен и не вызывает бесконечный цикл при повторном вызове.
    expect(pipeline.getState().unreadableDraftIds).toContain('draft-corrupt');
    expect(await db.getDraft('draft-corrupt')).toBeDefined();

    await pipeline.recoverDrafts();
    expect(renderPhoto).toHaveBeenCalledTimes(1);
    expect(reverseGeocode).not.toHaveBeenCalled();

    const previewAddress = { displayText: 'Казань', attributionText: 'DaData' };
    await db.saveSettings({ daDataEnabled: true });
    await db.putDraft({ ...validDraft, id: 'preview-allowed', previewAddress });
    await db.putDraft({ ...validDraft, id: 'omitted', position: null, positionAgeMs: null,
      addressMode: 'no-coords', omitLocation: true });
    await pipeline.recoverDrafts();
    expect(await db.getPhotoMetadata('preview-allowed')).toMatchObject({
      addressStatus: 'resolved', address: previewAddress,
    });
    expect(await db.getPhotoMetadata('omitted')).toMatchObject({
      position: null, omitLocation: true, address: null,
    });

    await db.saveSettings({ daDataEnabled: false });
    await db.putDraft({ ...validDraft, id: 'preview-revoked', previewAddress });
    await pipeline.recoverDrafts();
    expect(await db.getPhotoMetadata('preview-revoked')).toMatchObject({
      addressStatus: 'disabled', address: null,
    });
    expect(reverseGeocode).not.toHaveBeenCalled();
  });

  it('обрабатывает QuotaExceededError в транзакции A: без DaData, JPEG в памяти и успешный повтор', async () => {
    const fixedDate = new Date('2026-12-21T12:00:00.000Z');
    const origPutDraft = db.putDraft.bind(db);
    let failOnce = true;

    vi.spyOn(db, 'putDraft').mockImplementation(async (draft) => {
      if (failOnce) {
        failOnce = false;
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return origPutDraft(draft);
    });

    const reverseGeocode = vi.fn<typeof reverseGeocodeDaData>();
    const renderPhoto = vi.fn(async () => ({
      jpegBlob: new Blob(['quota-a-jpeg'], { type: 'image/jpeg' }),
      thumbnailBlob: new Blob(['quota-a-thumb'], { type: 'image/jpeg' }),
      width: 1920,
      height: 1080,
    }));

    const pipeline = new CapturePipeline({
      db,
      sync,
      canvasPool: new SingleCanvasPool(createMockCanvas),
      now: () => fixedDate,
      reverseGeocode,
      isOnline: () => true,
      renderPhoto,
      generateId: () => 'photo-quota-a',
      forceFallbackLease: true,
    });
    activePipelines.push(pipeline);
    pipeline.setAddressEnabled(true, false);

    const outcome = await pipeline.captureFromVideo(
      createReadyVideo(),
      createValidPosition(fixedDate.getTime()),
    );
    expect(outcome).toBe('accepted');

    await waitForCondition(() => pipeline.getState().failure !== null);

    const failure = pipeline.getState().failure;
    expect(failure?.stage).toBe('tx-a');
    expect(failure?.isQuotaError).toBe(true);
    expect(failure?.draftSavedInDb).toBe(false);
    expect(failure?.finalJpegBlob).not.toBeNull();
    expect(reverseGeocode).not.toHaveBeenCalled();

    // Новый спуск заблокирован, пока есть нерешённый сбой.
    const blocked = await pipeline.captureFromVideo(
      createReadyVideo(),
      createValidPosition(fixedDate.getTime()),
    );
    expect(blocked).toBe('rejected-busy');

    // Повтор записи сохраняет кадр в A+B без повторного геокодера.
    await pipeline.retryFailure();

    expect(pipeline.getState().failure).toBeNull();
    expect(pipeline.getState().statusMessage).toBe('Сохранено в GeoProof');
    expect(reverseGeocode).not.toHaveBeenCalled();
    expect(await db.getPhotoMetadata('photo-quota-a')).toBeDefined();
    expect(await db.getDraft('photo-quota-a')).toBeUndefined();
  });

  it('обрабатывает QuotaExceededError в транзакции B: сохраняет кадр в памяти и удаляет только свой черновик при подтверждённом отказе', async () => {
    const fixedDate = new Date('2026-12-21T13:00:00.000Z');

    // Сохраним посторонний черновик, чтобы убедиться, что он не будет удалён.
    const unrelatedTs = captureTimestamp(new Date('2026-12-21T07:00:00.000Z'));
    await db.putDraft({
      id: 'unrelated-draft',
      cleanBlob: new Blob(['keep-me'], { type: 'image/png' }),
      width: 640,
      height: 480,
      timestamp: unrelatedTs,
      position: null,
      positionAgeMs: null,
      addressMode: 'no-coords',
      draftFormatVersion: 1,
      createdAtEpochMs: unrelatedTs.capturedAtEpochMs,
    });

    vi.spyOn(db, 'commitPhotoFromDraft').mockRejectedValueOnce(
      new DOMException('Quota exceeded', 'QuotaExceededError'),
    );

    const renderPhoto = vi.fn(async () => ({
      jpegBlob: new Blob(['quota-b-jpeg'], { type: 'image/jpeg' }),
      thumbnailBlob: new Blob(['quota-b-thumb'], { type: 'image/jpeg' }),
      width: 1920,
      height: 1080,
    }));

    const pipeline = new CapturePipeline({
      db,
      sync,
      canvasPool: new SingleCanvasPool(createMockCanvas),
      now: () => fixedDate,
      renderPhoto,
      generateId: () => 'photo-quota-b',
      forceFallbackLease: true,
    });
    activePipelines.push(pipeline);

    const outcome = await pipeline.captureFromVideo(
      createReadyVideo(),
      createValidPosition(fixedDate.getTime()),
    );
    expect(outcome).toBe('accepted');

    await waitForCondition(() => pipeline.getState().failure !== null);

    const failure = pipeline.getState().failure;
    expect(failure?.stage).toBe('tx-b');
    expect(failure?.isQuotaError).toBe(true);
    expect(failure?.draftSavedInDb).toBe(true);
    expect(failure?.finalJpegBlob).not.toBeNull();
    expect(await db.getDraft('photo-quota-b')).toBeDefined();

    // Подтверждённый отказ удаляет только проблемный черновик, не затрагивая остальные.
    await pipeline.discardFailureConfirmed();

    expect(pipeline.getState().failure).toBeNull();
    expect(await db.getDraft('photo-quota-b')).toBeUndefined();
    expect(await db.getDraft('unrelated-draft')).toBeDefined();
    expect(await db.getPhotoMetadata('photo-quota-b')).toBeUndefined();
  });

  it('при недоступной БД (dbUnavailable) готовит JPEG в памяти без обращения к БД и DaData', async () => {
    const fixedDate = new Date('2026-12-21T14:00:00.000Z');
    const putDraftSpy = vi.spyOn(db, 'putDraft');
    const reverseGeocode = vi.fn<typeof reverseGeocodeDaData>();
    const renderPhoto = vi.fn(async () => ({
      jpegBlob: new Blob(['memory-only-jpeg'], { type: 'image/jpeg' }),
      thumbnailBlob: new Blob(['memory-only-thumb'], { type: 'image/jpeg' }),
      width: 1280,
      height: 720,
    }));

    const pipeline = new CapturePipeline({
      db,
      sync,
      canvasPool: new SingleCanvasPool(createMockCanvas),
      now: () => fixedDate,
      reverseGeocode,
      isOnline: () => true,
      renderPhoto,
      generateId: () => 'photo-no-db',
      forceFallbackLease: true,
    });
    activePipelines.push(pipeline);
    pipeline.setAddressEnabled(true, false);
    pipeline.setDbStatus({ unavailable: true });

    const outcome = await pipeline.captureFromVideo(
      createReadyVideo(),
      createValidPosition(fixedDate.getTime()),
    );
    expect(outcome).toBe('accepted');

    await waitForCondition(() => pipeline.getState().failure !== null);

    const failure = pipeline.getState().failure;
    expect(failure?.stage).toBe('db-unavailable');
    expect(failure?.draftSavedInDb).toBe(false);
    expect(failure?.finalJpegBlob).not.toBeNull();
    expect(failure?.metadata?.addressStatus).toBe('unavailable');
    expect(putDraftSpy).not.toHaveBeenCalled();
    expect(reverseGeocode).not.toHaveBeenCalled();
  });
});
