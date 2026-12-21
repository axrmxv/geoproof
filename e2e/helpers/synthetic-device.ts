import { createHash } from 'node:crypto';
import type { Page } from '@playwright/test';

export const FRAME_PALETTE: ReadonlyArray<readonly [number, number, number]> = [
  [220, 40, 40], // #1: red
  [35, 190, 65], // #2: green
  [40, 110, 235], // #3: blue
  [235, 195, 30], // #4: yellow
  [210, 50, 210], // #5: magenta
  [30, 200, 210], // #6: cyan
  [240, 120, 30], // #7: orange
  [135, 65, 230], // #8: violet
  [120, 215, 45], // #9: lime
  [235, 70, 145], // #10: pink
  [50, 165, 145], // #11: teal
  [190, 140, 80], // #12: ochre
];

export interface SyntheticPosition {
  lat: number;
  lon: number;
  accuracy: number;
  timestamp?: number;
}

export type SyntheticShareBehavior =
  | 'abort'
  | 'resolve'
  | 'not-allowed'
  | 'unsupported';

export interface SyntheticDeviceOptions {
  width?: number;
  height?: number;
  initialFrameIndex?: number;
  initialPosition?: SyntheticPosition | null;
  initialClockEpochMs?: number | null;
  shareBehavior?: SyntheticShareBehavior;
  trackCspViolations?: boolean;
}

export interface RecordedShareCall {
  keys: string[];
  fileNames: string[];
  fileCount: number;
}

export interface RecordedCspViolation {
  violatedDirective: string;
  blockedURI: string;
}

export interface IdbPhotoSummary {
  id: string;
  fileName: string;
  width: number;
  height: number;
  sizeBytes: number;
  capturedAtEpochMs: number;
  position: {
    latitude: number;
    longitude: number;
    accuracy: number;
    timestamp: number;
  } | null;
  addressStatus: string;
  addressText: string | null;
  recovered?: boolean;
}

export interface IdbSnapshot {
  draftIds: string[];
  photos: IdbPhotoSummary[];
  imageIds: string[];
  thumbnailIds: string[];
}

export interface PhotoBlobDigest {
  sha256: string;
  size: number;
  type: string;
  magicHex: string;
}

export interface DecodedJpegAnalysis {
  width: number;
  height: number;
  sizeBytes: number;
  mimeType: string;
  magicHex: string;
  probeRgb: [number, number, number];
  topLeftCornerRgb: [number, number, number];
  topRightCornerRgb: [number, number, number];
  stampBandDarkRatio: number;
  stampBandBrightPixelCount: number;
}

export interface SeedDraftOptions {
  id: string;
  frameIndex?: number;
  width?: number;
  height?: number;
  capturedAtEpochMs?: number;
  position?: SyntheticPosition | null;
  addressMode?: 'enabled' | 'disabled' | 'no-coords';
}

export interface CacheStorageEntry {
  cacheName: string;
  url: string;
  contentType: string;
}

interface SyntheticTestBridge {
  setFrameIndex: (n: number) => void;
  getFrameIndex: () => number;
  setPosition: (pos: SyntheticPosition | null) => void;
  triggerGeolocationError: (code: number) => void;
  setClock: (epochMs: number | null) => void;
  setShareBehavior: (mode: SyntheticShareBehavior) => void;
  getShareCalls: () => RecordedShareCall[];
  getCspViolations: () => RecordedCspViolation[];
  getActiveWatchCount: () => number;
  getActiveStreamCount: () => number;
}

interface BrowserCanvasContext2D {
  fillStyle: string;
  font: string;
  textAlign: string;
  textBaseline: string;
  fillRect: (x: number, y: number, w: number, h: number) => void;
  fillText: (text: string, x: number, y: number) => void;
  drawImage: (source: unknown, dx: number, dy: number, dw: number, dh: number) => void;
  getImageData: (sx: number, sy: number, sw: number, sh: number) => {
    data: Uint8ClampedArray;
  };
}

interface BrowserCanvasElement {
  width: number;
  height: number;
  getContext: (type: '2d') => BrowserCanvasContext2D | null;
  toBlob: (cb: (blob: Blob | null) => void, type?: string, quality?: number) => void;
}

interface BrowserVideoElement {
  readyState: number;
  videoWidth: number;
  videoHeight: number;
  paused: boolean;
}

interface BrowserImageElement {
  naturalWidth: number;
  naturalHeight: number;
  width: number;
  height: number;
  src: string;
  onload: (() => void) | null;
  onerror: (() => void) | null;
}

interface BrowserDocument {
  createElement: (tag: string) => unknown;
  querySelector: (selector: string) => unknown;
}

interface BrowserIdbRequest<T = unknown> {
  result: T;
  error: unknown;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
  onupgradeneeded?: (() => void) | null;
}

