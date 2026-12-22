import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { DB_NAME, DB_VERSION } from '../config/constants';
import type {
  DraftRecord,
  HistoryStats,
  ImageRecord,
  PhotoMetadata,
  PhotoPageCursor,
  PhotoPageResult,
  SettingsRecord,
  ThumbnailRecord,
} from '../types/geoproof';

export interface GeoProofSchema extends DBSchema {
  drafts: {
    key: string;
    value: DraftRecord;
  };
  photos: {
    key: string;
    value: PhotoMetadata;
    indexes: {
      by_captured_at_id: [number, string];
      by_local_date: string;
    };
  };
  images: {
    key: string;
    value: ImageRecord;
  };
  thumbnails: {
    key: string;
    value: ThumbnailRecord;
  };
  settings: {
    key: 'app';
    value: SettingsRecord;
  };
}

export class StorageUnavailableError extends Error {
  override readonly name = 'StorageUnavailableError';

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export class StorageMigrationError extends Error {
  override readonly name = 'StorageMigrationError';

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

const QUOTA_MESSAGE_PATTERN = /quota|storage\s+full|disk\s+full|insufficient\s+storage|not\s+enough\s+space/i;

function getErrorRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'object' && value !== null) {
    return value as Record<string, unknown>;
  }
  return null;
}

export function isQuotaExceededError(err: unknown): boolean {
  const visited = new Set<unknown>();
  const queue: unknown[] = [err];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === null || current === undefined || visited.has(current)) {
      continue;
    }
    visited.add(current);

    if (typeof current === 'string') {
      if (QUOTA_MESSAGE_PATTERN.test(current)) {
        return true;
      }
      continue;
    }

    const rec = getErrorRecord(current);
    if (!rec) {
      continue;
    }

    const name = typeof rec.name === 'string' ? rec.name : '';
    const message = typeof rec.message === 'string' ? rec.message : '';
    const code = typeof rec.code === 'number' ? rec.code : null;

    if (
      name === 'QuotaExceededError' ||
      name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      code === 22 ||
      code === 1014 ||
      QUOTA_MESSAGE_PATTERN.test(message)
    ) {
      return true;
    }

    if ('cause' in rec && rec.cause !== undefined) {
      queue.push(rec.cause);
    }
    if ('error' in rec && rec.error !== undefined) {
      queue.push(rec.error);
    }
    if ('reason' in rec && rec.reason !== undefined) {
      queue.push(rec.reason);
    }
  }

  return false;
}

export interface GeoProofDBOptions {
  dbName?: string;
  onVersionChange?: () => void;
  onBlocked?: () => void;
}

export interface LeaseCheck {
  leaseTabId: string;
  leaseToken: number;
}

export interface CommitPhotoFromDraftParams {
  id: string;
  metadata: PhotoMetadata;
  jpegBlob: Blob;
  thumbnailBlob: Blob;
  leaseCheck?: LeaseCheck;
}

export type CommitPhotoResult =
  | 'committed'
  | 'already-committed'
  | 'draft-missing'
  | 'lease-lost';

const DEFAULT_SETTINGS: SettingsRecord = {
  key: 'app',
  addressEnabled: false,
  onboardingDismissed: false,
  updatedAtEpochMs: 0,
};

export class GeoProofDB {
  private db: IDBPDatabase<GeoProofSchema> | null = null;
  private openPromise: Promise<IDBPDatabase<GeoProofSchema>> | null = null;
  private readonly dbName: string;
  private readonly onVersionChange?: () => void;
  private readonly onBlocked?: () => void;

  constructor(options?: GeoProofDBOptions) {
    this.dbName = options?.dbName ?? DB_NAME;
    this.onVersionChange = options?.onVersionChange;
    this.onBlocked = options?.onBlocked;
  }

