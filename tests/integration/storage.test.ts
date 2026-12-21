import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CAPTURE_CONFIG } from '../../src/config/constants';
import { GeoProofDB, isQuotaExceededError } from '../../src/storage/db';
import { acquireDraftLock } from '../../src/storage/locks';
import type {
  CapturedTimestamp,
  DraftRecord,
  PhotoMetadata,
} from '../../src/types/geoproof';

function makeTimestamp(epochMs: number, fileSuffix = '001'): CapturedTimestamp {
  return {
    capturedAtEpochMs: epochMs,
    utcOffsetMinutes: 180,
    year: 2026,
    month: 12,
    day: 21,
    hours: 9,
    minutes: 41,
    seconds: 8,
    milliseconds: Number(fileSuffix) || 0,
    localDateKey: '2026-12-21',
    formattedStampTime: '21.12.2026  09:41:08  UTC+03:00',
    fileName: `GeoProof_20261221_094108_${fileSuffix}.jpg`,
  };
}

function makeDraft(
  id: string,
  epochMs = 1_797_835_268_000,
  overrides: Partial<DraftRecord> = {},
): DraftRecord {
  return {
    id,
    cleanBlob: new Blob(['clean-png-bytes'], { type: 'image/png' }),
    width: 1920,
    height: 1080,
    timestamp: makeTimestamp(epochMs),
    position: {
      latitude: 55.68342,
      longitude: 37.53018,
      accuracy: 18,
      timestamp: epochMs - 500,
      receivedAtEpochMs: epochMs - 400,
    },
    positionAgeMs: 500,
    addressMode: 'disabled',
    draftFormatVersion: CAPTURE_CONFIG.DRAFT_FORMAT_VERSION,
    createdAtEpochMs: epochMs,
    ...overrides,
  };
}

function makePhotoMetadata(
  id: string,
  epochMs = 1_797_835_268_000,
  sizeBytes = 120_000,
  thumbnailSizeBytes = 8_000,
): PhotoMetadata {
  const ts = makeTimestamp(epochMs);
  return {
    id,
    capturedAtEpochMs: epochMs,
    localDateKey: ts.localDateKey,
    utcOffsetMinutes: ts.utcOffsetMinutes,
    timestamp: ts,
    fileName: ts.fileName,
    width: 1920,
    height: 1080,
    sizeBytes,
    thumbnailSizeBytes,
    position: {
      latitude: 55.68342,
      longitude: 37.53018,
      accuracy: 18,
      timestamp: epochMs - 500,
      receivedAtEpochMs: epochMs - 400,
    },
    positionAgeMs: 500,
    addressStatus: 'disabled',
    address: null,
    stampVersion: CAPTURE_CONFIG.STAMP_VERSION,
  };
}