interface BrowserIdbObjectStore {
  get: (key: string) => BrowserIdbRequest;
  getAll: () => BrowserIdbRequest<unknown[]>;
  getAllKeys: () => BrowserIdbRequest<unknown[]>;
  put: (value: unknown) => BrowserIdbRequest;
  createIndex?: (name: string, keyPath: string | string[], opts?: { unique?: boolean }) => void;
}

interface BrowserIdbTransaction {
  objectStore: (name: string) => BrowserIdbObjectStore;
  oncomplete: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
}

interface BrowserIdbDatabase {
  objectStoreNames: { contains: (name: string) => boolean };
  createObjectStore: (name: string, opts: { keyPath: string }) => BrowserIdbObjectStore;
  transaction: (names: string | string[], mode?: 'readonly' | 'readwrite') => BrowserIdbTransaction;
  close: () => void;
}

interface BrowserLockManager {
  request: (
    name: string,
    options: { mode?: 'exclusive' | 'shared'; ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<void> | void,
  ) => Promise<void>;
}

interface BrowserSwRegistration {
  active: unknown;
  waiting: unknown;
  installing: unknown;
  update: () => Promise<void>;
}

interface BrowserNavigator {
  locks?: BrowserLockManager;
  serviceWorker?: {
    controller: unknown;
    ready: Promise<BrowserSwRegistration>;
    getRegistration: () => Promise<BrowserSwRegistration | undefined>;
  };
}

interface BrowserCache {
  keys: () => Promise<Array<{ url: string }>>;
  match: (req: { url: string }) => Promise<Response | undefined>;
}

interface BrowserGlobalEnv {
  __geoproofTest?: SyntheticTestBridge;
  __geoproofHeldLocks?: Record<string, () => void>;
  document: BrowserDocument;
  navigator: BrowserNavigator;
  indexedDB: {
    open: (name: string, version?: number) => BrowserIdbRequest<BrowserIdbDatabase>;
  };
  caches?: {
    keys: () => Promise<string[]>;
    open: (name: string) => Promise<BrowserCache>;
  };
  Image: new () => BrowserImageElement;
  URL: {
    createObjectURL: (blob: Blob) => string;
    revokeObjectURL: (url: string) => void;
  };
  crypto: {
    subtle: {
      digest: (algorithm: string, data: ArrayBuffer) => Promise<ArrayBuffer>;
    };
  };
  atob: (data: string) => string;
}

export function getExpectedFrameColor(
  frameIndex: number,
): readonly [number, number, number] {
  const safeIndex = Math.max(1, Math.floor(frameIndex));
  return FRAME_PALETTE[(safeIndex - 1) % FRAME_PALETTE.length];
}

export function isRgbClose(
  actual: readonly [number, number, number],
  expected: readonly [number, number, number],
  tolerance = 45,
): boolean {
  return (
    Math.abs(actual[0] - expected[0]) <= tolerance &&
    Math.abs(actual[1] - expected[1]) <= tolerance &&
    Math.abs(actual[2] - expected[2]) <= tolerance
  );
}

export function computeSha256Hex(buffer: Uint8Array): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function buildSyntheticDeviceInitScript(options: Required<SyntheticDeviceOptions>): string {
  const serializedConfig = JSON.stringify({
    width: options.width,
    height: options.height,
    initialFrameIndex: options.initialFrameIndex,
    initialPosition: options.initialPosition,
    initialClockEpochMs: options.initialClockEpochMs,
    shareBehavior: options.shareBehavior,
    trackCspViolations: options.trackCspViolations,
    palette: FRAME_PALETTE,
  });

  return `(() => {
    const cfg = ${serializedConfig};

    // ===== 1. Опциональные управляемые часы =====
    const NativeDate = Date;
    let fixedEpochMs = typeof cfg.initialClockEpochMs === 'number' ? cfg.initialClockEpochMs : null;

    function nowMs() {
      return fixedEpochMs !== null ? fixedEpochMs : NativeDate.now();
    }

    function PatchedDate(...args) {
      if (!(this instanceof PatchedDate)) {
        return new NativeDate(nowMs()).toString();
      }
      if (args.length === 0) {
        return new NativeDate(nowMs());
      }
      return new NativeDate(...args);
    }
    PatchedDate.now = () => nowMs();
    PatchedDate.parse = NativeDate.parse.bind(NativeDate);
    PatchedDate.UTC = NativeDate.UTC.bind(NativeDate);
    PatchedDate.prototype = NativeDate.prototype;
    Object.setPrototypeOf(PatchedDate, NativeDate);
    window.Date = PatchedDate;

    // ===== 2. Учёт нарушений CSP =====
    const cspViolations = [];
    if (cfg.trackCspViolations) {
      window.addEventListener('securitypolicyviolation', (ev) => {
        cspViolations.push({
          violatedDirective: String(ev.violatedDirective || ''),
          blockedURI: String(ev.blockedURI || ''),
        });
      });
    }

    // ===== 3. Синтетический видеопоток =====
    let currentFrameIndex = Math.max(1, Number(cfg.initialFrameIndex) || 1);
    const activeCanvases = new Set();

    function drawFrameOnCanvas(canvas, frameIdx) {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const w = canvas.width;
      const h = canvas.height;
      const rgb = cfg.palette[(Math.max(1, frameIdx) - 1) % cfg.palette.length];
      const upperHeight = Math.floor(h * 0.72);

      // Верхние 72% — уникальный цвет кадра
      ctx.fillStyle = 'rgb(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ')';
      ctx.fillRect(0, 0, w, upperHeight);

      // Нижние 28% — светлый фон, чтобы уверенно отличать тёмную подложку штампа и белый текст
      ctx.fillStyle = '#e8eef5';
      ctx.fillRect(0, upperHeight, w, h - upperHeight);

      // Контрольные угловые квадраты (проверка отсутствия скрытой обрезки)
      const corner = Math.max(32, Math.floor(Math.min(w, h) * 0.065));
      ctx.fillStyle = '#ff0000';
      ctx.fillRect(0, 0, corner, corner);
      ctx.fillStyle = '#00ff00';
      ctx.fillRect(w - corner, 0, corner, corner);
      ctx.fillStyle = '#0000ff';
      ctx.fillRect(0, h - corner, corner, corner);
      ctx.fillStyle = '#ffff00';
      ctx.fillRect(w - corner, h - corner, corner, corner);

      // Крупная контрастная метка FRAME #NN в правой половине кадра
      // (левая верхняя зона 12%..32% остаётся чистым цветом кадра для точного RGB-сэмпла)
      const badgeX = Math.floor(w * 0.44);
      const badgeY = Math.floor(h * 0.14);
      const badgeW = Math.floor(w * 0.48);
      const badgeH = Math.floor(h * 0.24);
      ctx.fillStyle = 'rgba(10, 14, 20, 0.85)';
      ctx.fillRect(badgeX, badgeY, badgeW, badgeH);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold ' + Math.max(36, Math.floor(h * 0.09)) + 'px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const label = 'FRAME #' + String(frameIdx).padStart(2, '0');
      ctx.fillText(label, badgeX + Math.floor(badgeW / 2), badgeY + Math.floor(badgeH / 2));
    }

    function createSyntheticStream() {
      const canvas = document.createElement('canvas');
      canvas.width = cfg.width;
      canvas.height = cfg.height;
      drawFrameOnCanvas(canvas, currentFrameIndex);

      if (typeof canvas.captureStream !== 'function') {
        throw new DOMException('captureStream is unavailable', 'NotSupportedError');
      }

      const stream = canvas.captureStream(15);
      const entry = {
        canvas,
        stream,
        timer: setInterval(() => {
          drawFrameOnCanvas(canvas, currentFrameIndex);
        }, 120),
      };
      activeCanvases.add(entry);

      const tracks = stream.getTracks();
      for (const track of tracks) {
        const origStop = track.stop.bind(track);
        track.stop = () => {
          clearInterval(entry.timer);
          activeCanvases.delete(entry);
          origStop();
        };
      }

      return stream;
    }

    const fakeMediaDevices = {
      getUserMedia: async () => createSyntheticStream(),
    };

    try {
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        writable: true,
        value: fakeMediaDevices,
      });
    } catch {
      if (navigator.mediaDevices) {
        navigator.mediaDevices.getUserMedia = fakeMediaDevices.getUserMedia;
      }
    }

    // ===== 4. Управляемая геолокация =====
    let currentPosition = cfg.initialPosition ? { ...cfg.initialPosition } : null;
    let nextWatchId = 1;
    const watchers = new Map();

    function makeGeoPosition(pos) {
      const ts = typeof pos.timestamp === 'number' ? pos.timestamp : nowMs();
      return {
        coords: {
          latitude: pos.lat,
          longitude: pos.lon,
          accuracy: pos.accuracy,
          altitude: null,
          altitudeAccuracy: null,
          heading: null,
          speed: null,
        },
        timestamp: ts,
      };
    }

    const fakeGeolocation = {
      watchPosition(success, error) {
        const id = nextWatchId++;
        watchers.set(id, { success, error });
        if (currentPosition !== null) {
          const snapshot = makeGeoPosition(currentPosition);
          setTimeout(() => {
            if (watchers.has(id)) {
              success(snapshot);
            }
          }, 15);
        }
        return id;
      },
      getCurrentPosition(success, error) {
        if (currentPosition !== null) {
          const snapshot = makeGeoPosition(currentPosition);
          setTimeout(() => success(snapshot), 15);
        } else if (typeof error === 'function') {
          setTimeout(
            () =>
              error({
                code: 2,
                message: 'Position unavailable',
                PERMISSION_DENIED: 1,
                POSITION_UNAVAILABLE: 2,
                TIMEOUT: 3,
              }),
            15,
          );
        }
      },
      clearWatch(id) {
        watchers.delete(id);
      },
    };

    try {
      Object.defineProperty(navigator, 'geolocation', {
        configurable: true,
        writable: true,
        value: fakeGeolocation,
      });
    } catch {
      // В некоторых окружениях свойство может быть непереопределяемым; подменяем методы.
      if (navigator.geolocation) {
        navigator.geolocation.watchPosition = fakeGeolocation.watchPosition;
        navigator.geolocation.getCurrentPosition = fakeGeolocation.getCurrentPosition;
        navigator.geolocation.clearWatch = fakeGeolocation.clearWatch;
      }
    }

    // ===== 5. Управляемый Web Share API =====
    let shareBehavior = cfg.shareBehavior;
    const shareCalls = [];

    function fakeCanShare(data) {
      if (shareBehavior === 'unsupported') {
        return false;
      }
      return Boolean(data && Array.isArray(data.files) && data.files.length > 0);
    }

    async function fakeShare(data) {
      const keys = data && typeof data === 'object' ? Object.keys(data) : [];
      const files = data && Array.isArray(data.files) ? data.files : [];
      shareCalls.push({
        keys,
        fileNames: files.map((f) => String(f && f.name ? f.name : '')),
        fileCount: files.length,
      });

      if (shareBehavior === 'abort') {
        throw new DOMException('Share cancelled by user', 'AbortError');
      }
      if (shareBehavior === 'not-allowed') {
        throw new DOMException('Share not allowed', 'NotAllowedError');
      }
      if (shareBehavior === 'unsupported') {
        throw new TypeError('Share is unsupported');
      }
    }

    try {
      Object.defineProperty(navigator, 'canShare', {
        configurable: true,
        writable: true,
        value: fakeCanShare,
      });
      Object.defineProperty(navigator, 'share', {
        configurable: true,
        writable: true,
        value: fakeShare,
      });
    } catch {
      // Игнорируем, если окружение запрещает переопределение Web Share.
    }

    // ===== 6. Публичный мост для E2E-тестов =====
    window.__geoproofTest = {
      setFrameIndex(n) {
        currentFrameIndex = Math.max(1, Math.floor(Number(n) || 1));
        for (const entry of activeCanvases) {
          drawFrameOnCanvas(entry.canvas, currentFrameIndex);
        }
      },
      getFrameIndex() {
        return currentFrameIndex;
      },
      setPosition(pos) {
        currentPosition = pos ? { ...pos } : null;
        if (currentPosition !== null) {
          const snapshot = makeGeoPosition(currentPosition);
          for (const watcher of watchers.values()) {
            try {
              watcher.success(snapshot);
            } catch {
              // Игнорируем ошибку отдельного слушателя.
            }
          }
        }
      },
      triggerGeolocationError(code) {
        const err = {
          code,
          message: 'Synthetic geolocation error ' + String(code),
          PERMISSION_DENIED: 1,
          POSITION_UNAVAILABLE: 2,
          TIMEOUT: 3,
        };
        for (const watcher of watchers.values()) {
          if (typeof watcher.error === 'function') {
            try {
              watcher.error(err);
            } catch {
              // Игнорируем ошибку отдельного слушателя.
            }
          }
        }
      },
      setClock(epochMs) {
        fixedEpochMs = typeof epochMs === 'number' ? epochMs : null;
      },
      setShareBehavior(mode) {
        shareBehavior = mode;
      },
      getShareCalls() {
        return shareCalls.slice();
      },
      getCspViolations() {
        return cspViolations.slice();
      },
      getActiveWatchCount() {
        return watchers.size;
      },
      getActiveStreamCount() {
        return activeCanvases.size;
      },
    };
  })();`;
}

export async function installSyntheticDevice(
  page: Page,
  options: SyntheticDeviceOptions = {},
): Promise<void> {
  const resolved: Required<SyntheticDeviceOptions> = {
    width: options.width ?? 1280,
    height: options.height ?? 720,
    initialFrameIndex: options.initialFrameIndex ?? 1,
    initialPosition:
      options.initialPosition === undefined
        ? { lat: 55.68342, lon: 37.53018, accuracy: 12 }
        : options.initialPosition,
    initialClockEpochMs: options.initialClockEpochMs ?? null,
    shareBehavior: options.shareBehavior ?? 'abort',
    trackCspViolations: options.trackCspViolations ?? true,
  };

  await page.addInitScript({
    content: buildSyntheticDeviceInitScript(resolved),
  });
}

export async function setSyntheticFrame(page: Page, frameIndex: number): Promise<void> {
  const expectedRgb = getExpectedFrameColor(frameIndex);

  await page.evaluate((idx: number) => {
    const env = globalThis as unknown as BrowserGlobalEnv;
    env.__geoproofTest?.setFrameIndex(idx);
  }, frameIndex);

  // Дожидаемся, пока живой элемент <video> реально отобразит пиксели нового кадра.
  await page.waitForFunction(
    (target: readonly [number, number, number]) => {
      const env = globalThis as unknown as BrowserGlobalEnv;
      const video = env.document.querySelector('video') as BrowserVideoElement | null;
      if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
        return true;
      }
      const probe = env.document.createElement('canvas') as BrowserCanvasElement;
      probe.width = 64;
      probe.height = 36;
      const ctx = probe.getContext('2d');
      if (!ctx) {
        return true;
      }
      ctx.drawImage(video, 0, 0, 64, 36);
      // Левый верхний чистый цветовой патч (~20% ширины, ~20% высоты)
      const px = ctx.getImageData(13, 7, 1, 1).data;
      return (
        Math.abs(px[0] - target[0]) <= 45 &&
        Math.abs(px[1] - target[1]) <= 45 &&
        Math.abs(px[2] - target[2]) <= 45
      );
    },
    expectedRgb,
    { timeout: 10_000 },
  );
}

