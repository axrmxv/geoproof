import { CAPTURE_CONFIG, LOCK_NAMES } from '../config/constants';
import {
  canvasToBlob,
  captureVideoToCanvas,
  SingleCanvasPool,
} from '../imaging/canvas-pool';
import { renderStampedJpegAndThumbnail } from '../imaging/renderer';
import { reverseGeocodeDaData } from '../platform/dadata';
import { readLocalConsentMarker } from '../storage/consent';
import {
  type GeoProofDB,
  isQuotaExceededError,
  type LeaseCheck,
} from '../storage/db';
import {
  acquireDraftLock,
  type CrossTabSync,
  type DraftLockHandle,
  getTabId,
  hasWebLocks,
  type SyncEvent,
} from '../storage/locks';
import type {
  AddressInfo,
  AddressStatus,
  CapturedTimestamp,
  DraftAddressMode,
  DraftRecord,
  GeoPositionSnapshot,
  PendingConfirmation,
  PhotoMetadata,
  PipelineState,
  PositionEvaluation,
  StampInput,
  StorageFailureItem,
  StorageFailureStage,
} from '../types/geoproof';
import { evaluatePosition } from './position';
import { captureTimestamp } from './time';

export type CaptureOutcome =
  | 'accepted'
  | 'needs-confirmation'
  | 'rejected-busy'
  | 'rejected-not-ready';

export interface CapturePipelineDeps {
  db: GeoProofDB;
  sync: CrossTabSync;
  canvasPool?: SingleCanvasPool;
  now?: () => Date;
  reverseGeocode?: typeof reverseGeocodeDaData;
  isOnline?: () => boolean;
  renderPhoto?: typeof renderStampedJpegAndThumbnail;
  generateId?: () => string;
  forceFallbackLease?: boolean;
  verifyAddressConsent?: () => Promise<boolean>;
  onConsentRevoked?: () => void;
}

interface PendingCaptureBuffer {
  id: string;
  cleanBlob: Blob;
  width: number;
  height: number;
  timestamp: CapturedTimestamp;
  evaluation: PositionEvaluation;
  addressEnabledAtCapture: boolean;
  previewUrl: string;
  previewAddress?: AddressInfo | null;
}

interface AcceptedCaptureItem {
  id: string;
  cleanBlob: Blob;
  width: number;
  height: number;
  timestamp: CapturedTimestamp;
  position: GeoPositionSnapshot | null;
  positionAgeMs: number | null;
  addressMode: DraftAddressMode;
  addressRevoked: boolean;
  omitLocation?: boolean;
  previewAddress?: AddressInfo | null;
}

interface FailureRenderContext {
  addressStatus: AddressStatus;
  address: AddressInfo | null;
  recovered?: boolean;
}

function defaultGenerateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `gp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function defaultIsOnline(): boolean {
  if (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean') {
    return navigator.onLine;
  }
  return true;
}

function createPreviewUrl(blob: Blob): string {
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    try {
      return URL.createObjectURL(blob);
    } catch {
      return '';
    }
  }
  return '';
}

function revokePreviewUrl(url: string): void {
  if (!url) {
    return;
  }
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Игнорируем ошибку освобождения уже отозванного URL.
    }
  }
}

function getErrorName(err: unknown): string {
  if (err instanceof Error) {
    return err.name || 'Error';
  }
  if (typeof err === 'object' && err !== null && 'name' in err) {
    const raw = (err as { name: unknown }).name;
    if (typeof raw === 'string' && raw.length > 0) {
      return raw;
    }
  }
  return 'Error';
}

function buildFailureMessage(stage: StorageFailureStage, isQuota: boolean): string {
  if (stage === 'db-unavailable') {
    return 'История недоступна. Сохраняйте каждый снимок отдельно.';
  }
  if (stage === 'lock') {
    return 'Не удалось получить блокировку локального хранилища. Снимок сохранён в памяти — экспортируйте его или повторите запись.';
  }
  if (stage === 'encode') {
    return 'Не удалось подготовить итоговый JPEG. Исходный кадр сохранён — повторите попытку.';
  }
  if (stage === 'delete-draft') {
    return 'Не удалось удалить временный черновик. Экспортируйте снимок или повторите попытку.';
  }
  if (isQuota) {
    return 'Недостаточно места в локальном хранилище. Старые снимки не удалялись — экспортируйте этот кадр или освободите место и повторите запись.';
  }
  return 'Не удалось сохранить снимок в локальное хранилище. Экспортируйте его или повторите запись.';
}

function toLeaseCheck(lock: DraftLockHandle | null): LeaseCheck | undefined {
  if (
    lock &&
    lock.mode === 'lease' &&
    lock.leaseTabId !== undefined &&
    lock.leaseToken !== undefined
  ) {
    return {
      leaseTabId: lock.leaseTabId,
      leaseToken: lock.leaseToken,
    };
  }
  return undefined;
}

function isNewerPhoto(
  candidate: PhotoMetadata,
  current: PhotoMetadata | null,
): boolean {
  if (!current) {
    return true;
  }
  if (candidate.capturedAtEpochMs !== current.capturedAtEpochMs) {
    return candidate.capturedAtEpochMs > current.capturedAtEpochMs;
  }
  return candidate.id > current.id;
}

function isValidDraftRecord(draft: unknown, expectedId: string): draft is DraftRecord {
  if (typeof draft !== 'object' || draft === null) {
    return false;
  }
  const rec = draft as Partial<DraftRecord>;
  if (rec.id !== expectedId) {
    return false;
  }
  if (
    !rec.cleanBlob ||
    typeof rec.cleanBlob !== 'object' ||
    typeof rec.cleanBlob.size !== 'number' ||
    rec.cleanBlob.size <= 0
  ) {
    return false;
  }
  if (
    typeof rec.width !== 'number' ||
    !Number.isFinite(rec.width) ||
    rec.width <= 0 ||
    typeof rec.height !== 'number' ||
    !Number.isFinite(rec.height) ||
    rec.height <= 0
  ) {
    return false;
  }
  if (
    rec.addressMode !== 'enabled' &&
    rec.addressMode !== 'disabled' &&
    rec.addressMode !== 'no-coords'
  ) {
    return false;
  }
  const ts = rec.timestamp;
  if (
    !ts ||
    typeof ts !== 'object' ||
    typeof ts.capturedAtEpochMs !== 'number' ||
    !Number.isFinite(ts.capturedAtEpochMs) ||
    typeof ts.localDateKey !== 'string' ||
    ts.localDateKey.length === 0 ||
    typeof ts.formattedStampTime !== 'string' ||
    ts.formattedStampTime.length === 0 ||
    typeof ts.fileName !== 'string' ||
    ts.fileName.length === 0
  ) {
    return false;
  }
  return true;
}

function resolveOfflineAddressStatus(
  position: GeoPositionSnapshot | null,
  addressMode: DraftAddressMode,
  addressRevoked: boolean,
): AddressStatus {
  if (position === null) {
    return 'no-coords';
  }
  if (addressMode === 'enabled' && !addressRevoked) {
    return 'unavailable';
  }
  return 'disabled';
}

export class CapturePipeline {
  private readonly db: GeoProofDB;
  private readonly sync: CrossTabSync;
  private readonly canvasPool: SingleCanvasPool;
  private readonly now: () => Date;
  private readonly reverseGeocode: typeof reverseGeocodeDaData;
  private readonly isOnline: () => boolean;
  private readonly renderPhoto: typeof renderStampedJpegAndThumbnail;
  private readonly generateId: () => string;
  private readonly forceFallbackLease: boolean;
  private readonly verifyAddressConsent?: () => Promise<boolean>;
  private readonly onConsentRevoked?: () => void;

  private readonly listeners = new Set<(state: PipelineState) => void>();
  private readonly queuedItems = new Map<string, AcceptedCaptureItem>();
  private readonly activeGeocodeControllers = new Map<string, AbortController>();
  private readonly failureWaiters: Array<() => void> = [];

  private pendingBuffer: PendingCaptureBuffer | null = null;
  private failureLock: DraftLockHandle | null = null;
  private failureContext: FailureRenderContext | null = null;

  private addressEnabled = false;
  private disposed = false;
  private unsubscribeSync: (() => void) | null = null;
  private unsubscribeCanvasPool: (() => void) | null = null;

  private busyLockHeld = false;
  private busyLockRelease: (() => void) | null = null;
  private busyLockWanted = false;
  private busyLockFailed = false;

  private state: PipelineState = {
    queueCount: 0,
    maxQueueSize: CAPTURE_CONFIG.MAX_QUEUE_SIZE,
    isCapturingCanvas: false,
    isCanvasBusy: false,
    isUpdateInProgress: false,
    isRecovering: false,
    dbUnavailable: false,
    dbBlocked: false,
    dbVersionChanged: false,
    lastSavedPhoto: null,
    statusMessage: null,
    failure: null,
    unreadableDraftIds: [],
    pendingConfirmation: null,
  };

  constructor(deps: CapturePipelineDeps) {
    this.db = deps.db;
    this.sync = deps.sync;
    this.canvasPool = deps.canvasPool ?? new SingleCanvasPool();
    this.now = deps.now ?? (() => new Date());
    this.reverseGeocode = deps.reverseGeocode ?? reverseGeocodeDaData;
    this.isOnline = deps.isOnline ?? defaultIsOnline;
    this.renderPhoto = deps.renderPhoto ?? renderStampedJpegAndThumbnail;
    this.generateId = deps.generateId ?? defaultGenerateId;
    this.forceFallbackLease = Boolean(deps.forceFallbackLease);
    this.verifyAddressConsent = deps.verifyAddressConsent;
    this.onConsentRevoked = deps.onConsentRevoked;

    this.state = {
      ...this.state,
      isCanvasBusy: this.canvasPool.isBusy(),
    };

    this.unsubscribeCanvasPool = this.canvasPool.subscribe((busy) => {
      if (!this.disposed && this.state.isCanvasBusy !== busy) {
        this.updateState({ isCanvasBusy: busy });
      }
    });

    this.unsubscribeSync = this.sync.subscribe((event: SyncEvent) => {
      if (this.disposed || event.tabId === getTabId()) {
        return;
      }
      if (event.type === 'dadata-consent-changed') {
        this.setAddressEnabled(event.addressEnabled, false);
      } else if (event.type === 'gallery-updated' && !this.state.dbUnavailable) {
        void this.refreshLastSavedPhoto();
      }
    });
  }

  getState(): PipelineState {
    return this.state;
  }

  subscribe(listener: (state: PipelineState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  isBusy(): boolean {
    return (
      this.state.queueCount > 0 ||
      this.state.isCapturingCanvas ||
      this.state.isCanvasBusy ||
      this.state.isRecovering ||
      this.state.pendingConfirmation !== null ||
      this.state.failure !== null
    );
  }

  setUpdateInProgress(inProgress: boolean): void {
    if (this.disposed || this.state.isUpdateInProgress === inProgress) {
      return;
    }
    this.updateState({ isUpdateInProgress: inProgress });
  }

  setAddressEnabled(enabled: boolean, broadcast = true): void {
    if (this.disposed) {
      return;
    }

    this.addressEnabled = enabled;

    if (!enabled) {
      for (const controller of this.activeGeocodeControllers.values()) {
        try {
          controller.abort();
        } catch {
          // Игнорируем повторную отмену контроллера.
        }
      }
      this.activeGeocodeControllers.clear();

      for (const item of this.queuedItems.values()) {
        item.addressRevoked = true;
      }
    }

    if (broadcast) {
      this.sync.post({
        type: 'dadata-consent-changed',
        addressEnabled: enabled,
        tabId: getTabId(),
      });
    }
  }

  setDbStatus(status: {
    unavailable?: boolean;
    blocked?: boolean;
    versionChanged?: boolean;
  }): void {
    if (this.disposed) {
      return;
    }
    const patch: Partial<PipelineState> = {};
    if (status.unavailable !== undefined) {
      patch.dbUnavailable = status.unavailable;
    }
    if (status.blocked !== undefined) {
      patch.dbBlocked = status.blocked;
    }
    if (status.versionChanged !== undefined) {
      patch.dbVersionChanged = status.versionChanged;
    }
    if (Object.keys(patch).length > 0) {
      this.updateState(patch);
    }
  }

  async refreshLastSavedPhoto(): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.state.dbUnavailable) {
      if (this.state.lastSavedPhoto !== null) {
        this.updateState({ lastSavedPhoto: null });
      }
      return;
    }
    try {
      const latest = await this.db.getLatestPhotoWithThumbnail();
      if (!this.disposed) {
        this.updateState({ lastSavedPhoto: latest });
      }
    } catch {
      // Не сбрасываем текущее состояние при временной ошибке чтения миниатюры.
    }
  }

  async captureFromVideo(
    video: HTMLVideoElement,
    livePosition: GeoPositionSnapshot | null,
    options?: { forceNoCoords?: boolean; previewAddress?: AddressInfo | null },
  ): Promise<CaptureOutcome> {
    if (
      this.disposed ||
      this.state.isUpdateInProgress ||
      this.state.isCapturingCanvas ||
      this.canvasPool.isBusy() ||
      this.state.queueCount >= this.state.maxQueueSize ||
      this.state.pendingConfirmation !== null ||
      this.state.failure !== null ||
      this.state.dbBlocked ||
      this.state.dbVersionChanged
    ) {
      return 'rejected-busy';
    }

    if (
      video.readyState < 2 ||
      video.videoWidth <= 0 ||
      video.videoHeight <= 0 ||
      video.paused ||
      video.ended
    ) {
      return 'rejected-not-ready';
    }

    // === СИНХРОННЫЙ БЛОК ДО ПЕРВОГО await ===
    const id = this.generateId();
    const timestamp = captureTimestamp(this.now());
    const posCopy: GeoPositionSnapshot | null = livePosition
      ? {
          latitude: livePosition.latitude,
          longitude: livePosition.longitude,
          accuracy: livePosition.accuracy,
          timestamp: livePosition.timestamp,
          receivedAtEpochMs: livePosition.receivedAtEpochMs,
        }
      : null;
    const evaluation = evaluatePosition(posCopy, timestamp.capturedAtEpochMs);
    const addressEnabledAtCapture = this.addressEnabled;
    const previewAddress = options?.previewAddress;

    this.updateState({ isCapturingCanvas: true });

    let cleanBlob: Blob;
    let width: number;
    let height: number;

    try {
      const captured = await this.canvasPool.acquireExclusive(async (canvas) => {
        // Выполняется синхронно до первого await, так как canvasPool свободен.
        const dims = captureVideoToCanvas(video, canvas);
        const blob = await canvasToBlob(canvas, CAPTURE_CONFIG.DRAFT_MIME_TYPE);
        return {
          cleanBlob: blob,
          width: dims.width,
          height: dims.height,
        };
      });
      cleanBlob = captured.cleanBlob;
      width = captured.width;
      height = captured.height;
    } catch {
      this.updateState({
        isCapturingCanvas: false,
        statusMessage: 'Не удалось захватить кадр. Повторите попытку.',
      });
      return 'rejected-not-ready';
    }

    if (this.disposed) {
      return 'rejected-busy';
    }

    if (!options?.forceNoCoords && evaluation.status !== 'valid') {
      const previewUrl = createPreviewUrl(cleanBlob);
      const pendingConfirmation: PendingConfirmation = {
        id,
        reason:
          evaluation.status === 'low-accuracy' ? 'low-accuracy' : 'no-position',
        evaluation,
        timestamp,
        previewUrl,
        width,
        height,
        addressEnabledAtCapture,
      };
      this.pendingBuffer = {
        id,
        cleanBlob,
        width,
        height,
        timestamp,
        evaluation,
        addressEnabledAtCapture,
        previewAddress,
        previewUrl,
      };
      this.updateState({
        isCapturingCanvas: false,
        pendingConfirmation,
      });
      return 'needs-confirmation';
    }

    const useCoords = !options?.forceNoCoords && evaluation.position !== null;
    const finalPosition = useCoords ? evaluation.position : null;
    const finalPositionAgeMs = useCoords ? evaluation.ageMs : null;
    const addressMode: DraftAddressMode = !useCoords
      ? 'no-coords'
      : addressEnabledAtCapture && this.addressEnabled
        ? 'enabled'
        : 'disabled';

    this.enqueueAcceptedCapture(
      {
        id,
        cleanBlob,
        width,
        height,
        timestamp,
        position: finalPosition,
        omitLocation: options?.forceNoCoords === true,
        previewAddress: addressMode === 'enabled' ? previewAddress : undefined,
        positionAgeMs: finalPositionAgeMs,
        addressMode,
        addressRevoked: addressMode !== 'enabled' || !this.addressEnabled,
      },
      { isCapturingCanvas: false },
    );

    return 'accepted';
  }

  async confirmPendingCapture(
    mode: 'accept-low-accuracy' | 'without-coords',
  ): Promise<void> {
    const pending = this.pendingBuffer;
    if (!pending || this.disposed) {
      return;
    }

    this.pendingBuffer = null;
    revokePreviewUrl(pending.previewUrl);

    const useCoords =
      mode === 'accept-low-accuracy' && pending.evaluation.position !== null;
    const position = useCoords ? pending.evaluation.position : null;
    const positionAgeMs = useCoords ? pending.evaluation.ageMs : null;
    const addressMode: DraftAddressMode = !useCoords
      ? 'no-coords'
      : pending.addressEnabledAtCapture && this.addressEnabled
        ? 'enabled'
        : 'disabled';

    this.enqueueAcceptedCapture(
      {
        id: pending.id,
        cleanBlob: pending.cleanBlob,
        width: pending.width,
        height: pending.height,
        timestamp: pending.timestamp,
        position,
        omitLocation: !useCoords && pending.evaluation.status === 'low-accuracy',
        previewAddress: addressMode === 'enabled' ? pending.previewAddress : undefined,
        positionAgeMs,
        addressMode,
        addressRevoked: addressMode !== 'enabled' || !this.addressEnabled,
      },
      { pendingConfirmation: null },
    );
  }

  cancelPendingCapture(): void {
    if (this.pendingBuffer) {
      revokePreviewUrl(this.pendingBuffer.previewUrl);
      this.pendingBuffer = null;
    }
    if (this.state.pendingConfirmation !== null) {
      this.updateState({ pendingConfirmation: null });
    }
  }

  async recoverDrafts(): Promise<void> {
    if (
      this.disposed ||
      this.state.dbUnavailable ||
      this.state.dbBlocked ||
      this.state.dbVersionChanged ||
      this.state.failure !== null ||
      this.state.isRecovering
    ) {
      return;
    }

    this.updateState({ isRecovering: true });

    try {
      let draftIds: string[];
      try {
        draftIds = await this.db.getAllDraftIds();
      } catch {
        return;
      }

      for (const id of draftIds) {
        if (this.disposed || this.state.failure !== null) {
          break;
        }
        if (
          this.state.unreadableDraftIds.includes(id) ||
          this.queuedItems.has(id)
        ) {
          continue;
        }

        let lock: DraftLockHandle | null;
        try {
          lock = await acquireDraftLock(id, this.db, {
            ifAvailable: true,
            isNewDraft: false,
            forceFallbackLease: this.forceFallbackLease,
          });
        } catch {
          // Ошибка получения блокировки отдельного черновика (например, SecurityError)
          // не должна прерывать восстановление остальных и оставлять isRecovering=true.
          continue;
        }
        if (!lock) {
          continue;
        }

        let keepLock = false;
        try {
          let draft: DraftRecord | undefined;
          try {
            draft = await this.db.getDraft(id);
          } catch {
            this.markUnreadableDraft(id);
            continue;
          }

          if (!draft) {
            continue;
          }

          if (!isValidDraftRecord(draft, id)) {
            this.markUnreadableDraft(id);
            continue;
          }

          // Восстановление НИКОГДА не обращается к DaData.
          const savedPreview = draft.position && !draft.omitLocation && draft.addressMode === 'enabled'
            ? draft.previewAddress ?? null : null;
          const revoked = !!savedPreview && !await this.verifyConsentBeforeGeocode();
          const address = revoked ? null : savedPreview;
          const addressStatus: AddressStatus = address ? 'resolved'
            : resolveOfflineAddressStatus(draft.position, draft.addressMode, revoked);

          const stampInput: StampInput = {
            timestamp: draft.timestamp,
            position: draft.position,
            ...(draft.omitLocation ? { omitLocation: true } : {}),
            addressStatus,
            address,
          };

          let rendered: Awaited<ReturnType<typeof renderStampedJpegAndThumbnail>>;
          try {
            rendered = await this.renderPhoto(
              draft.cleanBlob,
              stampInput,
              this.canvasPool,
            );
          } catch {
            // Нечитаемый/повреждённый исходник в черновике: не зацикливаем автоповторы.
            this.markUnreadableDraft(id);
            continue;
          }

          if (this.disposed) {
            break;
          }

          const metadata = this.buildPhotoMetadata({
            id: draft.id,
            timestamp: draft.timestamp,
            width: rendered.width,
            height: rendered.height,
            jpegSize: rendered.jpegBlob.size,
            thumbnailSize: rendered.thumbnailBlob.size,
            position: draft.position,
            ...(draft.omitLocation ? { omitLocation: true } : {}),
            positionAgeMs: draft.positionAgeMs,
            addressStatus,
            address,
            recovered: true,
          });

          try {
            const commitResult = await this.db.commitPhotoFromDraft({
              id: draft.id,
              metadata,
              jpegBlob: rendered.jpegBlob,
              thumbnailBlob: rendered.thumbnailBlob,
              leaseCheck: toLeaseCheck(lock),
            });

            if (commitResult === 'committed') {
              this.applyCommittedPhoto(metadata, rendered.thumbnailBlob);
            } else if (commitResult === 'already-committed') {
              await this.refreshLastSavedPhoto();
            }
          } catch (err: unknown) {
            const isQuota = isQuotaExceededError(err);
            keepLock = true;
            this.failureLock = lock;
            this.failureContext = {
              addressStatus,
              address,
              recovered: true,
            };
            this.updateState({
              statusMessage: null,
              failure: {
                id: draft.id,
                stage: 'tx-b',
                errorName: getErrorName(err),
                message: buildFailureMessage('tx-b', isQuota),
                isQuotaError: isQuota,
                draftSavedInDb: true,
                finalJpegBlob: rendered.jpegBlob,
                thumbnailBlob: rendered.thumbnailBlob,
                cleanBlob: draft.cleanBlob,
                metadata,
                draftRecord: draft,
                fileName: draft.timestamp.fileName,
              },
            });
            break;
          }
        } finally {
          if (!keepLock) {
            await lock.release();
          }
        }
      }
    } finally {
      if (!this.disposed) {
        this.updateState({ isRecovering: false });
      }
    }
  }

  async retryFailure(): Promise<void> {
    const failure = this.state.failure;
    if (!failure || this.disposed) {
      return;
    }

    if (failure.stage === 'db-unavailable') {
      try {
        await this.db.open();
      } catch (err: unknown) {
        this.updateState({
          statusMessage: null,
          failure: {
            ...failure,
            errorName: getErrorName(err),
            message: buildFailureMessage('db-unavailable', false),
          },
        });
        return;
      }

      this.updateState({ dbUnavailable: false });

      const alreadySaved = await this.checkAlreadyCommitted(failure.id);
      if (alreadySaved) {
        await this.clearFailureAndContinue(true);
        return;
      }

      const lock = await this.tryAcquireLockForRetry(failure, {
        isNewDraft: true,
      });
      if (!lock) {
        return;
      }
      this.failureLock = lock;

      await this.retryFromStageA(failure, lock);
      return;
    }

    if (failure.stage === 'lock' || failure.stage === 'tx-a') {
      let lock = this.failureLock;
      if (!lock || !lock.isValid()) {
        const alreadySaved = await this.checkAlreadyCommitted(failure.id);
        if (alreadySaved) {
          await this.clearFailureAndContinue(true);
          return;
        }
        lock = await this.tryAcquireLockForRetry(failure, {
          isNewDraft: true,
        });
        if (!lock) {
          return;
        }
        this.failureLock = lock;
      }
      await this.retryFromStageA(failure, lock);
      return;
    }

    if (failure.stage === 'encode') {
      let lock = this.failureLock;
      if (!lock || !lock.isValid()) {
        const alreadySaved = await this.checkAlreadyCommitted(failure.id);
        if (alreadySaved) {
          await this.clearFailureAndContinue(true);
          return;
        }
        lock = await this.tryAcquireLockForRetry(failure, {
          ifAvailable: true,
          isNewDraft: !failure.draftSavedInDb,
        });
        if (!lock) {
          return;
        }
        this.failureLock = lock;
      }

      const draft = failure.draftRecord;
      const cleanBlob = failure.cleanBlob ?? draft?.cleanBlob ?? null;
      if (!draft || !cleanBlob) {
        return;
      }

      const addressStatus: AddressStatus =
        this.failureContext?.addressStatus ??
        resolveOfflineAddressStatus(draft.position, draft.addressMode, false);
      const address: AddressInfo | null =
        addressStatus === 'resolved'
          ? (this.failureContext?.address ?? null)
          : null;

      let rendered: Awaited<ReturnType<typeof renderStampedJpegAndThumbnail>>;
      try {
        rendered = await this.renderPhoto(
          cleanBlob,
          {
            timestamp: draft.timestamp,
            position: draft.position,
            ...(draft.omitLocation ? { omitLocation: true } : {}),
            addressStatus,
            address,
          },
          this.canvasPool,
        );
      } catch (err: unknown) {
        this.updateState({
          statusMessage: null,
          failure: {
            ...failure,
            stage: 'encode',
            errorName: getErrorName(err),
            message: buildFailureMessage('encode', false),
          },
        });
        return;
      }

      const metadata = this.buildPhotoMetadata({
        id: draft.id,
        timestamp: draft.timestamp,
        width: rendered.width,
        height: rendered.height,
        jpegSize: rendered.jpegBlob.size,
        thumbnailSize: rendered.thumbnailBlob.size,
        position: draft.position,
        ...(draft.omitLocation ? { omitLocation: true } : {}),
        positionAgeMs: draft.positionAgeMs,
        addressStatus,
        address,
        recovered: this.failureContext?.recovered,
      });

      const updatedFailure: StorageFailureItem = {
        ...failure,
        finalJpegBlob: rendered.jpegBlob,
        thumbnailBlob: rendered.thumbnailBlob,
        metadata,
      };

      if (!failure.draftSavedInDb) {
        await this.retryFromStageA(updatedFailure, lock);
      } else {
        await this.retryStageBOnly(updatedFailure, lock);
      }
      return;
    }

    // stage === 'tx-b' или 'delete-draft'
    let lock = this.failureLock;
    if (!lock || !lock.isValid()) {
      const alreadySaved = await this.checkAlreadyCommitted(failure.id);
      if (alreadySaved) {
        await this.clearFailureAndContinue(true);
        return;
      }
      lock = await this.tryAcquireLockForRetry(failure, {
        ifAvailable: true,
        isNewDraft: false,
      });
      if (!lock) {
        const recheck = await this.checkAlreadyCommitted(failure.id);
        if (recheck) {
          await this.clearFailureAndContinue(true);
        }
        return;
      }
      this.failureLock = lock;
    }

    await this.retryStageBOnly(failure, lock);
  }

  async discardFailureConfirmed(): Promise<void> {
    const failure = this.state.failure;
    if (!failure || this.disposed) {
      return;
    }

    if (failure.draftSavedInDb) {
      try {
        await this.db.deleteDraft(failure.id, toLeaseCheck(this.failureLock));
      } catch (err: unknown) {
        this.updateState({
          statusMessage: null,
          failure: {
            ...failure,
            stage: 'delete-draft',
            errorName: getErrorName(err),
            message: buildFailureMessage('delete-draft', isQuotaExceededError(err)),
          },
        });
        return;
      }
    }

    await this.clearFailureAndContinue(false);
  }

  async onPhotoDeleted(id: string): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.state.lastSavedPhoto?.metadata.id === id) {
      await this.refreshLastSavedPhoto();
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    for (const controller of this.activeGeocodeControllers.values()) {
      try {
        controller.abort();
      } catch {
        // Игнорируем ошибку отмены.
      }
    }
    this.activeGeocodeControllers.clear();

    this.cancelPendingCapture();

    if (this.unsubscribeCanvasPool) {
      this.unsubscribeCanvasPool();
      this.unsubscribeCanvasPool = null;
    }

    if (this.unsubscribeSync) {
      this.unsubscribeSync();
      this.unsubscribeSync = null;
    }

    const lockToRelease = this.failureLock;
    this.failureLock = null;
    if (lockToRelease) {
      void lockToRelease.release();
    }

    this.queuedItems.clear();
    this.resolveFailureWaiters();
    this.busyLockFailed = false;
    this.releaseBusyWebLock();
    this.listeners.clear();
  }

  private enqueueAcceptedCapture(
    item: AcceptedCaptureItem,
    extraPatch: Partial<PipelineState>,
  ): void {
    this.queuedItems.set(item.id, item);
    this.updateState({
      ...extraPatch,
      queueCount: this.queuedItems.size,
      statusMessage: 'Сохраняем…',
    });
    void this.processAcceptedCapture(item);
  }

  private async processAcceptedCapture(item: AcceptedCaptureItem): Promise<void> {
    // Ветка 1: БД недоступна — без обращения к БД и DaData.
    if (this.state.dbUnavailable) {
      await this.handleDbUnavailableCapture(item);
      return;
    }

    await this.waitUntilNoFailure();
    if (this.disposed) {
      this.finishQueuedItem(item.id);
      return;
    }

    // 1. Эксклюзивная блокировка черновика ДО транзакции A.
    let lock: DraftLockHandle | null;
    try {
      lock = await acquireDraftLock(item.id, this.db, {
        isNewDraft: true,
        forceFallbackLease: this.forceFallbackLease,
      });
    } catch (err: unknown) {
      // Отказ получения блокировки (например, SecurityError Web Locks):
      // не обращаемся к DaData, рендерим JPEG локально и сохраняем кадр в памяти.
      const offlineStatus = resolveOfflineAddressStatus(
        item.position,
        item.addressMode,
        item.addressRevoked || !this.addressEnabled,
      );
      const localRender = await this.tryRenderLocally(
        item.cleanBlob,
        {
          timestamp: item.timestamp,
          position: item.position,
          ...(item.omitLocation ? { omitLocation: true } : {}),
          addressStatus: offlineStatus,
          address: null,
        },
        item,
      );
      const draft = this.buildDraftRecord(item, null);

      await this.waitUntilNoFailure();
      if (this.disposed) {
        this.finishQueuedItem(item.id);
        return;
      }

      this.failureLock = null;
      this.failureContext = {
        addressStatus: offlineStatus,
        address: null,
      };
      this.queuedItems.delete(item.id);
      this.updateState({
        queueCount: this.queuedItems.size,
        statusMessage: null,
        failure: {
          id: item.id,
          stage: 'lock',
          errorName: getErrorName(err),
          message: buildFailureMessage('lock', false),
          isQuotaError: false,
          draftSavedInDb: false,
          finalJpegBlob: localRender?.jpegBlob ?? null,
          thumbnailBlob: localRender?.thumbnailBlob ?? null,
          cleanBlob: item.cleanBlob,
          metadata: localRender?.metadata ?? null,
          draftRecord: draft,
          fileName: item.timestamp.fileName,
        },
      });
      return;
    }

    if (!lock || this.disposed) {
      if (lock) {
        await lock.release();
      }
      this.finishQueuedItem(item.id);
      return;
    }

    const draft = this.buildDraftRecord(item, lock);
    let keepLock = false;

    try {
      // 2. Транзакция A: запись черновика до любых сетевых запросов.
      try {
        await this.db.putDraft(draft);
      } catch (err: unknown) {
        const isQuota = isQuotaExceededError(err);
        // НЕ вызываем DaData при ошибке транзакции A!
        const offlineStatus = resolveOfflineAddressStatus(
          item.position,
          item.addressMode,
          item.addressRevoked || !this.addressEnabled,
        );
        const localRender = await this.tryRenderLocally(
          item.cleanBlob,
          {
            timestamp: item.timestamp,
            position: item.position,
            ...(item.omitLocation ? { omitLocation: true } : {}),
            addressStatus: offlineStatus,
            address: null,
          },
          item,
        );

        await this.waitUntilNoFailure();
        if (this.disposed) {
          return;
        }

        keepLock = true;
        this.failureLock = lock;
        this.failureContext = {
          addressStatus: offlineStatus,
          address: null,
        };
        this.queuedItems.delete(item.id);
        this.updateState({
          queueCount: this.queuedItems.size,
          statusMessage: null,
          failure: {
            id: item.id,
            stage: 'tx-a',
            errorName: getErrorName(err),
            message: buildFailureMessage('tx-a', isQuota),
            isQuotaError: isQuota,
            draftSavedInDb: false,
            finalJpegBlob: localRender?.jpegBlob ?? null,
            thumbnailBlob: localRender?.thumbnailBlob ?? null,
            cleanBlob: item.cleanBlob,
            metadata: localRender?.metadata ?? null,
            draftRecord: draft,
            fileName: item.timestamp.fileName,
          },
        });
        return;
      }

      // 3. Опциональное обратное геокодирование DaData (≤ 1 запрос, до 2 с).
      let addressStatus: AddressStatus;
      let address: AddressInfo | null = null;

      if (item.position === null) {
        addressStatus = 'no-coords';
      } else if (
        item.addressMode !== 'enabled' ||
        item.addressRevoked ||
        !this.addressEnabled
      ) {
        addressStatus = 'disabled';
      } else {
        // Перед отправкой координат всегда перепроверяем актуальное сохранённое согласие.
        const consentStillValid = await this.verifyConsentBeforeGeocode();
        if (
          this.disposed ||
          !consentStillValid ||
          item.addressRevoked ||
          !this.addressEnabled
        ) {
          if (!consentStillValid && this.addressEnabled) {
            this.setAddressEnabled(false, false);
            this.onConsentRevoked?.();
          }
          addressStatus = 'disabled';
          address = null;
        } else {
          if (item.previewAddress !== undefined) {
            // Адрес уже был на экране. Не запрашиваем его повторно и не дополняем кадр позже.
            address = item.previewAddress;
            addressStatus = address ? 'resolved' : 'unavailable';
          } else if (!this.isOnline()) {
            addressStatus = 'unavailable';
          } else {
            const controller = new AbortController();
            this.activeGeocodeControllers.set(item.id, controller);
            try {
              const result = await this.reverseGeocode({
                lat: item.position.latitude,
                lon: item.position.longitude,
                signal: controller.signal,
                isOnline: this.isOnline,
              });
              if (
                item.addressRevoked ||
                !this.addressEnabled ||
                controller.signal.aborted
              ) {
                // Согласие отозвано во время запроса — поздний ответ игнорируется.
                addressStatus = 'disabled';
                address = null;
              } else if (result.status === 'resolved' && result.address) {
                addressStatus = 'resolved';
                address = result.address;
              } else {
                addressStatus = 'unavailable';
                address = null;
              }
            } catch {
              addressStatus =
                item.addressRevoked || !this.addressEnabled
                  ? 'disabled'
                  : 'unavailable';
              address = null;
            } finally {
              this.activeGeocodeControllers.delete(item.id);
            }
          }
        }
      }

      await this.waitUntilNoFailure();
      if (this.disposed) {
        return;
      }

      if (!lock.isValid()) {
        await this.refreshLastSavedPhoto();
        return;
      }

      // 4. Рендер итогового JPEG и миниатюры из чистого источника.
      const stampInput: StampInput = {
        timestamp: item.timestamp,
        position: item.position,
        ...(item.omitLocation ? { omitLocation: true } : {}),
        addressStatus,
        address,
      };

      let rendered: Awaited<ReturnType<typeof renderStampedJpegAndThumbnail>>;
      try {
        rendered = await this.renderPhoto(
          draft.cleanBlob,
          stampInput,
          this.canvasPool,
        );
      } catch (err: unknown) {
        await this.waitUntilNoFailure();
        if (this.disposed) {
          return;
        }
        keepLock = true;
        this.failureLock = lock;
        this.failureContext = {
          addressStatus,
          address,
        };
        this.queuedItems.delete(item.id);
        this.updateState({
          queueCount: this.queuedItems.size,
          statusMessage: null,
          failure: {
            id: item.id,
            stage: 'encode',
            errorName: getErrorName(err),
            message: buildFailureMessage('encode', false),
            isQuotaError: false,
            draftSavedInDb: true,
            finalJpegBlob: null,
            thumbnailBlob: null,
            cleanBlob: draft.cleanBlob,
            metadata: null,
            draftRecord: draft,
            fileName: item.timestamp.fileName,
          },
        });
        return;
      }

      await this.waitUntilNoFailure();
      if (this.disposed) {
        return;
      }

      const metadata = this.buildPhotoMetadata({
        id: item.id,
        timestamp: item.timestamp,
        width: rendered.width,
        height: rendered.height,
        jpegSize: rendered.jpegBlob.size,
        thumbnailSize: rendered.thumbnailBlob.size,
        position: item.position,
        ...(item.omitLocation ? { omitLocation: true } : {}),
        positionAgeMs: item.positionAgeMs,
        addressStatus,
        address,
      });

      // 5. Транзакция B: атомарная запись фото, JPEG, миниатюры и удаление черновика.
      try {
        const commitResult = await this.db.commitPhotoFromDraft({
          id: item.id,
          metadata,
          jpegBlob: rendered.jpegBlob,
          thumbnailBlob: rendered.thumbnailBlob,
          leaseCheck: toLeaseCheck(lock),
        });

        this.queuedItems.delete(item.id);

        if (commitResult === 'committed') {
          this.applyCommittedPhoto(metadata, rendered.thumbnailBlob);
        } else {
          this.updateState({ queueCount: this.queuedItems.size });
          await this.refreshLastSavedPhoto();
        }
      } catch (err: unknown) {
        const isQuota = isQuotaExceededError(err);
        await this.waitUntilNoFailure();
        if (this.disposed) {
          return;
        }
        keepLock = true;
        this.failureLock = lock;
        this.failureContext = {
          addressStatus,
          address,
        };
        this.queuedItems.delete(item.id);
        this.updateState({
          queueCount: this.queuedItems.size,
          statusMessage: null,
          failure: {
            id: item.id,
            stage: 'tx-b',
            errorName: getErrorName(err),
            message: buildFailureMessage('tx-b', isQuota),
            isQuotaError: isQuota,
            draftSavedInDb: true,
            finalJpegBlob: rendered.jpegBlob,
            thumbnailBlob: rendered.thumbnailBlob,
            cleanBlob: draft.cleanBlob,
            metadata,
            draftRecord: draft,
            fileName: item.timestamp.fileName,
          },
        });
      }
    } finally {
      if (this.queuedItems.has(item.id)) {
        this.queuedItems.delete(item.id);
        if (!this.disposed) {
          this.updateState({ queueCount: this.queuedItems.size });
        }
      }
      if (!keepLock) {
        await lock.release();
      }
    }
  }

  private async handleDbUnavailableCapture(
    item: AcceptedCaptureItem,
  ): Promise<void> {
    const addressStatus = resolveOfflineAddressStatus(
      item.position,
      item.addressMode,
      item.addressRevoked || !this.addressEnabled,
    );
    const draft = this.buildDraftRecord(item, null);

    try {
      const rendered = await this.renderPhoto(
        item.cleanBlob,
        {
          timestamp: item.timestamp,
          position: item.position,
          ...(item.omitLocation ? { omitLocation: true } : {}),
          addressStatus,
          address: null,
        },
        this.canvasPool,
      );

      if (this.disposed) {
        return;
      }

      const metadata = this.buildPhotoMetadata({
        id: item.id,
        timestamp: item.timestamp,
        width: rendered.width,
        height: rendered.height,
        jpegSize: rendered.jpegBlob.size,
        thumbnailSize: rendered.thumbnailBlob.size,
        position: item.position,
        ...(item.omitLocation ? { omitLocation: true } : {}),
        positionAgeMs: item.positionAgeMs,
        addressStatus,
        address: null,
      });

      this.failureContext = {
        addressStatus,
        address: null,
      };
      this.queuedItems.delete(item.id);
      this.updateState({
        queueCount: this.queuedItems.size,
        statusMessage: null,
        failure: {
          id: item.id,
          stage: 'db-unavailable',
          errorName: 'StorageUnavailableError',
          message: buildFailureMessage('db-unavailable', false),
          isQuotaError: false,
          draftSavedInDb: false,
          finalJpegBlob: rendered.jpegBlob,
          thumbnailBlob: rendered.thumbnailBlob,
          cleanBlob: item.cleanBlob,
          metadata,
          draftRecord: draft,
          fileName: item.timestamp.fileName,
        },
      });
    } catch (err: unknown) {
      if (this.disposed) {
        return;
      }
      this.failureContext = {
        addressStatus,
        address: null,
      };
      this.queuedItems.delete(item.id);
      this.updateState({
        queueCount: this.queuedItems.size,
        statusMessage: null,
        failure: {
          id: item.id,
          stage: 'encode',
          errorName: getErrorName(err),
          message: buildFailureMessage('encode', false),
          isQuotaError: false,
          draftSavedInDb: false,
          finalJpegBlob: null,
          thumbnailBlob: null,
          cleanBlob: item.cleanBlob,
          metadata: null,
          draftRecord: draft,
          fileName: item.timestamp.fileName,
        },
      });
    }
  }

  private async tryRenderLocally(
    cleanBlob: Blob,
    stampInput: StampInput,
    item: AcceptedCaptureItem,
  ): Promise<{
    jpegBlob: Blob;
    thumbnailBlob: Blob;
    metadata: PhotoMetadata;
  } | null> {
    try {
      const rendered = await this.renderPhoto(
        cleanBlob,
        stampInput,
        this.canvasPool,
      );
      const metadata = this.buildPhotoMetadata({
        id: item.id,
        timestamp: item.timestamp,
        width: rendered.width,
        height: rendered.height,
        jpegSize: rendered.jpegBlob.size,
        thumbnailSize: rendered.thumbnailBlob.size,
        position: item.position,
        ...(item.omitLocation ? { omitLocation: true } : {}),
        positionAgeMs: item.positionAgeMs,
        addressStatus: stampInput.addressStatus,
        address: stampInput.address,
      });
      return {
        jpegBlob: rendered.jpegBlob,
        thumbnailBlob: rendered.thumbnailBlob,
        metadata,
      };
    } catch {
      return null;
    }
  }

  private async retryFromStageA(
    failure: StorageFailureItem,
    lock: DraftLockHandle,
  ): Promise<void> {
    const baseDraft = failure.draftRecord;
    if (!baseDraft) {
      return;
    }

    const draft: DraftRecord =
      lock.mode === 'lease'
        ? {
            ...baseDraft,
            leaseTabId: lock.leaseTabId,
            leaseToken: lock.leaseToken,
            leaseExpiresAt: Date.now() + CAPTURE_CONFIG.LEASE_TTL_MS,
          }
        : baseDraft;

    try {
      await this.db.putDraft(draft);
    } catch (err: unknown) {
      const isQuota = isQuotaExceededError(err);
      this.updateState({
        statusMessage: null,
        failure: {
          ...failure,
          stage: 'tx-a',
          errorName: getErrorName(err),
          message: buildFailureMessage('tx-a', isQuota),
          isQuotaError: isQuota,
          draftSavedInDb: false,
          draftRecord: draft,
        },
      });
      return;
    }

    let finalJpegBlob = failure.finalJpegBlob;
    let thumbnailBlob = failure.thumbnailBlob;
    let metadata = failure.metadata;

    if (!finalJpegBlob || !thumbnailBlob || !metadata) {
      const addressStatus: AddressStatus =
        this.failureContext?.addressStatus ??
        resolveOfflineAddressStatus(draft.position, draft.addressMode, false);
      const address =
        addressStatus === 'resolved'
          ? (this.failureContext?.address ?? null)
          : null;

      try {
        const rendered = await this.renderPhoto(
          draft.cleanBlob,
          {
            timestamp: draft.timestamp,
            position: draft.position,
            ...(draft.omitLocation ? { omitLocation: true } : {}),
            addressStatus,
            address,
          },
          this.canvasPool,
        );
        finalJpegBlob = rendered.jpegBlob;
        thumbnailBlob = rendered.thumbnailBlob;
        metadata = this.buildPhotoMetadata({
          id: draft.id,
          timestamp: draft.timestamp,
          width: rendered.width,
          height: rendered.height,
          jpegSize: rendered.jpegBlob.size,
          thumbnailSize: rendered.thumbnailBlob.size,
          position: draft.position,
          ...(draft.omitLocation ? { omitLocation: true } : {}),
          positionAgeMs: draft.positionAgeMs,
          addressStatus,
          address,
        });
      } catch (err: unknown) {
        this.updateState({
          statusMessage: null,
          failure: {
            ...failure,
            stage: 'encode',
            errorName: getErrorName(err),
            message: buildFailureMessage('encode', false),
            isQuotaError: false,
            draftSavedInDb: true,
            draftRecord: draft,
          },
        });
        return;
      }
    }

    const updatedFailure: StorageFailureItem = {
      ...failure,
      draftSavedInDb: true,
      draftRecord: draft,
      finalJpegBlob,
      thumbnailBlob,
      metadata,
    };

    await this.retryStageBOnly(updatedFailure, lock);
  }

  private async retryStageBOnly(
    failure: StorageFailureItem,
    lock: DraftLockHandle,
  ): Promise<void> {
    if (!failure.finalJpegBlob || !failure.thumbnailBlob || !failure.metadata) {
      return;
    }

    try {
      const commitResult = await this.db.commitPhotoFromDraft({
        id: failure.id,
        metadata: failure.metadata,
        jpegBlob: failure.finalJpegBlob,
        thumbnailBlob: failure.thumbnailBlob,
        leaseCheck: toLeaseCheck(lock),
      });

      if (commitResult === 'committed') {
        const meta = failure.metadata;
        const thumb = failure.thumbnailBlob;
        await this.clearFailureAndContinue(false);
        this.applyCommittedPhoto(meta, thumb);
        return;
      }

      if (commitResult === 'already-committed') {
        await this.clearFailureAndContinue(true);
        return;
      }

      // draft-missing или lease-lost: перепроверяем, не сохранён ли снимок другим окном.
      const alreadySaved = await this.checkAlreadyCommitted(failure.id);
      if (alreadySaved) {
        await this.clearFailureAndContinue(true);
        return;
      }

      this.updateState({
        statusMessage: null,
        failure: {
          ...failure,
          stage: 'tx-b',
          message:
            'Временный черновик недоступен или изменён другим окном. Сохраните готовый снимок через экспорт.',
        },
      });
    } catch (err: unknown) {
      const isQuota = isQuotaExceededError(err);
      this.updateState({
        statusMessage: null,
        failure: {
          ...failure,
          stage: 'tx-b',
          errorName: getErrorName(err),
          message: buildFailureMessage('tx-b', isQuota),
          isQuotaError: isQuota,
          draftSavedInDb: true,
        },
      });
    }
  }

  async verifyConsentBeforeGeocode(): Promise<boolean> {
    if (this.disposed || !this.addressEnabled) {
      return false;
    }

    if (this.verifyAddressConsent) {
      try {
        const verified = await this.verifyAddressConsent();
        return verified && !this.disposed && this.addressEnabled;
      } catch {
        return false;
      }
    }

    const marker = readLocalConsentMarker();
    if (marker?.forceDisabled) {
      return false;
    }

    try {
      const dbSettings = await this.db.getSettings();
      if (dbSettings.updatedAtEpochMs > 0 && !dbSettings.daDataEnabled) {
        return false;
      }
      if (
        marker &&
        !marker.addressEnabled &&
        dbSettings.updatedAtEpochMs > 0 &&
        marker.updatedAtEpochMs >= dbSettings.updatedAtEpochMs
      ) {
        return false;
      }
    } catch {
      return false;
    }

    return this.addressEnabled;
  }

  private async tryAcquireLockForRetry(
    failure: StorageFailureItem,
    options: { ifAvailable?: boolean; isNewDraft: boolean },
  ): Promise<DraftLockHandle | null> {
    try {
      return await acquireDraftLock(failure.id, this.db, {
        ifAvailable: options.ifAvailable,
        isNewDraft: options.isNewDraft,
        forceFallbackLease: this.forceFallbackLease,
      });
    } catch (err: unknown) {
      if (!this.disposed) {
        this.updateState({
          statusMessage: null,
          failure: {
            ...failure,
            errorName: getErrorName(err),
            message: buildFailureMessage('lock', false),
          },
        });
      }
      return null;
    }
  }

  private async checkAlreadyCommitted(id: string): Promise<boolean> {
    try {
      const existing = await this.db.getPhotoMetadata(id);
      return existing !== undefined;
    } catch {
      return false;
    }
  }

  private async clearFailureAndContinue(refreshLatest: boolean): Promise<void> {
    const lock = this.failureLock;
    this.failureLock = null;
    this.failureContext = null;

    if (lock) {
      await lock.release();
    }

    if (!this.disposed) {
      this.updateState({
        failure: null,
        statusMessage:
          this.queuedItems.size > 0
            ? 'Сохраняем…'
            : refreshLatest
              ? 'Сохранено в GeoProof'
              : null,
      });

      if (refreshLatest) {
        await this.refreshLastSavedPhoto();
      }
    }

    this.resolveFailureWaiters();
  }

  private applyCommittedPhoto(
    metadata: PhotoMetadata,
    thumbnailBlob: Blob,
  ): void {
    if (this.disposed) {
      return;
    }
    const nextLatest = isNewerPhoto(
      metadata,
      this.state.lastSavedPhoto?.metadata ?? null,
    )
      ? { metadata, thumbnailBlob }
      : this.state.lastSavedPhoto;

    this.updateState({
      queueCount: this.queuedItems.size,
      lastSavedPhoto: nextLatest,
      statusMessage: 'Сохранено в GeoProof',
    });

    this.sync.post({
      type: 'gallery-updated',
      tabId: getTabId(),
    });
  }

  private buildDraftRecord(
    item: AcceptedCaptureItem,
    lock: DraftLockHandle | null,
  ): DraftRecord {
    const draft: DraftRecord = {
      id: item.id,
      cleanBlob: item.cleanBlob,
      width: item.width,
      height: item.height,
      timestamp: item.timestamp,
      position: item.position,
      ...(item.omitLocation ? { omitLocation: true } : {}),
      positionAgeMs: item.positionAgeMs,
      addressMode: item.addressMode,
      ...(item.previewAddress && !item.addressRevoked ? { previewAddress: item.previewAddress } : {}),
      draftFormatVersion: CAPTURE_CONFIG.DRAFT_FORMAT_VERSION,
      createdAtEpochMs: Date.now(),
    };

    if (lock && lock.mode === 'lease') {
      draft.leaseTabId = lock.leaseTabId;
      draft.leaseToken = lock.leaseToken;
      draft.leaseExpiresAt = Date.now() + CAPTURE_CONFIG.LEASE_TTL_MS;
    }

    return draft;
  }

  private buildPhotoMetadata(params: {
    id: string;
    timestamp: CapturedTimestamp;
    width: number;
    height: number;
    jpegSize: number;
    thumbnailSize: number;
    position: GeoPositionSnapshot | null;
    positionAgeMs: number | null;
    omitLocation?: boolean;
    addressStatus: AddressStatus;
    address: AddressInfo | null;
    recovered?: boolean;
  }): PhotoMetadata {
    const meta: PhotoMetadata = {
      id: params.id,
      capturedAtEpochMs: params.timestamp.capturedAtEpochMs,
      localDateKey: params.timestamp.localDateKey,
      utcOffsetMinutes: params.timestamp.utcOffsetMinutes,
      timestamp: params.timestamp,
      fileName: params.timestamp.fileName,
      width: params.width,
      height: params.height,
      sizeBytes: params.jpegSize,
      thumbnailSizeBytes: params.thumbnailSize,
      position: params.position,
      ...(params.omitLocation ? { omitLocation: true } : {}),
      positionAgeMs: params.positionAgeMs,
      addressStatus: params.addressStatus,
      address: params.address,
      stampVersion: CAPTURE_CONFIG.STAMP_VERSION,
    };

    if (params.recovered) {
      meta.recovered = true;
    }

    return meta;
  }

  private markUnreadableDraft(id: string): void {
    if (this.state.unreadableDraftIds.includes(id)) {
      return;
    }
    this.updateState({
      unreadableDraftIds: [...this.state.unreadableDraftIds, id],
    });
  }

  private finishQueuedItem(id: string): void {
    if (this.queuedItems.delete(id) && !this.disposed) {
      this.updateState({ queueCount: this.queuedItems.size });
    }
  }

  private waitUntilNoFailure(): Promise<void> {
    if (this.state.failure === null || this.disposed) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.failureWaiters.push(resolve);
    });
  }

  private resolveFailureWaiters(): void {
    while (this.failureWaiters.length > 0) {
      const waiter = this.failureWaiters.shift();
      waiter?.();
    }
  }

  private updateState(patch: Partial<PipelineState>): void {
    this.state = {
      ...this.state,
      ...patch,
    };
    this.syncBusyWebLock();
    for (const listener of this.listeners) {
      try {
        listener(this.state);
      } catch {
        // Ошибка подписчика не должна прерывать уведомление остальных.
      }
    }
  }

  private syncBusyWebLock(): void {
    if (!hasWebLocks()) {
      return;
    }
    const shouldHold = !this.disposed && this.isBusy();
    this.busyLockWanted = shouldHold;

    if (!shouldHold) {
      this.busyLockFailed = false;
      this.releaseBusyWebLock();
      return;
    }

    if (this.busyLockHeld || this.busyLockFailed) {
      return;
    }

    this.busyLockHeld = true;
    let acquisitionFailed = false;

    let lockPromise: Promise<unknown>;
    try {
      lockPromise = Promise.resolve(
        navigator.locks.request(LOCK_NAMES.BUSY, { mode: 'shared' }, () => {
          this.busyLockFailed = false;
          if (!this.busyLockWanted || this.disposed) {
            return;
          }
          return new Promise<void>((resolve) => {
            this.busyLockRelease = resolve;
          });
        }),
      );
    } catch {
      this.busyLockHeld = false;
      this.busyLockFailed = true;
      return;
    }

    void lockPromise
      .catch(() => {
        acquisitionFailed = true;
        this.busyLockFailed = true;
      })
      .finally(() => {
        this.busyLockRelease = null;
        this.busyLockHeld = false;
        if (!acquisitionFailed && this.busyLockWanted && !this.disposed) {
          this.syncBusyWebLock();
        }
      });
  }

  private releaseBusyWebLock(): void {
    this.busyLockWanted = false;
    if (this.busyLockRelease) {
      const release = this.busyLockRelease;
      this.busyLockRelease = null;
      release();
    }
  }
}
