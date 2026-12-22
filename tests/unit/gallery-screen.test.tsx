import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureTimestamp } from '../../src/capture/time';
import { ATTRIBUTION } from '../../src/config/constants';
import { GalleryScreen } from '../../src/features/gallery/GalleryScreen';
import type { GeoProofDB } from '../../src/storage/db';
import type {
  AddressInfo,
  AddressStatus,
  EnvironmentInfo,
  GeoPositionSnapshot,
  PhotoMetadata,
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

function createPhoto(params: {
  id: string;
  date: Date;
  sizeBytes?: number;
  position?: GeoPositionSnapshot | null;
  addressStatus?: AddressStatus;
  address?: AddressInfo | null;
}): PhotoMetadata {
  const ts = captureTimestamp(params.date);
  return {
    id: params.id,
    capturedAtEpochMs: ts.capturedAtEpochMs,
    localDateKey: ts.localDateKey,
    utcOffsetMinutes: ts.utcOffsetMinutes,
    timestamp: ts,
    fileName: ts.fileName,
    width: 1920,
    height: 1080,
    sizeBytes: params.sizeBytes ?? 1_200_000,
    thumbnailSizeBytes: 42_000,
    position:
      params.position !== undefined
        ? params.position
        : {
            latitude: 55.68342,
            longitude: 37.53018,
            accuracy: 18,
            timestamp: ts.capturedAtEpochMs - 500,
            receivedAtEpochMs: ts.capturedAtEpochMs - 400,
          },
    positionAgeMs: params.position === null ? null : 500,
    addressStatus: params.addressStatus ?? 'disabled',
    address: params.address ?? null,
    stampVersion: 1,
  };
}

function createMockDb(photos: PhotoMetadata[]) {
  const thumbBlob = new Blob(['thumb-jpeg'], { type: 'image/jpeg' });
  const imageBlob = new Blob(['full-jpeg-bytes'], { type: 'image/jpeg' });

  const getPhotosPage = vi.fn(async () => ({
    items: photos,
    nextCursor: null,
    hasMore: false,
  }));
  const getThumbnailBlob = vi.fn(async (_id: string) => thumbBlob);
  const getImageBlob = vi.fn(
    async (_id: string): Promise<Blob | undefined> => imageBlob,
  );
  const getPhotoMetadata = vi.fn(async (id: string) =>
    photos.find((item) => item.id === id),
  );
  const deletePhoto = vi.fn(async (_id: string) => undefined);

  const db = {
    getPhotosPage,
    getThumbnailBlob,
    getImageBlob,
    getPhotoMetadata,
    deletePhoto,
  } as unknown as GeoProofDB;

  return {
    db,
    spies: {
      getPhotosPage,
      getThumbnailBlob,
      getImageBlob,
      getPhotoMetadata,
      deletePhoto,
    },
  };
}

describe('GalleryScreen', () => {
  let urlCounter = 0;
  let originalCreateObjectURL: typeof URL.createObjectURL | undefined;
  let originalRevokeObjectURL: typeof URL.revokeObjectURL | undefined;
  let originalShare: Navigator['share'] | undefined;
  let originalCanShare: Navigator['canShare'] | undefined;

  beforeEach(() => {
    urlCounter = 0;
    originalCreateObjectURL = URL.createObjectURL;
    originalRevokeObjectURL = URL.revokeObjectURL;
    originalShare = navigator.share;
    originalCanShare = navigator.canShare;

    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => `blob:mock-url-${++urlCounter}`),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: originalCreateObjectURL,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: originalRevokeObjectURL,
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

  it('группирует снимки по датам и при открытии списка читает только миниатюры без getImageBlob', async () => {
    const photoNew = createPhoto({
      id: 'p-new',
      date: new Date(2026, 11, 21, 14, 15, 0),
    });
    const photoOld = createPhoto({
      id: 'p-old',
      date: new Date(2026, 11, 20, 9, 30, 0),
    });
    const { db, spies } = createMockDb([photoNew, photoOld]);

    render(
      <GalleryScreen
        db={db}
        env={createEnv()}
        dbUnavailable={false}
        initialSelectedPhotoId={null}
        galleryRevision={0}
        onClearInitialPhoto={vi.fn()}
        onPhotoDeleted={vi.fn(async () => undefined)}
        onOpenManualIosSave={vi.fn()}
        onNavigateToCamera={vi.fn()}
      />,
    );

    const headingNew = await screen.findByRole('heading', {
      name: '21 декабря 2026',
    });
    const headingOld = await screen.findByRole('heading', {
      name: '20 декабря 2026',
    });

    // Новая дата должна находиться в DOM выше старой
    expect(
      headingNew.compareDocumentPosition(headingOld) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await waitFor(() => {
      expect(spies.getThumbnailBlob).toHaveBeenCalledTimes(2);
    });
    expect(spies.getThumbnailBlob).toHaveBeenCalledWith('p-new');
    expect(spies.getThumbnailBlob).toHaveBeenCalledWith('p-old');
    expect(spies.getImageBlob).not.toHaveBeenCalled();
  });

  it('скрывает сведения до запроса и показывает источник конкретного адреса, в том числе у старых снимков', async () => {
    const user = userEvent.setup();
    const resolvedPhoto = createPhoto({
      id: 'p-resolved',
      date: new Date(2026, 11, 21, 12, 0, 0),
      addressStatus: 'resolved',
      address: {
        displayText: 'Москва, ул. Строителей, 12',
        attributionText: ATTRIBUTION.BASE_STAMP_TEXT,
      },
    });
    const noCoordsPhoto = createPhoto({
      id: 'p-nocoords',
      date: new Date(2026, 11, 21, 11, 0, 0),
      position: null,
      addressStatus: 'no-coords',
      address: null,
    });
    const unavailablePhoto = createPhoto({
      id: 'p-unavail',
      date: new Date(2026, 11, 21, 10, 0, 0),
      addressStatus: 'unavailable',
      address: null,
    });

    const { db, spies } = createMockDb([
      resolvedPhoto,
      noCoordsPhoto,
      unavailablePhoto,
      createPhoto({
        id: 'dadata',
        date: new Date(2026, 11, 21, 9),
        addressStatus: 'resolved',
        address: { displayText: 'Казань', datasourceName: 'DaData', attributionText: 'DaData' },
      }),
      { ...noCoordsPhoto, id: 'private', omitLocation: true },
    ]);

    render(
      <GalleryScreen
        db={db}
        env={createEnv()}
        dbUnavailable={false}
        initialSelectedPhotoId={null}
        galleryRevision={0}
        onClearInitialPhoto={vi.fn()}
        onPhotoDeleted={vi.fn(async () => undefined)}
        onOpenManualIosSave={vi.fn()}
        onNavigateToCamera={vi.fn()}
      />,
    );

    const openResolvedBtn = await screen.findByRole('button', {
      name: new RegExp(resolvedPhoto.fileName),
    });
    await user.click(openResolvedBtn);

    const dialog = await screen.findByRole('dialog');
    await waitFor(() => {
      expect(spies.getImageBlob).toHaveBeenCalledWith('p-resolved');
    });
    expect(within(dialog).queryByText('Координаты')).toBeNull();
    expect(within(dialog).queryByRole('link')).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Информация' }));

    expect(
      within(dialog).getByText(/Москва, ул\. Строителей, 12/),
    ).toBeInTheDocument();
    const osmLink = within(dialog).getByRole('link', {
      name: ATTRIBUTION.OSM_TEXT,
    });
    const geoapifyLink = within(dialog).getByRole('link', {
      name: ATTRIBUTION.GEOAPIFY_TEXT,
    });
    expect(osmLink).toHaveAttribute('href', ATTRIBUTION.OSM_URL);
    expect(geoapifyLink).toHaveAttribute('href', ATTRIBUTION.GEOAPIFY_URL);

    // Переходим к снимку без координат: ссылок OSM/Geoapify и «Адрес недоступен» быть не должно
    await user.click(within(dialog).getByRole('button', { name: 'Следующий' }));
    expect(
      await within(dialog).findByText('Геопозиция недоступна'),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText('Адрес недоступен')).not.toBeInTheDocument();
    expect(
      within(dialog).queryByRole('link', { name: ATTRIBUTION.OSM_TEXT }),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).queryByRole('link', { name: ATTRIBUTION.GEOAPIFY_TEXT }),
    ).not.toBeInTheDocument();

    // Переходим к снимку с unavailable адресом: «Адрес недоступен», но без ссылок OSM/Geoapify
    await user.click(within(dialog).getByRole('button', { name: 'Следующий' }));
    expect(
      await within(dialog).findByText('Адрес недоступен'),
    ).toBeInTheDocument();
    expect(
      within(dialog).queryByRole('link', { name: ATTRIBUTION.OSM_TEXT }),
    ).not.toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Следующий' }));
    expect(within(dialog).getByRole('link')).toHaveAccessibleName('DaData');
    expect(within(dialog).getByRole('link')).toHaveAttribute('href', 'https://dadata.ru/product/geolocate/');
    await user.click(within(dialog).getByRole('button', { name: 'Следующий' }));
    expect(within(dialog).queryByText('Координаты')).toBeNull();
    expect(within(dialog).queryByText('Адрес')).toBeNull();
    expect(within(dialog).queryByText('Геопозиция недоступна')).toBeNull();
    expect(within(dialog).getByText('Время съёмки')).toBeVisible();
    expect(within(dialog).queryByRole('link')).toBeNull();
  });

  it('даёт управлять масштабом с клавиатуры и ползунком и сбрасывает его для следующего снимка', async () => {
    const user = userEvent.setup();
    const photos = [13, 12].map((hour) =>
      createPhoto({ id: String(hour), date: new Date(2026, 11, 21, hour) }),
    );
    const { db } = createMockDb(photos);
    render(
      <GalleryScreen
        db={db}
        env={createEnv()}
        dbUnavailable={false}
        initialSelectedPhotoId={null}
        galleryRevision={0}
        onClearInitialPhoto={vi.fn()}
        onPhotoDeleted={vi.fn(async () => undefined)}
        onOpenManualIosSave={vi.fn()}
        onNavigateToCamera={vi.fn()}
      />,
    );
    await user.click(await screen.findByRole('button', { name: new RegExp(photos[0].fileName) }));
    const viewer = within(await screen.findByRole('dialog'));
    expect(viewer.queryByRole('button', { name: /[123]×/ })).toBeNull();
    await viewer.findByRole('img');
    await user.keyboard('+');
    expect(viewer.getByRole('img').style.transform).toContain('scale(1.5)');
    await user.click(viewer.getByRole('button', { name: 'Информация' }));
    const range = viewer.getByRole('slider');
    fireEvent.change(range, { target: { value: '5' } });
    expect(viewer.getByRole('img').style.transform).toContain('scale(5)');
    await user.click(viewer.getByRole('button', { name: 'Следующий' }));
    expect((await viewer.findByRole('img')).style.transform).toContain('scale(1)');
    expect(range).toHaveValue('1');
  });

  it('не считает отмену navigator.share (AbortError) ошибкой и не удаляет локальный снимок', async () => {
    const user = userEvent.setup();
    const photo = createPhoto({
      id: 'p-share',
      date: new Date(2026, 11, 21, 15, 0, 0),
    });
    const { db, spies } = createMockDb([photo]);

    const abortErr = new DOMException('Share cancelled', 'AbortError');
    const shareMock = vi.fn(async (_data?: ShareData): Promise<void> => {
      throw abortErr;
    });
    const canShareMock = vi.fn((_data?: ShareData): boolean => true);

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
      <GalleryScreen
        db={db}
        env={createEnv()}
        dbUnavailable={false}
        initialSelectedPhotoId={null}
        galleryRevision={0}
        onClearInitialPhoto={vi.fn()}
        onPhotoDeleted={vi.fn(async () => undefined)}
        onOpenManualIosSave={vi.fn()}
        onNavigateToCamera={vi.fn()}
      />,
    );

    await user.click(
      await screen.findByRole('button', {
        name: new RegExp(photo.fileName),
      }),
    );

    const shareBtn = await screen.findByRole('button', {
      name: 'Поделиться / Сохранить',
    });
    await waitFor(() => {
      expect(shareBtn).toBeEnabled();
    });

    await user.click(shareBtn);

    await waitFor(() => {
      expect(shareMock).toHaveBeenCalledTimes(1);
    });
    // Передаётся строго { files } без title/text/url
    const shareArg = shareMock.mock.calls[0]?.[0];
    expect(shareArg).toBeDefined();
    expect(Object.keys(shareArg as object)).toEqual(['files']);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/Не удалось/i)).not.toBeInTheDocument();
    expect(spies.deletePhoto).not.toHaveBeenCalled();
  });

  it('запрашивает подтверждение удаления и удаляет запись после подтверждения', async () => {
    const user = userEvent.setup();
    const photo = createPhoto({
      id: 'p-del',
      date: new Date(2026, 11, 21, 16, 0, 0),
    });
    const { db, spies } = createMockDb([photo]);
    const onPhotoDeleted = vi.fn(async (_id: string) => undefined);

    render(
      <GalleryScreen
        db={db}
        env={createEnv()}
        dbUnavailable={false}
        initialSelectedPhotoId={null}
        galleryRevision={0}
        onClearInitialPhoto={vi.fn()}
        onPhotoDeleted={onPhotoDeleted}
        onOpenManualIosSave={vi.fn()}
        onNavigateToCamera={vi.fn()}
      />,
    );

    await user.click(
      await screen.findByRole('button', {
        name: new RegExp(photo.fileName),
      }),
    );

    await user.click(await screen.findByRole('button', { name: 'Удалить' }));

    const confirmDialog = await screen.findByRole('alertdialog');
    expect(
      within(confirmDialog).getByText(/Ранее выгруженные/i),
    ).toBeInTheDocument();

    // Отмена не удаляет запись
    await user.click(within(confirmDialog).getByRole('button', { name: 'Отмена' }));
    expect(spies.deletePhoto).not.toHaveBeenCalled();

    // Повторно открываем и подтверждаем
    await user.click(screen.getByRole('button', { name: 'Удалить' }));
    const confirmDialog2 = await screen.findByRole('alertdialog');
    await user.click(
      within(confirmDialog2).getByRole('button', {
        name: 'Подтвердить удаление',
      }),
    );

    await waitFor(() => {
      expect(spies.deletePhoto).toHaveBeenCalledWith('p-del');
    });
    expect(onPhotoDeleted).toHaveBeenCalledWith('p-del');
  });

  it('делит выбор на части и готовит только текущие снимки', async () => {
    const user = userEvent.setup();
    const elevenPhotos = Array.from({ length: 11 }, (_, idx) =>
      createPhoto({
        id: `p-${idx}`,
        date: new Date(2026, 11, 21, 10, 0, 50 - idx),
        sizeBytes: 500_000,
      }),
    );
    const { db, spies } = createMockDb(elevenPhotos);

    render(
      <GalleryScreen
        db={db}
        env={createEnv()}
        dbUnavailable={false}
        initialSelectedPhotoId={null}
        galleryRevision={0}
        onClearInitialPhoto={vi.fn()}
        onPhotoDeleted={vi.fn(async () => undefined)}
        onOpenManualIosSave={vi.fn()}
        onNavigateToCamera={vi.fn()}
      />,
    );

    await user.click(await screen.findByRole('button', { name: 'Выбрать' }));

    await user.click(screen.getByRole('button', { name: 'Все' }));
    expect(screen.getByText('Часть 1 из 2 · 10 фото')).toBeInTheDocument();
    await waitFor(() => expect(spies.getImageBlob).toHaveBeenCalledTimes(10));
    expect(spies.getImageBlob).not.toHaveBeenCalledWith('p-10');
    await user.click(screen.getByRole('button', { name: 'Следующая часть' }));
    expect(screen.getByText('Часть 2 из 2 · 1 фото')).toBeInTheDocument();
    await waitFor(() => expect(spies.getImageBlob).toHaveBeenCalledWith('p-10'));
  });

  it('включает в выбор дня невидимую страницу и подтверждает удаление всей группы', async () => {
    const user = userEvent.setup();
    const day = [1, 2].map((n) => createPhoto({ id: String(n), date: new Date(2026, 11, 22, n) }));
    const previous = createPhoto({ id: 'old', date: new Date(2026, 11, 21, 20) });
    const { db } = createMockDb([day[0]]);
    db.getPhotosPage = vi.fn(async () => ({
      items: [day[0]], nextCursor: { id: '1', capturedAtEpochMs: day[0].capturedAtEpochMs }, hasMore: true,
    }));
    db.getAllPhotoMetadata = vi.fn(async () => [...day, previous]);
    db.deletePhotos = vi.fn(async () => undefined);
    const onPhotosDeleted = vi.fn(async () => undefined);
    render(<GalleryScreen db={db} env={createEnv()} dbUnavailable={false}
      initialSelectedPhotoId={null} galleryRevision={0} onClearInitialPhoto={vi.fn()}
      onPhotoDeleted={vi.fn()} onPhotosDeleted={onPhotosDeleted}
      onOpenManualIosSave={vi.fn()} onNavigateToCamera={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: 'Выбрать' }));
    await user.click(screen.getByRole('button', { name: 'Все' }));
    expect(screen.getByText('Выбрано: 3')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Снять все' }));
    await user.click(screen.getByRole('button', { name: /Выбрать за 22 декабря/ }));
    await user.click(screen.getByRole('button', { name: 'Удалить (2)' }));
    expect(db.deletePhotos).not.toHaveBeenCalled();
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Отмена' }));
    expect(db.deletePhotos).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Удалить (2)' }));
    await user.click(screen.getByRole('button', { name: 'Подтвердить удаление' }));
    expect(db.deletePhotos).toHaveBeenCalledWith(['1', '2']);
    expect(onPhotosDeleted).toHaveBeenCalledWith(['1', '2']);
  });

  describe('Регрессия дефекта 2: гонки подготовки пакета экспорта', () => {
    it('отбрасывает устаревший пакет при снятии одного фото до завершения чтения и передаёт в navigator.share строго актуальный файл', async () => {
      const user = userEvent.setup();
      const p1 = createPhoto({
        id: 'p-1',
        date: new Date(2026, 11, 21, 12, 0, 2),
      });
      const p2 = createPhoto({
        id: 'p-2',
        date: new Date(2026, 11, 21, 12, 0, 1),
      });
      const { db, spies } = createMockDb([p1, p2]);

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
        <GalleryScreen
          db={db}
          env={createEnv()}
          dbUnavailable={false}
          initialSelectedPhotoId={null}
          galleryRevision={0}
          onClearInitialPhoto={vi.fn()}
          onPhotoDeleted={vi.fn(async () => undefined)}
          onOpenManualIosSave={vi.fn()}
          onNavigateToCamera={vi.fn()}
        />,
      );

      await user.click(await screen.findByRole('button', { name: 'Выбрать' }));
      await user.click(
        screen.getByRole('button', { name: new RegExp(`Выбрать снимок ${p1.fileName}`) }),
      );
      await user.click(
        screen.getByRole('button', { name: new RegExp(`Выбрать снимок ${p2.fileName}`) }),
      );

      await waitFor(() => {
        expect(spies.getImageBlob).toHaveBeenCalledWith('p-1');
      });

      // Снимаем p1 ДО завершения чтения.
      await user.click(
        screen.getByRole('button', {
          name: new RegExp(`Снять выбор снимок ${p1.fileName}`),
        }),
      );

      await act(async () => {
        deferred1.resolve(new Blob(['p1-stale'], { type: 'image/jpeg' }));
        deferred2.resolve(new Blob(['p2-stale'], { type: 'image/jpeg' }));
        await Promise.resolve();
      });

      expect(screen.getByRole('button', { name: 'Поделиться' })).toBeDisabled();
      expect(shareMock).not.toHaveBeenCalled();

      // Готовим пакет для оставшегося p2.
      const shareBtn = screen.getByRole('button', { name: 'Поделиться' });
      await waitFor(() => expect(shareBtn).toBeEnabled());

      fireEvent.click(shareBtn);
      expect(shareMock).toHaveBeenCalledTimes(1);
      const files = (shareMock.mock.calls[0]?.[0]?.files ?? []) as File[];
      expect(files.map((f) => f.name)).toEqual([p2.fileName]);
      expect(
        await screen.findByText(/Системное меню закрыто/i),
      ).toBeInTheDocument();
    });

    it('отбрасывает устаревший пакет при замене одного файла другим с сохранением количества ([p1, p2] -> [p1, p3])', async () => {
      const user = userEvent.setup();
      const p1 = createPhoto({
        id: 'p-1',
        date: new Date(2026, 11, 21, 12, 0, 3),
      });
      const p2 = createPhoto({
        id: 'p-2',
        date: new Date(2026, 11, 21, 12, 0, 2),
      });
      const p3 = createPhoto({
        id: 'p-3',
        date: new Date(2026, 11, 21, 12, 0, 1),
      });
      const { db, spies } = createMockDb([p1, p2, p3]);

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
        <GalleryScreen
          db={db}
          env={createEnv()}
          dbUnavailable={false}
          initialSelectedPhotoId={null}
          galleryRevision={0}
          onClearInitialPhoto={vi.fn()}
          onPhotoDeleted={vi.fn(async () => undefined)}
          onOpenManualIosSave={vi.fn()}
          onNavigateToCamera={vi.fn()}
        />,
      );

      await user.click(await screen.findByRole('button', { name: 'Выбрать' }));
      await user.click(
        screen.getByRole('button', { name: new RegExp(`Выбрать снимок ${p1.fileName}`) }),
      );
      await user.click(
        screen.getByRole('button', { name: new RegExp(`Выбрать снимок ${p2.fileName}`) }),
      );

      await waitFor(() => {
        expect(spies.getImageBlob).toHaveBeenCalledWith('p-1');
      });

      // Заменяем p2 на p3 — количество по-прежнему 2.
      await user.click(
        screen.getByRole('button', {
          name: new RegExp(`Снять выбор снимок ${p2.fileName}`),
        }),
      );
      await user.click(
        screen.getByRole('button', { name: new RegExp(`Выбрать снимок ${p3.fileName}`) }),
      );

      await act(async () => {
        deferred1.resolve(new Blob(['p1'], { type: 'image/jpeg' }));
        deferred2.resolve(new Blob(['p2'], { type: 'image/jpeg' }));
        await Promise.resolve();
      });

      expect(screen.getByRole('button', { name: 'Поделиться' })).toBeDisabled();
    });

    it('не показывает кнопку отправки при снятии всего выбора в процессе подготовки', async () => {
      const user = userEvent.setup();
      const p1 = createPhoto({
        id: 'p-1',
        date: new Date(2026, 11, 21, 12, 0, 1),
      });
      const { db, spies } = createMockDb([p1]);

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
        <GalleryScreen
          db={db}
          env={createEnv()}
          dbUnavailable={false}
          initialSelectedPhotoId={null}
          galleryRevision={0}
          onClearInitialPhoto={vi.fn()}
          onPhotoDeleted={vi.fn(async () => undefined)}
          onOpenManualIosSave={vi.fn()}
          onNavigateToCamera={vi.fn()}
        />,
      );

      await user.click(await screen.findByRole('button', { name: 'Выбрать' }));
      await user.click(
        screen.getByRole('button', { name: new RegExp(`Выбрать снимок ${p1.fileName}`) }),
      );
      await waitFor(() => {
        expect(spies.getImageBlob).toHaveBeenCalledWith('p-1');
      });

      await user.click(
        screen.getByRole('button', {
          name: new RegExp(`Снять выбор снимок ${p1.fileName}`),
        }),
      );

      await act(async () => {
        deferred1.resolve(new Blob(['p1'], { type: 'image/jpeg' }));
        await Promise.resolve();
      });

      expect(
        screen.queryByRole('button', { name: 'Поделиться' }),
      ).not.toBeInTheDocument();
    });

    it('сохраняет актуальный результат при завершении двух подготовок в обратном порядке и вызывает navigator.share синхронно', async () => {
      const user = userEvent.setup();
      const p1 = createPhoto({
        id: 'p-1',
        date: new Date(2026, 11, 21, 12, 0, 2),
      });
      const p2 = createPhoto({
        id: 'p-2',
        date: new Date(2026, 11, 21, 12, 0, 1),
      });
      const { db, spies } = createMockDb([p1, p2]);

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
        <GalleryScreen
          db={db}
          env={createEnv()}
          dbUnavailable={false}
          initialSelectedPhotoId={null}
          galleryRevision={0}
          onClearInitialPhoto={vi.fn()}
          onPhotoDeleted={vi.fn(async () => undefined)}
          onOpenManualIosSave={vi.fn()}
          onNavigateToCamera={vi.fn()}
        />,
      );

      await user.click(await screen.findByRole('button', { name: 'Выбрать' }));
      await user.click(
        screen.getByRole('button', { name: new RegExp(`Выбрать снимок ${p1.fileName}`) }),
      );
      await user.click(
        screen.getByRole('button', { name: new RegExp(`Выбрать снимок ${p2.fileName}`) }),
      );

      // Подготовка 1 для [p1, p2]
      await waitFor(() => {
        expect(spies.getImageBlob).toHaveBeenCalledWith('p-1');
      });

      // Снимаем p1 и запускаем подготовку 2 для [p2]
      await user.click(
        screen.getByRole('button', {
          name: new RegExp(`Снять выбор снимок ${p1.fileName}`),
        }),
      );
      await waitFor(() => {
        expect(spies.getImageBlob).toHaveBeenCalledWith('p-2');
      });

      // Подготовка 2 завершается раньше подготовки 1.
      await act(async () => {
        prep2P2.resolve(new Blob(['p2-fresh'], { type: 'image/jpeg' }));
        await Promise.resolve();
      });

      const shareBtn = screen.getByRole('button', { name: 'Поделиться' });
      await waitFor(() => expect(shareBtn).toBeEnabled());

      // Позднее завершение подготовки 1 не должно перезаписать активный пакет.
      await act(async () => {
        prep1P1.resolve(new Blob(['p1-late'], { type: 'image/jpeg' }));
        await Promise.resolve();
      });

      // Прямой синхронный клик без предшествующего await.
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
      const p1 = createPhoto({
        id: 'p-1',
        date: new Date(2026, 11, 21, 12, 0, 2),
      });
      const p2 = createPhoto({
        id: 'p-2',
        date: new Date(2026, 11, 21, 12, 0, 1),
      });
      const { db } = createMockDb([p1, p2]);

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
        <GalleryScreen
          db={db}
          env={createEnv()}
          dbUnavailable={false}
          initialSelectedPhotoId={null}
          galleryRevision={0}
          onClearInitialPhoto={vi.fn()}
          onPhotoDeleted={vi.fn(async () => undefined)}
          onOpenManualIosSave={vi.fn()}
          onNavigateToCamera={vi.fn()}
        />,
      );

      await user.click(await screen.findByRole('button', { name: 'Выбрать' }));
      await user.click(
        screen.getByRole('button', { name: new RegExp(`Выбрать снимок ${p1.fileName}`) }),
      );
      await user.click(
        screen.getByRole('button', { name: new RegExp(`Выбрать снимок ${p2.fileName}`) }),
      );

      const share = screen.getByRole('button', { name: 'Поделиться' });
      await waitFor(() => expect(share).toBeEnabled());
      await user.click(share);
      expect(screen.getByText('Сохранить по одному')).toBeInTheDocument();
      expect(within(screen.getByRole('dialog')).getAllByRole('button', { name: /GeoProof_/ })).toHaveLength(2);
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Отмена' }));

      // Изменение выбора немедленно очищает устаревший список.
      await user.click(
        screen.getByRole('button', {
          name: new RegExp(`Снять выбор снимок ${p1.fileName}`),
        }),
      );
      expect(
        screen.queryByText('Сохранить по одному'),
      ).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
    });
  });
});
