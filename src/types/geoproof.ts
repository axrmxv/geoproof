export type ScreenId = 'camera' | 'gallery' | 'settings';

export interface CapturedTimestamp {
  /** Unix epoch в миллисекундах из единого Date */
  capturedAtEpochMs: number;
  /** Смещение локальной зоны от UTC в минутах (положительное к востоку от UTC, например +180 для UTC+03:00) */
  utcOffsetMinutes: number;
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hours: number; // 0..23
  minutes: number; // 0..59
  seconds: number; // 0..59
  milliseconds: number; // 0..999
  /** Ключ группировки по местной дате съёмки YYYY-MM-DD */
  localDateKey: string;
  /** Строка штампа: ДД.ММ.ГГГГ  ЧЧ:ММ:СС  UTC±ЧЧ:ММ */
  formattedStampTime: string;
  /** Имя файла: GeoProof_YYYYMMDD_HHmmss_SSS.jpg */
  fileName: string;
}

export interface GeoPositionSnapshot {
  latitude: number;
  longitude: number;
  accuracy: number;
  /** Исходный timestamp объекта GeolocationPosition (не заменяется временем приёма) */
  timestamp: number;
  /** Диагностическое время приёма события watchPosition */
  receivedAtEpochMs: number;
}

export type PositionEvaluationStatus =
  | 'valid'
  | 'low-accuracy'
  | 'missing'
  | 'stale'
  | 'future'
  | 'invalid';

export interface PositionEvaluation {
  status: PositionEvaluationStatus;
  ageMs: number | null;
  position: GeoPositionSnapshot | null;
}

export type LiveGeoStatus =
  | 'idle'
  | 'searching'
  | 'ready'
  | 'low-accuracy'
  | 'stale'
  | 'denied'
  | 'timeout'
  | 'unavailable'
  | 'unsupported';

export interface LiveGeoState {
  status: LiveGeoStatus;
  position: GeoPositionSnapshot | null;
  ageMs: number | null;
  errorCode?: number;
}

export type AddressStatus = 'disabled' | 'no-coords' | 'resolved' | 'unavailable';

export interface AddressInfo {
  /** Короткое отображение адреса без префикса "≈ " */
  displayText: string;
  city?: string;
  street?: string;
  housenumber?: string;
  formatted?: string;
  /** Компактная подпись источников для штампа JPEG */
  attributionText: string;
  datasourceName?: string;
  datasourceAttribution?: string;
}

export type DraftAddressMode = 'enabled' | 'disabled' | 'no-coords';

export interface DraftRecord {
  omitLocation?: boolean;
  previewAddress?: AddressInfo | null;
  id: string;
  cleanBlob: Blob;
  width: number;
  height: number;
  timestamp: CapturedTimestamp;
  position: GeoPositionSnapshot | null;
  positionAgeMs: number | null;
  addressMode: DraftAddressMode;
  draftFormatVersion: number;
  createdAtEpochMs: number;
  /** Поля fallback-аренды при отсутствии Web Locks */
  leaseTabId?: string;
  leaseExpiresAt?: number;
  leaseToken?: number;
}

export interface PhotoMetadata {
  omitLocation?: boolean;
  id: string;
  capturedAtEpochMs: number;
  localDateKey: string;
  utcOffsetMinutes: number;
  timestamp: CapturedTimestamp;
  fileName: string;
  width: number;
  height: number;
  sizeBytes: number;
  thumbnailSizeBytes: number;
  position: GeoPositionSnapshot | null;
  positionAgeMs: number | null;
  addressStatus: AddressStatus;
  address: AddressInfo | null;
  stampVersion: number;
  recovered?: boolean;
}

export interface ImageRecord {
  id: string;
  blob: Blob;
}

export interface ThumbnailRecord {
  id: string;
  blob: Blob;
}

export interface SettingsRecord {
  daDataEnabled?: boolean;
  key: 'app';
  addressEnabled: boolean;
  onboardingDismissed: boolean;
  updatedAtEpochMs: number;
}

export interface PhotoPageCursor {
  capturedAtEpochMs: number;
  id: string;
}

export interface PhotoPageResult {
  items: PhotoMetadata[];
  nextCursor: PhotoPageCursor | null;
  hasMore: boolean;
}

export interface HistoryStats {
  count: number;
  totalBytes: number;
  imagesBytes: number;
  thumbnailsBytes: number;
}