  async open(): Promise<IDBPDatabase<GeoProofSchema>> {
    if (this.db) {
      return this.db;
    }
    if (this.openPromise) {
      return this.openPromise;
    }

    if (typeof globalThis.indexedDB === 'undefined') {
      throw new StorageUnavailableError(
        'Локальное хранилище IndexedDB недоступно в этом браузере.',
      );
    }

    let inUpgrade = false;

    const promise = openDB<GeoProofSchema>(this.dbName, DB_VERSION, {
      upgrade(db, oldVersion, _newVersion, tx) {
        inUpgrade = true;
        if (oldVersion < 1) {
          if (!db.objectStoreNames.contains('drafts')) {
            db.createObjectStore('drafts', { keyPath: 'id' });
          }

          if (!db.objectStoreNames.contains('photos')) {
            const photosStore = db.createObjectStore('photos', { keyPath: 'id' });
            photosStore.createIndex('by_captured_at_id', ['capturedAtEpochMs', 'id'], {
              unique: true,
            });
            photosStore.createIndex('by_local_date', 'localDateKey', { unique: false });
          } else {
            const photosStore = tx.objectStore('photos');
            if (!photosStore.indexNames.contains('by_captured_at_id')) {
              photosStore.createIndex('by_captured_at_id', ['capturedAtEpochMs', 'id'], {
                unique: true,
              });
            }
            if (!photosStore.indexNames.contains('by_local_date')) {
              photosStore.createIndex('by_local_date', 'localDateKey', { unique: false });
            }
          }

          if (!db.objectStoreNames.contains('images')) {
            db.createObjectStore('images', { keyPath: 'id' });
          }

          if (!db.objectStoreNames.contains('thumbnails')) {
            db.createObjectStore('thumbnails', { keyPath: 'id' });
          }

          if (!db.objectStoreNames.contains('settings')) {
            db.createObjectStore('settings', { keyPath: 'key' });
          }
        }
        inUpgrade = false;
      },
      blocked: () => {
        this.onBlocked?.();
      },
      blocking: () => {
        // Не закрываем соединение принудительно — координатор сам вызовет close(),
        // когда окно завершит активные операции с кадрами.
        this.onVersionChange?.();
      },
      terminated: () => {
        this.db = null;
      },
    })
      .then((database) => {
        this.db = database;
        this.openPromise = null;
        return database;
      })
      .catch((err: unknown) => {
        this.openPromise = null;
        // Никогда не удаляем существующую БД при ошибке открытия или миграции.
        if (err instanceof StorageMigrationError || err instanceof StorageUnavailableError) {
          throw err;
        }
        const errRec = getErrorRecord(err);
        const errName =
          err instanceof Error
            ? err.name
            : errRec && typeof errRec.name === 'string'
              ? errRec.name
              : '';
        if (inUpgrade || errName === 'VersionError') {
          throw new StorageMigrationError(
            'Не удалось обновить схему локальной базы данных. Существующие данные не удалялись.',
            { cause: err },
          );
        }
        throw new StorageUnavailableError(
          'Не удалось открыть локальное хранилище GeoProof.',
          { cause: err },
        );
      });

    this.openPromise = promise;
    return promise;
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  isOpen(): boolean {
    return this.db !== null;
  }

  private async requireDb(): Promise<IDBPDatabase<GeoProofSchema>> {
    if (this.db) {
      return this.db;
    }
    return this.open();
  }

  /** Транзакция A: сохраняет чистый черновик кадра до любых сетевых запросов. */
  async putDraft(draft: DraftRecord): Promise<void> {
    const db = await this.requireDb();
    const tx = db.transaction('drafts', 'readwrite');
    await tx.store.put(draft);
    await tx.done;
  }

  async getDraft(id: string): Promise<DraftRecord | undefined> {
    const db = await this.requireDb();
    return db.get('drafts', id);
  }

  async getAllDraftIds(): Promise<string[]> {
    const db = await this.requireDb();
    return db.getAllKeys('drafts');
  }

  async updateDraftLease(
    id: string,
    leaseTabId: string,
    expectedToken: number | undefined,
    newToken: number,
    expiresAt: number,
  ): Promise<boolean> {
    const db = await this.requireDb();
    const tx = db.transaction('drafts', 'readwrite');
    const existing = await tx.store.get(id);

    if (!existing) {
      await tx.done;
      return false;
    }

    if (existing.leaseToken !== expectedToken) {
      await tx.done;
      return false;
    }

    const isSameOwner = existing.leaseTabId === leaseTabId;
    const isExpired =
      existing.leaseExpiresAt === undefined || existing.leaseExpiresAt <= Date.now();

    if (!isSameOwner && !isExpired) {
      await tx.done;
      return false;
    }

    const updated: DraftRecord = {
      ...existing,
      leaseTabId,
      leaseToken: newToken,
      leaseExpiresAt: expiresAt,
    };

    await tx.store.put(updated);
    await tx.done;
    return true;
  }

  async deleteDraft(id: string, leaseCheck?: LeaseCheck): Promise<boolean> {
    const db = await this.requireDb();
    const tx = db.transaction('drafts', 'readwrite');
    const existing = await tx.store.get(id);

    if (!existing) {
      await tx.done;
      return false;
    }

    if (leaseCheck) {
      if (
        existing.leaseTabId !== leaseCheck.leaseTabId ||
        existing.leaseToken !== leaseCheck.leaseToken
      ) {
        await tx.done;
        return false;
      }
    }

    await tx.store.delete(id);
    await tx.done;
    return true;
  }

  /**
   * Транзакция B: атомарно записывает итоговый JPEG, миниатюру, метаданные
   * и удаляет черновик в одной readwrite-транзакции.
   */
  async commitPhotoFromDraft(
    params: CommitPhotoFromDraftParams,
  ): Promise<CommitPhotoResult> {
    const { id, metadata, jpegBlob, thumbnailBlob, leaseCheck } = params;
    const db = await this.requireDb();
    const tx = db.transaction(['drafts', 'photos', 'images', 'thumbnails'], 'readwrite');

    const draftsStore = tx.objectStore('drafts');
    const photosStore = tx.objectStore('photos');
    const imagesStore = tx.objectStore('images');
    const thumbnailsStore = tx.objectStore('thumbnails');

    const existingPhoto = await photosStore.get(id);
    if (existingPhoto) {
      const residualDraft = await draftsStore.get(id);
      if (residualDraft) {
        await draftsStore.delete(id);
      }
      await tx.done;
      return 'already-committed';
    }

    const draft = await draftsStore.get(id);
    if (!draft) {
      await tx.done;
      return 'draft-missing';
    }

    if (leaseCheck) {
      if (
        draft.leaseTabId !== leaseCheck.leaseTabId ||
        draft.leaseToken !== leaseCheck.leaseToken
      ) {
        await tx.done;
        return 'lease-lost';
      }
    }

    await photosStore.put(metadata);
    await imagesStore.put({ id, blob: jpegBlob });
    await thumbnailsStore.put({ id, blob: thumbnailBlob });
    await draftsStore.delete(id);
    await tx.done;

    return 'committed';
  }

  async getPhotosPage(
    limit: number,
    cursor?: PhotoPageCursor | null,
  ): Promise<PhotoPageResult> {
    const safeLimit = Math.max(1, Math.floor(limit));
    const db = await this.requireDb();
    const tx = db.transaction('photos', 'readonly');
    const index = tx.store.index('by_captured_at_id');
    const range = cursor
      ? IDBKeyRange.upperBound([cursor.capturedAtEpochMs, cursor.id], true)
      : undefined;

    const items: PhotoMetadata[] = [];
    let hasMore = false;
    let idbCursor = await index.openCursor(range, 'prev');

    while (idbCursor) {
      if (items.length < safeLimit) {
        items.push(idbCursor.value);
        idbCursor = await idbCursor.continue();
      } else {
        hasMore = true;
        break;
      }
    }

    await tx.done;

    const lastItem = items.length > 0 ? items[items.length - 1] : null;
    const nextCursor: PhotoPageCursor | null =
      hasMore && lastItem
        ? { capturedAtEpochMs: lastItem.capturedAtEpochMs, id: lastItem.id }
        : null;

    return { items, nextCursor, hasMore };
  }

  async getAllPhotoMetadata(): Promise<PhotoMetadata[]> {
    const db = await this.requireDb();
    const tx = db.transaction('photos', 'readonly');
    const index = tx.store.index('by_captured_at_id');
    const items: PhotoMetadata[] = [];

    let idbCursor = await index.openCursor(undefined, 'prev');
    while (idbCursor) {
      items.push(idbCursor.value);
      idbCursor = await idbCursor.continue();
    }

    await tx.done;
    return items;
  }

  async getPhotoMetadata(id: string): Promise<PhotoMetadata | undefined> {
    const db = await this.requireDb();
    return db.get('photos', id);
  }

  async getImageBlob(id: string): Promise<Blob | undefined> {
    const db = await this.requireDb();
    const record = await db.get('images', id);
    return record?.blob;
  }

  async getThumbnailBlob(id: string): Promise<Blob | undefined> {
    const db = await this.requireDb();
    const record = await db.get('thumbnails', id);
    return record?.blob;
  }

  async getLatestPhotoWithThumbnail(): Promise<{
    metadata: PhotoMetadata;
    thumbnailBlob: Blob;
  } | null> {
    const db = await this.requireDb();
    const tx = db.transaction(['photos', 'thumbnails'], 'readonly');
    const index = tx.objectStore('photos').index('by_captured_at_id');
    const cursor = await index.openCursor(undefined, 'prev');

    if (!cursor) {
      await tx.done;
      return null;
    }

    const metadata = cursor.value;
    const thumbnail = await tx.objectStore('thumbnails').get(metadata.id);
    await tx.done;

    if (!thumbnail) {
      return null;
    }

    return {
      metadata,
      thumbnailBlob: thumbnail.blob,
    };
  }

  async deletePhoto(id: string): Promise<void> {
    return this.deletePhotos([id]);
  }

  async deletePhotos(ids: readonly string[]): Promise<void> {
    if (!ids.length) return;
    const db = await this.requireDb();
    const tx = db.transaction(['photos', 'images', 'thumbnails'], 'readwrite');
    await Promise.all([tx.done, ...ids.flatMap((id) => [
      tx.objectStore('photos').delete(id),
      tx.objectStore('images').delete(id),
      tx.objectStore('thumbnails').delete(id),
    ])]);
  }

  async getHistoryStats(): Promise<HistoryStats> {
    const db = await this.requireDb();
    const tx = db.transaction('photos', 'readonly');
    const items = await tx.store.getAll();
    await tx.done;

    let imagesBytes = 0;
    let thumbnailsBytes = 0;

    for (const item of items) {
      imagesBytes += Math.max(0, item.sizeBytes);
      thumbnailsBytes += Math.max(0, item.thumbnailSizeBytes);
    }

    return {
      count: items.length,
      imagesBytes,
      thumbnailsBytes,
      totalBytes: imagesBytes + thumbnailsBytes,
    };
  }

  async getSettings(): Promise<SettingsRecord> {
    const db = await this.requireDb();
    const record = await db.get('settings', 'app');
    if (!record) {
      return { ...DEFAULT_SETTINGS };
    }
    return record;
  }

  async saveSettings(
    partial: Partial<Omit<SettingsRecord, 'key' | 'updatedAtEpochMs'>>,
  ): Promise<SettingsRecord> {
    const db = await this.requireDb();
    const tx = db.transaction('settings', 'readwrite');
    const existing = (await tx.store.get('app')) ?? { ...DEFAULT_SETTINGS };

    const next: SettingsRecord = {
      ...existing,
      ...partial,
      key: 'app',
      updatedAtEpochMs: Date.now(),
    };

    await tx.store.put(next);
    await tx.done;
    return next;
  }
}
