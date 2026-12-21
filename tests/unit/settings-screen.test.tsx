import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureTimestamp } from '../../src/capture/time';
import { SettingsScreen } from '../../src/features/settings/SettingsScreen';
import type { GeoProofDB } from '../../src/storage/db';
import type {
  EnvironmentInfo,
  HistoryStats,
  PhotoMetadata,
  SwUpdateState,
} from '../../src/types/geoproof';

function createEnv(overrides?: Partial<EnvironmentInfo>): EnvironmentInfo {
  return {
    platform: 'android',
    isStandalone: false,
    isInAppBrowser: false,
    inAppBrowserName: null,
    isSecureContext: true,
    isOnline: true,
    isSafari: false,
    isChrome: true,
    ...overrides,
  };
}

function createSwState(overrides?: Partial<SwUpdateState>): SwUpdateState {
  return {
    offlineReady: true,
    needRefresh: false,
    isUpdating: false,
    updateBlockedReason: null,
    canPromptInstall: false,
    ...overrides,
  };
}

function createMockDb(stats?: HistoryStats, photos: PhotoMetadata[] = []) {
  const getHistoryStats = vi.fn(
    async (): Promise<HistoryStats> =>
      stats ?? {
        count: photos.length,
        imagesBytes: 2_000_000,
        thumbnailsBytes: 97_152,
        totalBytes: 2_097_152,
      },
  );
  const getAllPhotoMetadata = vi.fn(async () => photos);
  const getImageBlob = vi.fn(
    async () => new Blob(['jpeg-data'], { type: 'image/jpeg' }),
  );

  const db = {
    getHistoryStats,
    getAllPhotoMetadata,
    getImageBlob,
  } as unknown as GeoProofDB;

  return { db, spies: { getHistoryStats, getAllPhotoMetadata, getImageBlob } };
}