describe('GeoProofDB (IndexedDB хранилище)', () => {
  let db: GeoProofDB;
  let dbCounter = 0;

  beforeEach(async () => {
    dbCounter += 1;
    db = new GeoProofDB({ dbName: `geoproof-test-${Date.now()}-${dbCounter}` });
    await db.open();
  });

  afterEach(() => {
    db.close();
    vi.useRealTimers();
  });

  it('выполняет транзакции A и B атомарно, удаляет черновик и не создаёт дубликат при повторе', async () => {
    const id = 'frame-001';
    const draft = makeDraft(id);
    const metadata = makePhotoMetadata(id);
    const jpegBlob = new Blob(['jpeg-data'], { type: 'image/jpeg' });
    const thumbBlob = new Blob(['thumb-data'], { type: 'image/jpeg' });

    await db.putDraft(draft);
    expect(await db.getAllDraftIds()).toEqual([id]);
    expect(await db.getDraft(id)).toBeDefined();

    const firstCommit = await db.commitPhotoFromDraft({
      id,
      metadata,
      jpegBlob,
      thumbnailBlob: thumbBlob,
    });
    expect(firstCommit).toBe('committed');

    // Черновик удалён, все три хранилища заполнены
    expect(await db.getDraft(id)).toBeUndefined();
    expect(await db.getAllDraftIds()).toEqual([]);
    expect(await db.getPhotoMetadata(id)).toEqual(metadata);
    expect(await db.getImageBlob(id)).toBeDefined();
    expect(await db.getThumbnailBlob(id)).toBeDefined();

    // Повторный вызов B не создаёт дубликат (и чистит остаточный черновик, если он появился)
    await db.putDraft(draft);
    const secondCommit = await db.commitPhotoFromDraft({
      id,
      metadata,
      jpegBlob,
      thumbnailBlob: thumbBlob,
    });
    expect(secondCommit).toBe('already-committed');
    expect(await db.getDraft(id)).toBeUndefined();
    expect((await db.getAllPhotoMetadata()).length).toBe(1);
  });

  it('запрещает воскрешение удалённого снимка при повторном вызове commitPhotoFromDraft', async () => {
    const id = 'frame-delete-no-resurrect';
    await db.putDraft(makeDraft(id));

    const committed = await db.commitPhotoFromDraft({
      id,
      metadata: makePhotoMetadata(id),
      jpegBlob: new Blob(['jpeg'], { type: 'image/jpeg' }),
      thumbnailBlob: new Blob(['thumb'], { type: 'image/jpeg' }),
    });
    expect(committed).toBe('committed');

    await db.deletePhoto(id);
    expect(await db.getPhotoMetadata(id)).toBeUndefined();
    expect(await db.getImageBlob(id)).toBeUndefined();
    expect(await db.getThumbnailBlob(id)).toBeUndefined();

    // Повторная попытка финализации не должна воскрешать снимок, т.к. черновика уже нет
    const retryResult = await db.commitPhotoFromDraft({
      id,
      metadata: makePhotoMetadata(id),
      jpegBlob: new Blob(['jpeg'], { type: 'image/jpeg' }),
      thumbnailBlob: new Blob(['thumb'], { type: 'image/jpeg' }),
    });
    expect(retryResult).toBe('draft-missing');
    expect(await db.getPhotoMetadata(id)).toBeUndefined();
    expect(await db.getImageBlob(id)).toBeUndefined();
  });

  it('выполняет курсорную пагинацию с одинаковым capturedAtEpochMs на границе страниц без потерь и дублей', async () => {
    const sameEpoch = 1_797_835_268_000;
    const records: Array<{ id: string; epoch: number }> = [
      { id: 'id-1', epoch: sameEpoch - 1000 },
      { id: 'id-a', epoch: sameEpoch },
      { id: 'id-b', epoch: sameEpoch },
      { id: 'id-c', epoch: sameEpoch },
      { id: 'id-d', epoch: sameEpoch },
      { id: 'id-9', epoch: sameEpoch + 1000 },
    ];

    for (const rec of records) {
      await db.putDraft(makeDraft(rec.id, rec.epoch));
      await db.commitPhotoFromDraft({
        id: rec.id,
        metadata: makePhotoMetadata(rec.id, rec.epoch),
        jpegBlob: new Blob([rec.id], { type: 'image/jpeg' }),
        thumbnailBlob: new Blob([`t-${rec.id}`], { type: 'image/jpeg' }),
      });
    }

    // Размер страницы 2 разрезает группу с одинаковым timestamp пополам
    const collectedIds: string[] = [];
    let cursor = null;
    let pages = 0;

    while (true) {
      const page = await db.getPhotosPage(2, cursor);
      pages += 1;
      collectedIds.push(...page.items.map((item) => item.id));
      if (!page.hasMore) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      expect(page.nextCursor).not.toBeNull();
      cursor = page.nextCursor;
    }

    expect(pages).toBe(3);
    // Обратный порядок по [capturedAtEpochMs, id]
    expect(collectedIds).toEqual(['id-9', 'id-d', 'id-c', 'id-b', 'id-a', 'id-1']);
    expect(new Set(collectedIds).size).toBe(records.length);
  });

  it('корректно считает getHistoryStats по метаданным и возвращает getLatestPhotoWithThumbnail', async () => {
    expect(await db.getLatestPhotoWithThumbnail()).toBeNull();
    expect(await db.getHistoryStats()).toEqual({
      count: 0,
      imagesBytes: 0,
      thumbnailsBytes: 0,
      totalBytes: 0,
    });

    await db.putDraft(makeDraft('p1', 1_000));
    await db.commitPhotoFromDraft({
      id: 'p1',
      metadata: makePhotoMetadata('p1', 1_000, 100_000, 5_000),
      jpegBlob: new Blob(['1'], { type: 'image/jpeg' }),
      thumbnailBlob: new Blob(['t1'], { type: 'image/jpeg' }),
    });

    await db.putDraft(makeDraft('p2', 2_000));
    await db.commitPhotoFromDraft({
      id: 'p2',
      metadata: makePhotoMetadata('p2', 2_000, 250_000, 12_500),
      jpegBlob: new Blob(['2'], { type: 'image/jpeg' }),
      thumbnailBlob: new Blob(['t2'], { type: 'image/jpeg' }),
    });

    const stats = await db.getHistoryStats();
    expect(stats).toEqual({
      count: 2,
      imagesBytes: 350_000,
      thumbnailsBytes: 17_500,
      totalBytes: 367_500,
    });

    const latest = await db.getLatestPhotoWithThumbnail();
    expect(latest?.metadata.id).toBe('p2');
    expect(latest?.thumbnailBlob).toBeDefined();

    await db.deletePhoto('p2');
    const afterDelete = await db.getHistoryStats();
    expect(afterDelete.count).toBe(1);
    expect(afterDelete.imagesBytes).toBe(100_000);
    expect((await db.getLatestPhotoWithThumbnail())?.metadata.id).toBe('p1');
  });

  it('атомарно управляет fallback-арендой черновика и отклоняет финализацию при потере владения', async () => {
    const id = 'draft-lease-1';
    const now = Date.now();
    await db.putDraft(
      makeDraft(id, now, {
        leaseTabId: 'tab-A',
        leaseToken: 1,
        leaseExpiresAt: now + 15_000,
      }),
    );

    // Другая вкладка не может забрать непросроченный черновик
    const stolenEarly = await db.updateDraftLease(id, 'tab-B', 1, 2, now + 30_000);
    expect(stolenEarly).toBe(false);

    // Текущая вкладка может продлить аренду
    const renewed = await db.updateDraftLease(id, 'tab-A', 1, 1, now + 20_000);
    expect(renewed).toBe(true);

    // Имитируем просроченную аренду
    await db.updateDraftLease(id, 'tab-A', 1, 1, now - 100);

    // Другая вкладка успешно забирает просроченный черновик с инкрементом токена
    const takenOver = await db.updateDraftLease(id, 'tab-B', 1, 2, now + 15_000);
    expect(takenOver).toBe(true);

    // Прежний владелец (tab-A, token 1) не может ни удалить, ни финализировать черновик
    const deleteOld = await db.deleteDraft(id, { leaseTabId: 'tab-A', leaseToken: 1 });
    expect(deleteOld).toBe(false);

    const commitOld = await db.commitPhotoFromDraft({
      id,
      metadata: makePhotoMetadata(id),
      jpegBlob: new Blob(['old'], { type: 'image/jpeg' }),
      thumbnailBlob: new Blob(['old-t'], { type: 'image/jpeg' }),
      leaseCheck: { leaseTabId: 'tab-A', leaseToken: 1 },
    });
    expect(commitOld).toBe('lease-lost');
    expect(await db.getDraft(id)).toBeDefined();

    // Новый владелец (tab-B, token 2) успешно завершает транзакцию B
    const commitNew = await db.commitPhotoFromDraft({
      id,
      metadata: makePhotoMetadata(id),
      jpegBlob: new Blob(['new'], { type: 'image/jpeg' }),
      thumbnailBlob: new Blob(['new-t'], { type: 'image/jpeg' }),
      leaseCheck: { leaseTabId: 'tab-B', leaseToken: 2 },
    });
    expect(commitNew).toBe('committed');
    expect(await db.getDraft(id)).toBeUndefined();
  });

  it('захватывает просроченный черновик через acquireDraftLock в fallback-режиме и пропускает активный', async () => {
    const activeId = 'draft-active';
    const expiredId = 'draft-expired';
    const now = Date.now();

    await db.putDraft(
      makeDraft(activeId, now, {
        leaseTabId: 'other-tab',
        leaseToken: 1,
        leaseExpiresAt: now + 60_000,
      }),
    );
    await db.putDraft(
      makeDraft(expiredId, now, {
        leaseTabId: 'other-tab',
        leaseToken: 1,
        leaseExpiresAt: now - 5_000,
      }),
    );

    const activeLock = await acquireDraftLock(activeId, db, {
      ifAvailable: true,
      forceFallbackLease: true,
    });
    expect(activeLock).toBeNull();

    const expiredLock = await acquireDraftLock(expiredId, db, {
      ifAvailable: true,
      forceFallbackLease: true,
    });
    expect(expiredLock).not.toBeNull();
    expect(expiredLock?.mode).toBe('lease');
    expect(expiredLock?.leaseToken).toBe(2);
    expect(expiredLock?.isValid()).toBe(true);

    await expiredLock?.release();
    expect(expiredLock?.isValid()).toBe(false);
  });

  it('возвращает настройки по умолчанию и сохраняет частичные изменения', async () => {
    const initial = await db.getSettings();
    expect(initial).toEqual({
      key: 'app',
      addressEnabled: false,
      onboardingDismissed: false,
      updatedAtEpochMs: 0,
    });

    const afterOnboarding = await db.saveSettings({ onboardingDismissed: true });
    expect(afterOnboarding.addressEnabled).toBe(false);
    expect(afterOnboarding.onboardingDismissed).toBe(true);
    expect(afterOnboarding.updatedAtEpochMs).toBeGreaterThan(0);

    const afterAddress = await db.saveSettings({ addressEnabled: true });
    expect(afterAddress.addressEnabled).toBe(true);
    expect(afterAddress.onboardingDismissed).toBe(true);

    const reread = await db.getSettings();
    expect(reread.addressEnabled).toBe(true);
    expect(reread.onboardingDismissed).toBe(true);
  });

  it('распознаёт ошибки исчерпания квоты включая вложенный cause', () => {
    const domQuota = new DOMException('Storage quota exceeded', 'QuotaExceededError');
    expect(isQuotaExceededError(domQuota)).toBe(true);
    expect(isQuotaExceededError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' })).toBe(true);
    expect(isQuotaExceededError({ code: 22 })).toBe(true);
    expect(isQuotaExceededError({ code: 1014 })).toBe(true);
    expect(isQuotaExceededError(new Error('Disk full while writing'))).toBe(true);
    expect(
      isQuotaExceededError(
        new Error('Transaction aborted', { cause: domQuota }),
      ),
    ).toBe(true);
    expect(isQuotaExceededError(new Error('Network error'))).toBe(false);
    expect(isQuotaExceededError(null)).toBe(false);
  });
});