export interface StorageEstimateInfo {
  supported: boolean;
  usageBytes: number | null;
  quotaBytes: number | null;
  availableBytes: number | null;
  persisted: boolean | null;
  persistSupported: boolean;
}

export type CameraErrorKind =
  | 'insecure-context'
  | 'permission-denied'
  | 'device-busy'
  | 'not-found'
  | 'overconstrained'
  | 'unsupported'
  | 'track-ended'
  | 'unknown';

export interface CameraErrorInfo {
  kind: CameraErrorKind;
  message: string;
}

export type CameraStatus =
  | 'idle'
  | 'starting'
  | 'ready'
  | 'paused-orientation'
  | 'track-muted'
  | 'track-ended'
  | 'error';

export interface PendingConfirmation {
  id: string;
  reason: 'low-accuracy' | 'no-position';
  evaluation: PositionEvaluation;
  timestamp: CapturedTimestamp;
  previewUrl: string;
  width: number;
  height: number;
  addressEnabledAtCapture: boolean;
}

export type StorageFailureStage =
  | 'db-unavailable'
  | 'lock'
  | 'tx-a'
  | 'encode'
  | 'tx-b'
  | 'delete-draft';

export interface StorageFailureItem {
  id: string;
  stage: StorageFailureStage;
  errorName: string;
  message: string;
  isQuotaError: boolean;
  draftSavedInDb: boolean;
  finalJpegBlob: Blob | null;
  thumbnailBlob: Blob | null;
  cleanBlob: Blob | null;
  metadata: PhotoMetadata | null;
  draftRecord: DraftRecord | null;
  fileName: string;
}

export interface PipelineState {
  queueCount: number;
  maxQueueSize: number;
  isCapturingCanvas: boolean;
  isCanvasBusy: boolean;
  isUpdateInProgress: boolean;
  isRecovering: boolean;
  dbUnavailable: boolean;
  dbBlocked: boolean;
  dbVersionChanged: boolean;
  lastSavedPhoto: { metadata: PhotoMetadata; thumbnailBlob: Blob } | null;
  statusMessage: string | null;
  failure: StorageFailureItem | null;
  unreadableDraftIds: string[];
  pendingConfirmation: PendingConfirmation | null;
}

export type PlatformKind = 'android' | 'ios' | 'desktop';

export interface EnvironmentInfo {
  platform: PlatformKind;
  isStandalone: boolean;
  isInAppBrowser: boolean;
  inAppBrowserName: string | null;
  isSecureContext: boolean;
  isOnline: boolean;
  isSafari: boolean;
  isChrome: boolean;
}

export interface StampInput {
  omitLocation?: boolean;
  timestamp: CapturedTimestamp;
  position: GeoPositionSnapshot | null;
  addressStatus: AddressStatus;
  address: AddressInfo | null;
}

export interface GeocoderResult {
  status: 'resolved' | 'unavailable';
  address: AddressInfo | null;
  errorKind?: 'offline' | 'no-key' | 'aborted' | 'timeout' | 'http-429' | 'http-5xx' | 'http-error' | 'network-cors' | 'parse-error' | 'empty';
  httpStatus?: number;
}

export interface ExportBatchValidation {
  ok: boolean;
  count: number;
  totalBytes: number;
  reason?: 'empty' | 'too-many-files' | 'too-large';
}

export interface PreparedExport {
  files: File[];
  canShareFiles: boolean;
  totalBytes: number;
  singleBlobUrl?: string;
  /** Точный упорядоченный список ID снимков, из которых собран пакет */
  photoIds: string[];
  /** Канонический ключ выбора для синхронной сверки перед отправкой */
  selectionKey: string;
}

export type ExportOutcome =
  | { status: 'shared' }
  | { status: 'cancelled' }
  | { status: 'downloaded' }
  | { status: 'manual-ios'; fileName: string; blob: Blob }
  | { status: 'fallback-per-file'; reason: string }
  | { status: 'error'; message: string };

export type OfflineReadinessStatus =
  | 'checking'
  | 'ready'
  | 'pending'
  | 'incomplete'
  | 'error'
  | 'unsupported';

export interface SwUpdateState {
  offlineReady: boolean;
  offlineStatus: OfflineReadinessStatus;
  registerError: string | null;
  offlineCacheWarning?: string | null;
  missingShellResources?: string[];
  isRepairingCache?: boolean;
  needRefresh: boolean;
  isUpdating: boolean;
  updateBlockedReason: string | null;
  canPromptInstall: boolean;
}
