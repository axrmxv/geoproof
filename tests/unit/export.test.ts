import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CAPTURE_CONFIG } from '../../src/config/constants';
import {
  exportSingleFallback,
  prepareExport,
  revokePendingDownloadUrls,
  sharePreparedFiles,
  validateExportBatch,
} from '../../src/platform/export';
import type { EnvironmentInfo } from '../../src/types/geoproof';

const ANDROID_ENV: EnvironmentInfo = {
  platform: 'android',
  isStandalone: false,
  isInAppBrowser: false,
  inAppBrowserName: null,
  isSecureContext: true,
  isOnline: true,
  isSafari: false,
  isChrome: true,
};

const IOS_STANDALONE_ENV: EnvironmentInfo = {
  platform: 'ios',
  isStandalone: true,
  isInAppBrowser: false,
  inAppBrowserName: null,
  isSecureContext: true,
  isOnline: true,
  isSafari: true,
  isChrome: false,
};

describe('Модуль экспорта (export.ts)', () => {
  const originalShare = navigator.share;
  const originalCanShare = navigator.canShare;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    revokePendingDownloadUrls();
  });

  afterEach(() => {
    revokePendingDownloadUrls();
    Object.defineProperty(navigator, 'share', {
      value: originalShare,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(navigator, 'canShare', {
      value: originalCanShare,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, 'createObjectURL', {
      value: originalCreateObjectURL,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      value: originalRevokeObjectURL,
      configurable: true,
      writable: true,
    });
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('проверяет границы пакета: 0, 10/11 файлов и 40 МБ / 40 МБ + 1 байт', () => {
    expect(validateExportBatch([])).toEqual({
      ok: false,
      count: 0,
      totalBytes: 0,
      reason: 'empty',
    });

    const tenFiles = Array.from({ length: 10 }, () => ({ sizeBytes: 1_000_000 }));
    expect(validateExportBatch(tenFiles)).toEqual({
      ok: true,
      count: 10,
      totalBytes: 10_000_000,
    });

    const elevenFiles = Array.from({ length: 11 }, () => ({ sizeBytes: 1_000_000 }));
    expect(validateExportBatch(elevenFiles)).toEqual({
      ok: false,
      count: 11,
      totalBytes: 11_000_000,
      reason: 'too-many-files',
    });

    const exact40Mb = [{ sizeBytes: 40 * 1024 * 1024 }];
    expect(validateExportBatch(exact40Mb)).toEqual({
      ok: true,
      count: 1,
      totalBytes: 40 * 1024 * 1024,
    });

    const over40MbByOneByte = [{ sizeBytes: 40 * 1024 * 1024 + 1 }];
    expect(validateExportBatch(over40MbByOneByte)).toEqual({
      ok: false,
      count: 1,
      totalBytes: 40 * 1024 * 1024 + 1,
      reason: 'too-large',
    });
  });

  it('вызывает navigator.share({ files }) строго без title, text и url', async () => {
    const shareMock = vi.fn().mockResolvedValue(undefined);
    const canShareMock = vi.fn().mockReturnValue(true);

    Object.defineProperty(navigator, 'share', {
      value: shareMock,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(navigator, 'canShare', {
      value: canShareMock,
      configurable: true,
      writable: true,
    });

    const prepared = prepareExport([
      {
        blob: new Blob(['jpeg-1'], { type: 'image/jpeg' }),
        fileName: 'GeoProof_20261221_094108_001.jpg',
      },
    ]);

    expect(prepared.canShareFiles).toBe(true);
    expect(prepared.files[0].type).toBe('image/jpeg');

    const outcome = await sharePreparedFiles(prepared, ANDROID_ENV);
    expect(outcome).toEqual({ status: 'shared' });
    expect(shareMock).toHaveBeenCalledTimes(1);

    const shareArg = shareMock.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(shareArg)).toEqual(['files']);
    expect(shareArg.title).toBeUndefined();
    expect(shareArg.text).toBeUndefined();
    expect(shareArg.url).toBeUndefined();
  });

  it('возвращает cancelled при AbortError и не считает отмену ошибкой', async () => {
    const shareMock = vi.fn().mockRejectedValue(new DOMException('Cancelled', 'AbortError'));
    const canShareMock = vi.fn().mockReturnValue(true);

    Object.defineProperty(navigator, 'share', {
      value: shareMock,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(navigator, 'canShare', {
      value: canShareMock,
      configurable: true,
      writable: true,
    });

    const prepared = prepareExport([
      { blob: new Blob(['jpeg'], { type: 'image/jpeg' }), fileName: 'photo.jpg' },
    ]);

    const outcome = await sharePreparedFiles(prepared, ANDROID_ENV);
    expect(outcome).toEqual({ status: 'cancelled' });
  });

  it('возвращает fallback-per-file при NotAllowedError и TypeError для нескольких файлов', async () => {
    const canShareMock = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'canShare', {
      value: canShareMock,
      configurable: true,
      writable: true,
    });

    const twoItems = [
      { blob: new Blob(['1'], { type: 'image/jpeg' }), fileName: '1.jpg' },
      { blob: new Blob(['2'], { type: 'image/jpeg' }), fileName: '2.jpg' },
    ];

    Object.defineProperty(navigator, 'share', {
      value: vi.fn().mockRejectedValue(new DOMException('Blocked', 'NotAllowedError')),
      configurable: true,
      writable: true,
    });
    const resNotAllowed = await sharePreparedFiles(prepareExport(twoItems), ANDROID_ENV);
    expect(resNotAllowed.status).toBe('fallback-per-file');

    Object.defineProperty(navigator, 'share', {
      value: vi.fn().mockRejectedValue(new TypeError('Unsupported files')),
      configurable: true,
      writable: true,
    });
    const resTypeError = await sharePreparedFiles(prepareExport(twoItems), ANDROID_ENV);
    expect(resTypeError.status).toBe('fallback-per-file');
  });

  it('для iOS standalone возвращает manual-ios без <a download> и без навигации на blob:', () => {
    const createUrlMock = vi.fn().mockReturnValue('blob:unused');
    Object.defineProperty(URL, 'createObjectURL', {
      value: createUrlMock,
      configurable: true,
      writable: true,
    });
    const blob = new Blob(['ios-jpeg'], { type: 'image/jpeg' });

    const outcome = exportSingleFallback(
      blob,
      'GeoProof_20261221_094108_001.jpg',
      IOS_STANDALONE_ENV,
    );

    expect(outcome).toEqual({
      status: 'manual-ios',
      fileName: 'GeoProof_20261221_094108_001.jpg',
      blob,
    });
    expect(createUrlMock).not.toHaveBeenCalled();
  });

  it('при <a download> не вызывает revokeObjectURL мгновенно, а освобождает его с задержкой', () => {
    vi.useFakeTimers();

    const createUrlMock = vi.fn().mockReturnValue('blob:mock-download-url');
    const revokeUrlMock = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      value: createUrlMock,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      value: revokeUrlMock,
      configurable: true,
      writable: true,
    });

    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);

    const blob = new Blob(['android-jpeg'], { type: 'image/jpeg' });
    const outcome = exportSingleFallback(
      blob,
      'GeoProof_20261221_094108_001.jpg',
      ANDROID_ENV,
    );

    expect(outcome).toEqual({ status: 'downloaded' });
    expect(createUrlMock).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    // Сразу после клика URL НЕ должен быть отозван!
    expect(revokeUrlMock).not.toHaveBeenCalled();

    // Через DOWNLOAD_REVOKE_DELAY_MS URL освобождается
    vi.advanceTimersByTime(CAPTURE_CONFIG.DOWNLOAD_REVOKE_DELAY_MS);
    expect(revokeUrlMock).toHaveBeenCalledTimes(1);
    expect(revokeUrlMock).toHaveBeenCalledWith('blob:mock-download-url');
  });
});
