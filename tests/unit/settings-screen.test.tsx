import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
    offlineStatus: 'ready',
    registerError: null,
    needRefresh: false,
    isUpdating: false,
    updateBlockedReason: null,
    canPromptInstall: false,
    ...overrides,
  };
}

function createPhoto(id: string, date: Date, sizeBytes = 500_000): PhotoMetadata {
  const ts = captureTimestamp(date);
  return {
    id,
    capturedAtEpochMs: ts.capturedAtEpochMs,
    localDateKey: ts.localDateKey,
    utcOffsetMinutes: ts.utcOffsetMinutes,
    timestamp: ts,
    fileName: ts.fileName,
    width: 1920,
    height: 1080,
    sizeBytes,
    thumbnailSizeBytes: 32_000,
    position: null,
    positionAgeMs: null,
    addressStatus: 'no-coords',
    address: null,
    stampVersion: 1,
  };
}

async function waitForSettingsSettled(): Promise<void> {
  await waitFor(() => {
    expect(screen.queryByText('Проверяется…')).not.toBeInTheDocument();
    expect(screen.queryByText('Загрузка…')).not.toBeInTheDocument();
  });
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
    async (_id: string): Promise<Blob | undefined> =>
      new Blob(['jpeg-data'], { type: 'image/jpeg' }),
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
  let originalShare: Navigator['share'] | undefined;
  let originalCanShare: Navigator['canShare'] | undefined;

  beforeEach(() => {
    originalStorage = navigator.storage;
    originalShare = navigator.share;
    originalCanShare = navigator.canShare;
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      writable: true,
      value: originalStorage,
    });
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      writable: true,
      value: originalShare,
    });
    Object.defineProperty(navigator, 'canShare', {
      configurable: true,
      writable: true,
      value: originalCanShare,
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

    await waitForSettingsSettled();

    const toggle = screen.getByRole('checkbox', { name: /Определять адрес/i });
    expect(toggle).not.toBeChecked();
    expect(toggle).toBeEnabled();

    await user.click(toggle);
    expect(onToggleAddress).toHaveBeenCalledWith(true);
  });

  it('отключает переключатель адреса и показывает причину, если ключ Geoapify не задан', async () => {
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

    await waitForSettingsSettled();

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

  it('скрывает раздел инструкций установки в standalone-режиме', async () => {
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

    await waitForSettingsSettled();

    expect(
      screen.queryByRole('heading', { name: 'Установка приложения' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/Chrome на Android/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Safari на iPhone/i)).not.toBeInTheDocument();
  });

  it('показывает предупреждение при открытии во встроенном браузере (In-App Browser)', async () => {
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

    await waitForSettingsSettled();

    expect(
      screen.getByText(/во встроенном браузере \(Telegram\)/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/в обычном Chrome \(Android\) или Safari \(iPhone\)/i),
    ).toBeInTheDocument();
  });

  describe('Регрессия дефекта 2: гонки подготовки пакета экспорта', () => {
    it('отбрасывает устаревший пакет при снятии одного снимка до завершения чтения и отправляет только актуальный состав', async () => {
      const user = userEvent.setup();
      const p1 = createPhoto('p-1', new Date(2026, 11, 21, 10, 0, 1));
      const p2 = createPhoto('p-2', new Date(2026, 11, 21, 10, 0, 2));
      const { db, spies } = createMockDb(undefined, [p1, p2]);

      const deferred1 = createDeferred<Blob | undefined>();
      const deferred2 = createDeferred<Blob | undefined>();
      let readCount = 0;
      spies.getImageBlob.mockImplementation((id: string) => {
        readCount += 1;
        if (id === 'p-1') {
          return deferred1.promise;
        }
        if (id === 'p-2' && readCount <= 2) {
          return deferred2.promise;
        }
        return Promise.resolve(new Blob(['p2-fresh'], { type: 'image/jpeg' }));
      });

      const shareMock = vi.fn(async (_data?: ShareData) => undefined);
      const canShareMock = vi.fn(() => true);
      Object.defineProperty(navigator, 'share', {
        configurable: true,
        writable: true,
        value: shareMock,
      });
      Object.defineProperty(navigator, 'canShare', {
        configurable: true,
        writable: true,
        value: canShareMock,
      });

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

      await waitForSettingsSettled();

      const cb1 = screen.getByRole('checkbox', { name: new RegExp(p1.fileName) });
      const cb2 = screen.getByRole('checkbox', { name: new RegExp(p2.fileName) });
      await user.click(cb1);
      await user.click(cb2);

      await user.click(
        screen.getByRole('button', { name: 'Подготовить пакет (2)' }),
      );
      await waitFor(() => {
        expect(spies.getImageBlob).toHaveBeenCalledWith('p-1');
      });

      // Снимаем p1 ДО завершения чтения.
      await user.click(cb1);

      await act(async () => {
        deferred1.resolve(new Blob(['p1-stale'], { type: 'image/jpeg' }));
        deferred2.resolve(new Blob(['p2-stale'], { type: 'image/jpeg' }));
        await Promise.resolve();
      });

      expect(
        screen.queryByRole('button', { name: 'Поделиться / Сохранить' }),
      ).not.toBeInTheDocument();
      expect(shareMock).not.toHaveBeenCalled();

      // Теперь готовим пакет для оставшегося p2.
      await user.click(
        screen.getByRole('button', { name: 'Подготовить пакет (1)' }),
      );

      const shareBtn = await screen.findByRole('button', {
        name: 'Поделиться / Сохранить',
      });
      fireEvent.click(shareBtn);

      expect(shareMock).toHaveBeenCalledTimes(1);
      const files = (shareMock.mock.calls[0]?.[0]?.files ?? []) as File[];
      expect(files.map((f) => f.name)).toEqual([p2.fileName]);
      expect(
        await screen.findByText(/Системное меню закрыто/i),
      ).toBeInTheDocument();
    });

    it('отбрасывает устаревший пакет при замене одного файла другим с тем же количеством ([p1, p2] -> [p1, p3])', async () => {
      const user = userEvent.setup();
      const p1 = createPhoto('p-1', new Date(2026, 11, 21, 10, 0, 1));
      const p2 = createPhoto('p-2', new Date(2026, 11, 21, 10, 0, 2));
      const p3 = createPhoto('p-3', new Date(2026, 11, 21, 10, 0, 3));
      const { db, spies } = createMockDb(undefined, [p1, p2, p3]);

      const deferred1 = createDeferred<Blob | undefined>();
      const deferred2 = createDeferred<Blob | undefined>();
      spies.getImageBlob.mockImplementation((id: string) => {
        if (id === 'p-1') {
          return deferred1.promise;
        }
        return deferred2.promise;
      });

      Object.defineProperty(navigator, 'share', {
        configurable: true,
        writable: true,
        value: vi.fn(async () => undefined),
      });
      Object.defineProperty(navigator, 'canShare', {
        configurable: true,
        writable: true,
        value: vi.fn(() => true),
      });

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

      await waitForSettingsSettled();

      const cb1 = screen.getByRole('checkbox', { name: new RegExp(p1.fileName) });
      const cb2 = screen.getByRole('checkbox', { name: new RegExp(p2.fileName) });
      const cb3 = screen.getByRole('checkbox', { name: new RegExp(p3.fileName) });
      await user.click(cb1);
      await user.click(cb2);

      await user.click(
        screen.getByRole('button', { name: 'Подготовить пакет (2)' }),
      );
      await waitFor(() => {
        expect(spies.getImageBlob).toHaveBeenCalledWith('p-1');
      });

      // Меняем выбор на [p1, p3] — количество остаётся 2.
      await user.click(cb2);
      await user.click(cb3);

      await act(async () => {
        deferred1.resolve(new Blob(['p1'], { type: 'image/jpeg' }));
        deferred2.resolve(new Blob(['p2'], { type: 'image/jpeg' }));
        await Promise.resolve();
      });

      expect(
        screen.queryByRole('button', { name: 'Поделиться / Сохранить' }),
      ).not.toBeInTheDocument();
    });

    it('не показывает кнопку отправки после снятия всего выбора во время подготовки', async () => {
      const user = userEvent.setup();
      const p1 = createPhoto('p-1', new Date(2026, 11, 21, 10, 0, 1));
      const { db, spies } = createMockDb(undefined, [p1]);

      const deferred1 = createDeferred<Blob | undefined>();
      spies.getImageBlob.mockReturnValueOnce(deferred1.promise);

      Object.defineProperty(navigator, 'share', {
        configurable: true,
        writable: true,
        value: vi.fn(async () => undefined),
      });
      Object.defineProperty(navigator, 'canShare', {
        configurable: true,
        writable: true,
        value: vi.fn(() => true),
      });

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

      await waitForSettingsSettled();

      await user.click(
        screen.getByRole('checkbox', { name: new RegExp(p1.fileName) }),
      );
      await user.click(
        screen.getByRole('button', { name: 'Подготовить пакет (1)' }),
      );
      await waitFor(() => {
        expect(spies.getImageBlob).toHaveBeenCalledWith('p-1');
      });

      await user.click(screen.getByRole('button', { name: 'Снять выбор' }));

      await act(async () => {
        deferred1.resolve(new Blob(['p1'], { type: 'image/jpeg' }));
        await Promise.resolve();
      });

      expect(
        screen.queryByRole('button', { name: 'Поделиться / Сохранить' }),
      ).not.toBeInTheDocument();
    });

    it('сохраняет актуальный пакет при завершении двух подготовок в обратном порядке и вызывает navigator.share синхронно', async () => {
      const user = userEvent.setup();
      const p1 = createPhoto('p-1', new Date(2026, 11, 21, 10, 0, 1));
      const p2 = createPhoto('p-2', new Date(2026, 11, 21, 10, 0, 2));
      const { db, spies } = createMockDb(undefined, [p1, p2]);

      const prep1P1 = createDeferred<Blob | undefined>();
      const prep2P2 = createDeferred<Blob | undefined>();
      spies.getImageBlob.mockImplementation((id: string) => {
        if (id === 'p-1') {
          return prep1P1.promise;
        }
        return prep2P2.promise;
      });

      const shareMock = vi.fn(async (_data?: ShareData) => undefined);
      Object.defineProperty(navigator, 'share', {
        configurable: true,
        writable: true,
        value: shareMock,
      });
      Object.defineProperty(navigator, 'canShare', {
        configurable: true,
        writable: true,
        value: vi.fn(() => true),
      });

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

      await waitForSettingsSettled();

      const cb1 = screen.getByRole('checkbox', { name: new RegExp(p1.fileName) });
      const cb2 = screen.getByRole('checkbox', { name: new RegExp(p2.fileName) });
      await user.click(cb1);
      await user.click(cb2);

      // Подготовка 1: [p1, p2]
      await user.click(
        screen.getByRole('button', { name: 'Подготовить пакет (2)' }),
      );
      await waitFor(() => {
        expect(spies.getImageBlob).toHaveBeenCalledWith('p-1');
      });

      // Снимаем p1 и запускаем подготовку 2: [p2]
      await user.click(cb1);
      await user.click(
        screen.getByRole('button', { name: 'Подготовить пакет (1)' }),
      );
      await waitFor(() => {
        expect(spies.getImageBlob).toHaveBeenCalledWith('p-2');
      });

      // Подготовка 2 завершается РАНЬШЕ подготовки 1.
      await act(async () => {
        prep2P2.resolve(new Blob(['p2-fresh'], { type: 'image/jpeg' }));
        await Promise.resolve();
      });

      const shareBtn = await screen.findByRole('button', {
        name: 'Поделиться / Сохранить',
      });

      // Теперь завершается старая подготовка 1 — она не должна перезаписать пакет!
      await act(async () => {
        prep1P1.resolve(new Blob(['p1-late'], { type: 'image/jpeg' }));
        await Promise.resolve();
      });

      // Синхронный клик без предшествующего await: navigator.share должен вызваться немедленно!
      fireEvent.click(shareBtn);
      expect(shareMock).toHaveBeenCalledTimes(1);
      const files = (shareMock.mock.calls[0]?.[0]?.files ?? []) as File[];
      expect(files.map((f) => f.name)).toEqual([p2.fileName]);
      expect(
        await screen.findByText(/Системное меню закрыто/i),
      ).toBeInTheDocument();
    });

    it('аннулирует поштучный fallback-список при изменении выбора (canShare === false)', async () => {
      const user = userEvent.setup();
      const p1 = createPhoto('p-1', new Date(2026, 11, 21, 10, 0, 1));
      const p2 = createPhoto('p-2', new Date(2026, 11, 21, 10, 0, 2));
      const { db } = createMockDb(undefined, [p1, p2]);

      Object.defineProperty(navigator, 'share', {
        configurable: true,
        writable: true,
        value: vi.fn(async () => undefined),
      });
      Object.defineProperty(navigator, 'canShare', {
        configurable: true,
        writable: true,
        value: vi.fn(() => false),
      });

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

      await waitForSettingsSettled();

      const cb1 = screen.getByRole('checkbox', { name: new RegExp(p1.fileName) });
      const cb2 = screen.getByRole('checkbox', { name: new RegExp(p2.fileName) });
      await user.click(cb1);
      await user.click(cb2);

      await user.click(
        screen.getByRole('button', { name: 'Подготовить пакет (2)' }),
      );

      expect(
        await screen.findByText('Поштучное сохранение:'),
      ).toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: 'Сохранить' })).toHaveLength(2);

      // Изменение выбора немедленно очищает устаревший поштучный список.
      await user.click(cb1);
      expect(
        screen.queryByText('Поштучное сохранение:'),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'Сохранить' }),
      ).not.toBeInTheDocument();
    });
  });

  describe('Регрессия дефекта 3 (UI ошибки сохранения адреса) и дефекта 7 (статус офлайн)', () => {
    it('показывает alert при addressSaveError и вызывает onRetrySaveAddress по кнопке повтора', async () => {
      const user = userEvent.setup();
      const { db } = createMockDb();
      const onRetrySaveAddress = vi.fn();

      render(
        <SettingsScreen
          db={db}
          env={createEnv()}
          dbUnavailable={false}
          addressEnabled={false}
          isGeoapifyReady={true}
          swState={createSwState()}
          galleryRevision={0}
          addressSaveError="Не удалось сохранить отключение адреса в базе данных."
          onRetrySaveAddress={onRetrySaveAddress}
          onToggleAddress={vi.fn()}
          onPromptInstall={vi.fn()}
          onRequestUpdate={vi.fn()}
          onOpenManualIosSave={vi.fn()}
        />,
      );

      await waitForSettingsSettled();

      expect(screen.getByRole('alert')).toHaveTextContent(
        'Не удалось сохранить отключение адреса в базе данных.',
      );

      await user.click(
        screen.getByRole('button', { name: 'Повторить сохранение настройки' }),
      );
      expect(onRetrySaveAddress).toHaveBeenCalledTimes(1);
    });

    it('корректно отображает все статусы офлайн-оболочки: ready, pending, error, unsupported и ready + needRefresh', async () => {
      const { db } = createMockDb();

      const { rerender } = render(
        <SettingsScreen
          db={db}
          env={createEnv()}
          dbUnavailable={false}
          addressEnabled={false}
          isGeoapifyReady={true}
          swState={createSwState({
            offlineReady: true,
            offlineStatus: 'ready',
            registerError: null,
            needRefresh: false,
          })}
          galleryRevision={0}
          onToggleAddress={vi.fn()}
          onPromptInstall={vi.fn()}
          onRequestUpdate={vi.fn()}
          onOpenManualIosSave={vi.fn()}
        />,
      );

      await waitForSettingsSettled();
      expect(
        screen.getByText('Готово к автономному запуску'),
      ).toBeInTheDocument();

      rerender(
        <SettingsScreen
          db={db}
          env={createEnv()}
          dbUnavailable={false}
          addressEnabled={false}
          isGeoapifyReady={true}
          swState={createSwState({
            offlineReady: false,
            offlineStatus: 'pending',
            registerError: null,
          })}
          galleryRevision={0}
          onToggleAddress={vi.fn()}
          onPromptInstall={vi.fn()}
          onRequestUpdate={vi.fn()}
          onOpenManualIosSave={vi.fn()}
        />,
      );
      expect(
        screen.getByText('Ожидает активации сервис-воркера'),
      ).toBeInTheDocument();

      rerender(
        <SettingsScreen
          db={db}
          env={createEnv()}
          dbUnavailable={false}
          addressEnabled={false}
          isGeoapifyReady={true}
          swState={createSwState({
            offlineReady: false,
            offlineStatus: 'error',
            registerError: 'SW script failed to load',
          })}
          galleryRevision={0}
          onToggleAddress={vi.fn()}
          onPromptInstall={vi.fn()}
          onRequestUpdate={vi.fn()}
          onOpenManualIosSave={vi.fn()}
        />,
      );
      expect(
        screen.getByText(
          'Ошибка регистрации сервис-воркера — автономный запуск недоступен',
        ),
      ).toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent(
        'SW script failed to load',
      );

      rerender(
        <SettingsScreen
          db={db}
          env={createEnv()}
          dbUnavailable={false}
          addressEnabled={false}
          isGeoapifyReady={true}
          swState={createSwState({
            offlineReady: false,
            offlineStatus: 'unsupported',
            registerError: null,
          })}
          galleryRevision={0}
          onToggleAddress={vi.fn()}
          onPromptInstall={vi.fn()}
          onRequestUpdate={vi.fn()}
          onOpenManualIosSave={vi.fn()}
        />,
      );
      expect(
        screen.getByText('Сервис-воркер не поддерживается в этом браузере'),
      ).toBeInTheDocument();

      rerender(
        <SettingsScreen
          db={db}
          env={createEnv()}
          dbUnavailable={false}
          addressEnabled={false}
          isGeoapifyReady={true}
          swState={createSwState({
            offlineReady: true,
            offlineStatus: 'ready',
            registerError: null,
            needRefresh: true,
          })}
          galleryRevision={0}
          onToggleAddress={vi.fn()}
          onPromptInstall={vi.fn()}
          onRequestUpdate={vi.fn()}
          onOpenManualIosSave={vi.fn()}
        />,
      );
      expect(
        screen.getByText('Готово к автономному запуску'),
      ).toBeInTheDocument();
      expect(
        screen.getByText(
          'Доступна новая версия оболочки — текущая версия работает офлайн.',
        ),
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Обновить приложение' }),
      ).toBeInTheDocument();
    });

    it('при offlineStatus === incomplete показывает предупреждение, вызывает onRepairOfflineCache и блокирует кнопку офлайн или во время восстановления (раунд 2 · дефект 3)', async () => {
      const user = userEvent.setup();
      const { db } = createMockDb();
      const onRepairOfflineCache = vi.fn();

      const { rerender } = render(
        <SettingsScreen
          db={db}
          env={createEnv({ isOnline: true })}
          dbUnavailable={false}
          addressEnabled={false}
          isGeoapifyReady={true}
          swState={createSwState({
            offlineReady: false,
            offlineStatus: 'incomplete',
            offlineCacheWarning:
              'В офлайн-кеше отсутствуют обязательные файлы запуска: /assets/index-v1.js',
            missingShellResources: ['/assets/index-v1.js'],
            isRepairingCache: false,
          })}
          galleryRevision={0}
          onToggleAddress={vi.fn()}
          onPromptInstall={vi.fn()}
          onRequestUpdate={vi.fn()}
          onRepairOfflineCache={onRepairOfflineCache}
          onOpenManualIosSave={vi.fn()}
        />,
      );

      await waitForSettingsSettled();

      expect(
        screen.getByText(
          'Офлайн-кеш неполный — автономный запуск не гарантирован',
        ),
      ).toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent(
        'В офлайн-кеше отсутствуют обязательные файлы запуска: /assets/index-v1.js',
      );

      const repairBtn = screen.getByRole('button', {
        name: 'Восстановить офлайн-кеш',
      });
      expect(repairBtn).toBeEnabled();
      await user.click(repairBtn);
      expect(onRepairOfflineCache).toHaveBeenCalledTimes(1);

      // В режиме офлайн кнопка должна быть отключена.
      rerender(
        <SettingsScreen
          db={db}
          env={createEnv({ isOnline: false })}
          dbUnavailable={false}
          addressEnabled={false}
          isGeoapifyReady={true}
          swState={createSwState({
            offlineReady: false,
            offlineStatus: 'incomplete',
            offlineCacheWarning:
              'В офлайн-кеше отсутствуют обязательные файлы запуска: /assets/index-v1.js',
            missingShellResources: ['/assets/index-v1.js'],
            isRepairingCache: false,
          })}
          galleryRevision={0}
          onToggleAddress={vi.fn()}
          onPromptInstall={vi.fn()}
          onRequestUpdate={vi.fn()}
          onRepairOfflineCache={onRepairOfflineCache}
          onOpenManualIosSave={vi.fn()}
        />,
      );

      expect(
        screen.getByRole('button', { name: 'Восстановить офлайн-кеш' }),
      ).toBeDisabled();

      // Во время активного восстановления кнопка также отключена.
      rerender(
        <SettingsScreen
          db={db}
          env={createEnv({ isOnline: true })}
          dbUnavailable={false}
          addressEnabled={false}
          isGeoapifyReady={true}
          swState={createSwState({
            offlineReady: false,
            offlineStatus: 'incomplete',
            offlineCacheWarning:
              'В офлайн-кеше отсутствуют обязательные файлы запуска: /assets/index-v1.js',
            missingShellResources: ['/assets/index-v1.js'],
            isRepairingCache: true,
          })}
          galleryRevision={0}
          onToggleAddress={vi.fn()}
          onPromptInstall={vi.fn()}
          onRequestUpdate={vi.fn()}
          onRepairOfflineCache={onRepairOfflineCache}
          onOpenManualIosSave={vi.fn()}
        />,
      );

      expect(
        screen.getByRole('button', { name: 'Восстановление…' }),
      ).toBeDisabled();
    });
  });
});