export async function setSyntheticPosition(
  page: Page,
  position: SyntheticPosition | null,
): Promise<void> {
  await page.evaluate((pos: SyntheticPosition | null) => {
    const env = globalThis as unknown as BrowserGlobalEnv;
    env.__geoproofTest?.setPosition(pos);
  }, position);
}

export async function triggerSyntheticGeoError(page: Page, code: number): Promise<void> {
  await page.evaluate((errCode: number) => {
    const env = globalThis as unknown as BrowserGlobalEnv;
    env.__geoproofTest?.triggerGeolocationError(errCode);
  }, code);
}

export async function setSyntheticShareBehavior(
  page: Page,
  mode: SyntheticShareBehavior,
): Promise<void> {
  await page.evaluate((m: SyntheticShareBehavior) => {
    const env = globalThis as unknown as BrowserGlobalEnv;
    env.__geoproofTest?.setShareBehavior(m);
  }, mode);
}

export async function getSyntheticShareCalls(page: Page): Promise<RecordedShareCall[]> {
  return page.evaluate(() => {
    const env = globalThis as unknown as BrowserGlobalEnv;
    return env.__geoproofTest?.getShareCalls() ?? [];
  });
}

export async function getCspViolations(page: Page): Promise<RecordedCspViolation[]> {
  return page.evaluate(() => {
    const env = globalThis as unknown as BrowserGlobalEnv;
    return env.__geoproofTest?.getCspViolations() ?? [];
  });
}