describe('SettingsScreen', () => {
  let originalStorage: StorageManager | undefined;

  beforeEach(() => {
    originalStorage = navigator.storage;
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      writable: true,
      value: originalStorage,
    });
    vi.restoreAllMocks();
  });

  it('держит переключатель адреса выключенным по умолчанию и передаёт переключение', async () => {
    const user = userEvent.setup();
    const { db } = createMockDb();
    const onToggleAddress = vi.fn();

    render(
      <SettingsScreen
        db={db}
        env={createEnv()}
        dbUnavailable={false}
        addressEnabled={false}
        isGeoapifyReady={true}
        swState={createSwState()}
        galleryRevision={0}
        onToggleAddress={onToggleAddress}
        onPromptInstall={vi.fn()}
        onRequestUpdate={vi.fn()}
        onOpenManualIosSave={vi.fn()}
      />,
    );

    const toggle = screen.getByRole('checkbox', { name: /Определять адрес/i });
    expect(toggle).not.toBeChecked();
    expect(toggle).toBeEnabled();

    await user.click(toggle);
    expect(onToggleAddress).toHaveBeenCalledWith(true);
  });

  it('отключает переключатель адреса и показывает причину, если ключ Geoapify не задан', () => {
    const { db } = createMockDb();

    render(
      <SettingsScreen
        db={db}
        env={createEnv()}
        dbUnavailable={false}
        addressEnabled={false}
        isGeoapifyReady={false}
        swState={createSwState()}
        galleryRevision={0}
        onToggleAddress={vi.fn()}
        onPromptInstall={vi.fn()}
        onRequestUpdate={vi.fn()}
        onOpenManualIosSave={vi.fn()}
      />,
    );

    const toggle = screen.getByRole('checkbox', { name: /Определять адрес/i });
    expect(toggle).toBeDisabled();
    expect(toggle).not.toBeChecked();
    expect(
      screen.getByText(/Ключ Geoapify не задан в сборке/i),
    ).toBeInTheDocument();
  });

  it('отображает размер истории, оценку estimate() и позволяет запросить persist()', async () => {
    const user = userEvent.setup();
    let persistedValue = false;
    const estimateMock = vi.fn(async () => ({
      usage: 5 * 1024 * 1024,
      quota: 105 * 1024 * 1024,
    }));
    const persistedMock = vi.fn(async () => persistedValue);
    const persistMock = vi.fn(async () => {
      persistedValue = true;
      return true;
    });

    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      writable: true,
      value: {
        estimate: estimateMock,
        persisted: persistedMock,
        persist: persistMock,
      },
    });

    const ts = captureTimestamp(new Date(2026, 11, 21, 10, 0, 0));
    const samplePhoto: PhotoMetadata = {
      id: 'p-1',
      capturedAtEpochMs: ts.capturedAtEpochMs,
      localDateKey: ts.localDateKey,
      utcOffsetMinutes: ts.utcOffsetMinutes,
      timestamp: ts,
      fileName: ts.fileName,
      width: 1920,
      height: 1080,
      sizeBytes: 2_000_000,
      thumbnailSizeBytes: 97_152,
      position: null,
      positionAgeMs: null,
      addressStatus: 'no-coords',
      address: null,
      stampVersion: 1,
    };

    const { db } = createMockDb(
      {
        count: 1,
        imagesBytes: 2_000_000,
        thumbnailsBytes: 97_152,
        totalBytes: 2 * 1024 * 1024,
      },
      [samplePhoto],
    );

    render(
      <SettingsScreen
        db={db}
        env={createEnv()}
        dbUnavailable={false}
        addressEnabled={false}
        isGeoapifyReady={true}
        swState={createSwState()}
        galleryRevision={0}
        onToggleAddress={vi.fn()}
        onPromptInstall={vi.fn()}
        onRequestUpdate={vi.fn()}
        onOpenManualIosSave={vi.fn()}
      />,
    );

    expect(await screen.findByText('2.0 МБ')).toBeInTheDocument();
    expect(await screen.findByText('5.0 МБ')).toBeInTheDocument();
    expect(await screen.findByText('100 МБ')).toBeInTheDocument();
    expect(await screen.findByText('Не включена')).toBeInTheDocument();

    const persistBtn = screen.getByRole('button', {
      name: 'Запросить защиту хранилища',
    });
    await user.click(persistBtn);

    await waitFor(() => {
      expect(persistMock).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText('Включена')).toBeInTheDocument();
  });

  it('скрывает раздел инструкций установки в standalone-режиме', () => {
    const { db } = createMockDb();

    render(
      <SettingsScreen
        db={db}
        env={createEnv({ isStandalone: true })}
        dbUnavailable={false}
        addressEnabled={false}
        isGeoapifyReady={true}
        swState={createSwState({ canPromptInstall: true })}
        galleryRevision={0}
        onToggleAddress={vi.fn()}
        onPromptInstall={vi.fn()}
        onRequestUpdate={vi.fn()}
        onOpenManualIosSave={vi.fn()}
      />,
    );

    expect(
      screen.queryByRole('heading', { name: 'Установка приложения' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/Chrome на Android/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Safari на iPhone/i)).not.toBeInTheDocument();
  });

  it('показывает предупреждение при открытии во встроенном браузере (In-App Browser)', () => {
    const { db } = createMockDb();

    render(
      <SettingsScreen
        db={db}
        env={createEnv({
          isStandalone: false,
          isInAppBrowser: true,
          inAppBrowserName: 'Telegram',
        })}
        dbUnavailable={false}
        addressEnabled={false}
        isGeoapifyReady={true}
        swState={createSwState()}
        galleryRevision={0}
        onToggleAddress={vi.fn()}
        onPromptInstall={vi.fn()}
        onRequestUpdate={vi.fn()}
        onOpenManualIosSave={vi.fn()}
      />,
    );

    expect(
      screen.getByText(/во встроенном браузере \(Telegram\)/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/в обычном Chrome \(Android\) или Safari \(iPhone\)/i),
    ).toBeInTheDocument();
  });
});