export async function getIdbSnapshot(page: Page): Promise<IdbSnapshot> {
  return page.evaluate(async () => {
    const env = globalThis as unknown as BrowserGlobalEnv;

    const db = await new Promise<BrowserIdbDatabase>((resolve, reject) => {
      const req = env.indexedDB.open('geoproof', 1);
      req.onupgradeneeded = () => {
        const database = req.result;
        if (!database.objectStoreNames.contains('drafts')) {
          database.createObjectStore('drafts', { keyPath: 'id' });
        }
        if (!database.objectStoreNames.contains('photos')) {
          const photosStore = database.createObjectStore('photos', { keyPath: 'id' });
          photosStore.createIndex?.('by_captured_at_id', ['capturedAtEpochMs', 'id'], {
            unique: true,
          });
          photosStore.createIndex?.('by_local_date', 'localDateKey', { unique: false });
        }
        if (!database.objectStoreNames.contains('images')) {
          database.createObjectStore('images', { keyPath: 'id' });
        }
        if (!database.objectStoreNames.contains('thumbnails')) {
          database.createObjectStore('thumbnails', { keyPath: 'id' });
        }
        if (!database.objectStoreNames.contains('settings')) {
          database.createObjectStore('settings', { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    try {
      const readAllKeys = (storeName: string): Promise<string[]> =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readonly');
          const req = tx.objectStore(storeName).getAllKeys();
          req.onsuccess = () => resolve(req.result.map((k) => String(k)));
          req.onerror = () => reject(req.error);
        });

      const readAllPhotos = (): Promise<IdbPhotoSummary[]> =>
        new Promise((resolve, reject) => {
          const tx = db.transaction('photos', 'readonly');
          const req = tx.objectStore('photos').getAll();
          req.onsuccess = () => {
            const raw = req.result as Array<Record<string, unknown>>;
            const mapped: IdbPhotoSummary[] = raw.map((item) => {
              const pos = item.position as Record<string, unknown> | null;
              const addr = item.address as Record<string, unknown> | null;
              return {
                id: String(item.id ?? ''),
                fileName: String(item.fileName ?? ''),
                width: Number(item.width ?? 0),
                height: Number(item.height ?? 0),
                sizeBytes: Number(item.sizeBytes ?? 0),
                capturedAtEpochMs: Number(item.capturedAtEpochMs ?? 0),
                position: pos
                  ? {
                      latitude: Number(pos.latitude),
                      longitude: Number(pos.longitude),
                      accuracy: Number(pos.accuracy),
                      timestamp: Number(pos.timestamp),
                    }
                  : null,
                addressStatus: String(item.addressStatus ?? ''),
                addressText: addr && typeof addr.displayText === 'string' ? addr.displayText : null,
                recovered: typeof item.recovered === 'boolean' ? item.recovered : undefined,
              };
            });
            mapped.sort((a, b) => a.capturedAtEpochMs - b.capturedAtEpochMs);
            resolve(mapped);
          };
          req.onerror = () => reject(req.error);
        });

      const [draftIds, photos, imageIds, thumbnailIds] = await Promise.all([
        readAllKeys('drafts'),
        readAllPhotos(),
        readAllKeys('images'),
        readAllKeys('thumbnails'),
      ]);

      return { draftIds, photos, imageIds, thumbnailIds };
    } finally {
      db.close();
    }
  });
}

export async function getPhotoSha256Map(
  page: Page,
): Promise<Record<string, PhotoBlobDigest>> {
  return page.evaluate(async () => {
    const env = globalThis as unknown as BrowserGlobalEnv;

    const db = await new Promise<BrowserIdbDatabase>((resolve, reject) => {
      const req = env.indexedDB.open('geoproof', 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    try {
      const records = await new Promise<Array<{ id: string; blob: Blob }>>(
        (resolve, reject) => {
          const tx = db.transaction('images', 'readonly');
          const req = tx.objectStore('images').getAll();
          req.onsuccess = () =>
            resolve(req.result as Array<{ id: string; blob: Blob }>);
          req.onerror = () => reject(req.error);
        },
      );

      const result: Record<string, PhotoBlobDigest> = {};
      for (const rec of records) {
        const buffer = await rec.blob.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        const hashBuffer = await env.crypto.subtle.digest('SHA-256', buffer);
        const hashBytes = new Uint8Array(hashBuffer);
        const sha256 = Array.from(hashBytes)
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
        const magicHex = Array.from(bytes.slice(0, 4))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');

        result[rec.id] = {
          sha256,
          size: rec.blob.size,
          type: rec.blob.type,
          magicHex,
        };
      }

      return result;
    } finally {
      db.close();
    }
  });
}

export async function analyzeJpegInBrowser(
  page: Page,
  source: { photoId: string } | { base64: string },
): Promise<DecodedJpegAnalysis> {
  return page.evaluate(
    async (arg: { photoId?: string; base64?: string }) => {
      const env = globalThis as unknown as BrowserGlobalEnv;

      let blob: Blob;
      if (arg.photoId) {
        const db = await new Promise<BrowserIdbDatabase>((resolve, reject) => {
          const req = env.indexedDB.open('geoproof', 1);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        try {
          const rec = await new Promise<{ id: string; blob: Blob } | undefined>(
            (resolve, reject) => {
              const tx = db.transaction('images', 'readonly');
              const req = tx.objectStore('images').get(arg.photoId as string);
              req.onsuccess = () =>
                resolve(req.result as { id: string; blob: Blob } | undefined);
              req.onerror = () => reject(req.error);
            },
          );
          if (!rec?.blob) {
            throw new Error(`Image blob not found for photoId=${arg.photoId}`);
          }
          blob = rec.blob;
        } finally {
          db.close();
        }
      } else if (arg.base64) {
        const binary = env.atob(arg.base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }
        blob = new Blob([bytes], { type: 'image/jpeg' });
      } else {
        throw new Error('Either photoId or base64 must be provided');
      }

      const rawBytes = new Uint8Array(await blob.arrayBuffer());
      const magicHex = Array.from(rawBytes.slice(0, 4))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');

      const objectUrl = env.URL.createObjectURL(blob);
      try {
        const img = await new Promise<BrowserImageElement>((resolve, reject) => {
          const el = new env.Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error('Failed to decode JPEG blob'));
          el.src = objectUrl;
        });

        const width = img.naturalWidth || img.width;
        const height = img.naturalHeight || img.height;

        const canvas = env.document.createElement('canvas') as BrowserCanvasElement;
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          throw new Error('Failed to acquire 2D context for JPEG analysis');
        }
        ctx.drawImage(img, 0, 0, width, height);

        const sampleAvgRgb = (cx: number, cy: number): [number, number, number] => {
          const sx = Math.max(0, Math.min(width - 5, cx - 2));
          const sy = Math.max(0, Math.min(height - 5, cy - 2));
          const data = ctx.getImageData(sx, sy, 5, 5).data;
          let r = 0;
          let g = 0;
          let b = 0;
          const count = data.length / 4;
          for (let i = 0; i < data.length; i += 4) {
            r += data[i];
            g += data[i + 1];
            b += data[i + 2];
          }
          return [Math.round(r / count), Math.round(g / count), Math.round(b / count)];
        };

        const probeRgb = sampleAvgRgb(Math.floor(width * 0.2), Math.floor(height * 0.2));
        const topLeftCornerRgb = sampleAvgRgb(16, 16);
        const topRightCornerRgb = sampleAvgRgb(width - 16, 16);

        // Проверяем нижнюю полосу штампа (подложка тёмная, текст светлый)
        const bandX = Math.floor(width * 0.02);
        const bandY = Math.floor(height * 0.88);
        const bandW = Math.max(10, Math.floor(width * 0.65));
        const bandH = Math.max(10, Math.floor(height * 0.1));
        const bandData = ctx.getImageData(bandX, bandY, bandW, bandH).data;
        const totalPixels = bandData.length / 4;
        let darkCount = 0;
        let brightCount = 0;

        for (let i = 0; i < bandData.length; i += 4) {
          const lum =
            0.299 * bandData[i] + 0.587 * bandData[i + 1] + 0.114 * bandData[i + 2];
          if (lum < 120) {
            darkCount += 1;
          }
          if (lum > 180) {
            brightCount += 1;
          }
        }

        return {
          width,
          height,
          sizeBytes: blob.size,
          mimeType: blob.type,
          magicHex,
          probeRgb,
          topLeftCornerRgb,
          topRightCornerRgb,
          stampBandDarkRatio: totalPixels > 0 ? darkCount / totalPixels : 0,
          stampBandBrightPixelCount: brightCount,
        };
      } finally {
        env.URL.revokeObjectURL(objectUrl);
      }
    },
    source,
  );
}

export async function seedInterruptedDraft(
  page: Page,
  options: SeedDraftOptions,
): Promise<void> {
  const frameIndex = options.frameIndex ?? 11;
  const rgb = getExpectedFrameColor(frameIndex);
  const width = options.width ?? 1280;
  const height = options.height ?? 720;
  const capturedAtEpochMs = options.capturedAtEpochMs ?? Date.now() - 5_000;
  const position =
    options.position === undefined
      ? { lat: 55.751244, lon: 37.618423, accuracy: 14, timestamp: capturedAtEpochMs - 500 }
      : options.position;
  const addressMode = options.addressMode ?? 'enabled';

  await page.evaluate(
    async (arg: {
      id: string;
      rgb: readonly [number, number, number];
      width: number;
      height: number;
      capturedAtEpochMs: number;
      position: SyntheticPosition | null;
      addressMode: 'enabled' | 'disabled' | 'no-coords';
    }) => {
      const env = globalThis as unknown as BrowserGlobalEnv;

      const canvas = env.document.createElement('canvas') as BrowserCanvasElement;
      canvas.width = arg.width;
      canvas.height = arg.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Cannot create 2D context for synthetic draft');
      }
      const upperHeight = Math.floor(arg.height * 0.72);
      ctx.fillStyle = `rgb(${arg.rgb[0]},${arg.rgb[1]},${arg.rgb[2]})`;
      ctx.fillRect(0, 0, arg.width, upperHeight);
      ctx.fillStyle = '#e8eef5';
      ctx.fillRect(0, upperHeight, arg.width, arg.height - upperHeight);
      ctx.fillStyle = '#ff0000';
      ctx.fillRect(0, 0, 48, 48);
      ctx.fillStyle = '#00ff00';
      ctx.fillRect(arg.width - 48, 0, 48, 48);

      const cleanBlob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((b) => {
          if (!b) {
            reject(new Error('Failed to encode clean PNG draft'));
            return;
          }
          resolve(b);
        }, 'image/png');
      });

      const d = new Date(arg.capturedAtEpochMs);
      const pad2 = (n: number) => String(n).padStart(2, '0');
      const pad3 = (n: number) => String(n).padStart(3, '0');
      const year = d.getFullYear();
      const month = d.getMonth() + 1;
      const day = d.getDate();
      const hours = d.getHours();
      const minutes = d.getMinutes();
      const seconds = d.getSeconds();
      const milliseconds = d.getMilliseconds();
      const utcOffsetMinutes = -d.getTimezoneOffset();
      const sign = utcOffsetMinutes >= 0 ? '+' : '-';
      const absOff = Math.abs(utcOffsetMinutes);
      const offH = pad2(Math.floor(absOff / 60));
      const offM = pad2(absOff % 60);

      const draftRecord = {
        id: arg.id,
        cleanBlob,
        width: arg.width,
        height: arg.height,
        timestamp: {
          capturedAtEpochMs: arg.capturedAtEpochMs,
          utcOffsetMinutes,
          year,
          month,
          day,
          hours,
          minutes,
          seconds,
          milliseconds,
          localDateKey: `${year}-${pad2(month)}-${pad2(day)}`,
          formattedStampTime: `${pad2(day)}.${pad2(month)}.${year}  ${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}  UTC${sign}${offH}:${offM}`,
          fileName: `GeoProof_${year}${pad2(month)}${pad2(day)}_${pad2(hours)}${pad2(minutes)}${pad2(seconds)}_${pad3(milliseconds)}.jpg`,
        },
        position: arg.position
          ? {
              latitude: arg.position.lat,
              longitude: arg.position.lon,
              accuracy: arg.position.accuracy,
              timestamp: arg.position.timestamp ?? arg.capturedAtEpochMs - 500,
              receivedAtEpochMs: arg.capturedAtEpochMs - 200,
            }
          : null,
        positionAgeMs: arg.position ? 500 : null,
        addressMode: arg.addressMode,
        draftFormatVersion: 1,
        createdAtEpochMs: arg.capturedAtEpochMs,
      };

      const db = await new Promise<BrowserIdbDatabase>((resolve, reject) => {
        const req = env.indexedDB.open('geoproof', 1);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });

      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('drafts', 'readwrite');
          tx.objectStore('drafts').put(draftRecord);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(new Error('Failed to write draft record'));
          tx.onabort = () => reject(new Error('Aborted writing draft record'));
        });
      } finally {
        db.close();
      }
    },
    {
      id: options.id,
      rgb,
      width,
      height,
      capturedAtEpochMs,
      position,
      addressMode,
    },
  );
}

export async function holdDraftWebLock(page: Page, draftId: string): Promise<boolean> {
  return page.evaluate(async (id: string) => {
    const env = globalThis as unknown as BrowserGlobalEnv;
    const locks = env.navigator.locks;
    if (!locks) {
      return false;
    }

    const lockName = `geoproof:draft:${id}`;
    env.__geoproofHeldLocks = env.__geoproofHeldLocks ?? {};

    return new Promise<boolean>((resolve) => {
      void locks.request(lockName, { mode: 'exclusive' }, () => {
        resolve(true);
        return new Promise<void>((release) => {
          if (env.__geoproofHeldLocks) {
            env.__geoproofHeldLocks[id] = release;
          }
        });
      });
    });
  }, draftId);
}

export async function releaseDraftWebLock(page: Page, draftId: string): Promise<void> {
  await page.evaluate((id: string) => {
    const env = globalThis as unknown as BrowserGlobalEnv;
    const release = env.__geoproofHeldLocks?.[id];
    if (release) {
      delete env.__geoproofHeldLocks?.[id];
      release();
    }
  }, draftId);
}

export async function waitForServiceWorkerActivated(page: Page): Promise<boolean> {
  const swSupported = await page.evaluate(() => {
    const env = globalThis as unknown as BrowserGlobalEnv;
    return Boolean(env.navigator.serviceWorker);
  });
  if (!swSupported) {
    return false;
  }

  await page.evaluate(async () => {
    const env = globalThis as unknown as BrowserGlobalEnv;
    const sw = env.navigator.serviceWorker;
    if (!sw) {
      return;
    }
    await sw.ready;
  });

  const alreadyControlled = await page.evaluate(() => {
    const env = globalThis as unknown as BrowserGlobalEnv;
    return Boolean(env.navigator.serviceWorker?.controller);
  });

  // Поскольку в vite.config.ts задано clientsClaim: false, после первой установки SW
  // требуется одна перезагрузка онлайн, чтобы активный сервис-воркер взял страницу под контроль.
  if (!alreadyControlled) {
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => {
      const env = globalThis as unknown as BrowserGlobalEnv;
      return Boolean(env.navigator.serviceWorker?.controller);
    });
  }

  return true;
}

export async function getCacheStorageEntries(page: Page): Promise<CacheStorageEntry[]> {
  return page.evaluate(async () => {
    const env = globalThis as unknown as BrowserGlobalEnv;
    if (!env.caches) {
      return [];
    }
    const cacheNames = await env.caches.keys();
    const entries: CacheStorageEntry[] = [];
    for (const cacheName of cacheNames) {
      const cache = await env.caches.open(cacheName);
      const requests = await cache.keys();
      for (const req of requests) {
        const res = await cache.match(req);
        entries.push({
          cacheName,
          url: req.url,
          contentType: res?.headers.get('content-type') ?? '',
        });
      }
    }
    return entries;
  });
}

export async function triggerSwUpdateCheck(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const env = globalThis as unknown as BrowserGlobalEnv;
    const reg = await env.navigator.serviceWorker?.getRegistration();
    if (reg) {
      await reg.update();
    }
  });
}
