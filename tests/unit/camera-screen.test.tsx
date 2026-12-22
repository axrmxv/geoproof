import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapturePipeline } from '../../src/capture/pipeline';
import { captureTimestamp } from '../../src/capture/time';
import { CAPTURE_CONFIG } from '../../src/config/constants';
import {
  CameraScreen,
  type CameraScreenProps,
} from '../../src/features/camera/CameraScreen';
import type {
  EnvironmentInfo,
  PipelineState,
  SwUpdateState,
} from '../../src/types/geoproof';

interface MockVideoTrack extends EventTarget {
  kind: 'video';
  readyState: MediaStreamTrackState;
  muted: boolean;
  stop: ReturnType<typeof vi.fn>;
  onended: ((this: MediaStreamTrack, ev: Event) => unknown) | null;
  onmute: ((this: MediaStreamTrack, ev: Event) => unknown) | null;
  onunmute: ((this: MediaStreamTrack, ev: Event) => unknown) | null;
}

function createMockTrack(): MockVideoTrack {
  const target = new EventTarget() as MockVideoTrack;
  target.kind = 'video';
  target.readyState = 'live';
  target.muted = false;
  target.stop = vi.fn(() => {
    target.readyState = 'ended';
  });
  target.onended = null;
  target.onmute = null;
  target.onunmute = null;
  return target;
}

function createMockStream(track: MockVideoTrack = createMockTrack()): {
  stream: MediaStream;
  track: MockVideoTrack;
} {
  const stream = {
    getTracks: () => [track as unknown as MediaStreamTrack],
    getVideoTracks: () => [track as unknown as MediaStreamTrack],
    getAudioTracks: () => [],
  } as unknown as MediaStream;
  return { stream, track };
}

function createBaseEnv(overrides?: Partial<EnvironmentInfo>): EnvironmentInfo {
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

function createBasePipelineState(
  overrides?: Partial<PipelineState>,
): PipelineState {
  return {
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
    ...overrides,
  };
}

function createBaseSwState(overrides?: Partial<SwUpdateState>): SwUpdateState {
  return {
    offlineReady: false,
    offlineStatus: 'pending',
    registerError: null,
    needRefresh: false,
    isUpdating: false,
    updateBlockedReason: null,
    canPromptInstall: false,
    ...overrides,
  };
}

function createMockPipeline() {
  return {
    captureFromVideo: vi.fn().mockResolvedValue('accepted'),
    confirmPendingCapture: vi.fn().mockResolvedValue(undefined),
    cancelPendingCapture: vi.fn(),
    retryFailure: vi.fn().mockResolvedValue(undefined),
    discardFailureConfirmed: vi.fn().mockResolvedValue(undefined),
    getState: vi.fn(() => createBasePipelineState()),
    subscribe: vi.fn(() => () => undefined),
    isBusy: vi.fn(() => false),
    setUpdateInProgress: vi.fn(),
    setAddressEnabled: vi.fn(),
    verifyConsentBeforeGeocode: vi.fn().mockResolvedValue(true),
    setDbStatus: vi.fn(),
    refreshLastSavedPhoto: vi.fn().mockResolvedValue(undefined),
    recoverDrafts: vi.fn().mockResolvedValue(undefined),
    onPhotoDeleted: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
  } as unknown as CapturePipeline & {
    captureFromVideo: ReturnType<typeof vi.fn>;
    confirmPendingCapture: ReturnType<typeof vi.fn>;
    cancelPendingCapture: ReturnType<typeof vi.fn>;
    retryFailure: ReturnType<typeof vi.fn>;
    discardFailureConfirmed: ReturnType<typeof vi.fn>;
  };
}

function setVideoMetrics(
  video: HTMLVideoElement,
  metrics: {
    readyState: number;
    videoWidth: number;
    videoHeight: number;
    paused?: boolean;
    ended?: boolean;
  },
): void {
  Object.defineProperties(video, {
    readyState: { value: metrics.readyState, configurable: true },
    videoWidth: { value: metrics.videoWidth, configurable: true },
    videoHeight: { value: metrics.videoHeight, configurable: true },
    paused: { value: metrics.paused ?? false, configurable: true },
    ended: { value: metrics.ended ?? false, configurable: true },
  });
}

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    value: state,
    configurable: true,
  });
}

describe('CameraScreen', () => {
  let getUserMediaMock: ReturnType<typeof vi.fn>;
  let watchPositionMock: ReturnType<typeof vi.fn>;
  let clearWatchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setDocumentVisibility('visible');

    Object.defineProperty(window, 'isSecureContext', {
      value: true,
      configurable: true,
    });

    getUserMediaMock = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: getUserMediaMock,
      },
      configurable: true,
    });

    watchPositionMock = vi.fn().mockReturnValue(77);
    clearWatchMock = vi.fn();
    Object.defineProperty(navigator, 'geolocation', {
      value: {
        watchPosition: watchPositionMock,
        clearWatch: clearWatchMock,
      },
      configurable: true,
    });

    // В jsdom HTMLMediaElement.prototype.play может возвращать undefined или ошибку.
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    sessionStorage.removeItem('geoproof:geo-disabled');
    vi.useRealTimers();
    setDocumentVisibility('visible');
    vi.restoreAllMocks();
  });

  function renderCameraScreen(
    overrides?: Partial<CameraScreenProps>,
  ) {
    const pipeline = createMockPipeline();
    const props: CameraScreenProps = {
      pipeline,
      pipelineState: createBasePipelineState(),
      env: createBaseEnv(),
      addressEnabled: false,
      isDaDataReady: true,
      onboardingDismissed: true,
      swState: createBaseSwState(),
      onToggleAddress: vi.fn(),
      onDismissOnboarding: vi.fn(),
      onPromptInstall: vi.fn(),
      onOpenLatestPhoto: vi.fn(),
      onNavigate: vi.fn(),
      onOpenManualIosSave: vi.fn(),
      ...overrides,
    };
    const result = render(<CameraScreen {...props} />);
    return { ...result, props, pipeline };
  }

  describe('Первый экран (онбординг)', () => {
    it('показывает кнопку «Открыть камеру», выключенный адрес по умолчанию и инструкцию установки во вкладке', () => {
      const { props } = renderCameraScreen({
        onboardingDismissed: false,
        addressEnabled: false,
        isDaDataReady: true,
        env: createBaseEnv({ isStandalone: false }),
      });

      const openBtn = screen.getByRole('button', { name: 'Открыть камеру' });
      expect(openBtn).toBeInTheDocument();

      const addrSwitch = screen.getByRole('switch', { name: 'Определять адрес' });
      expect(addrSwitch).not.toBeChecked();
      expect(addrSwitch).not.toBeDisabled();
      expect(screen.getByText(/DaData/i)).toBeInTheDocument();
      expect(screen.getByText(/Установите на главный экран/i)).toBeInTheDocument();
      expect(screen.getByText(/7 дней без использования/i)).toBeInTheDocument();

      fireEvent.click(openBtn);
      expect(props.onDismissOnboarding).toHaveBeenCalledTimes(1);
      expect(getUserMediaMock).not.toHaveBeenCalled();
    });

    it('предпросмотр до спуска требует отдельного согласия после включения адреса', () => {
      const onTogglePreview = vi.fn();
      const { rerender, props } = renderCameraScreen({
        onboardingDismissed: false,
        onTogglePreview,
      });
      expect(screen.queryByRole('switch', { name: 'Адрес до съёмки' })).toBeNull();
      rerender(<CameraScreen {...props} addressEnabled />);
      const preview = screen.getByRole('switch', { name: 'Адрес до съёмки' });
      expect(preview).not.toBeChecked();
      fireEvent.click(preview);
      expect(onTogglePreview).toHaveBeenCalledWith(true);
    });

    it('отключает переключатель адреса с пояснением при недоступности DaData', () => {
      renderCameraScreen({
        onboardingDismissed: false,
        addressEnabled: false,
        isDaDataReady: false,
      });

      const addrSwitch = screen.getByRole('switch', { name: 'Определять адрес' });
      expect(addrSwitch).toBeDisabled();
      expect(addrSwitch).not.toBeChecked();
      expect(
        screen.getByText('Сервис DaData недоступен. Координаты и точность работают без него.'),
      ).toBeInTheDocument();
    });

    it('скрывает инструкцию установки при запуске в режиме standalone', () => {
      renderCameraScreen({
        onboardingDismissed: false,
        env: createBaseEnv({ isStandalone: true }),
      });

      expect(
        screen.queryByText(/Установите на главный экран/i),
      ).not.toBeInTheDocument();
    });

    it('показывает предупреждение во встроенном браузере (In-App Browser)', () => {
      renderCameraScreen({
        onboardingDismissed: false,
        env: createBaseEnv({
          isInAppBrowser: true,
          inAppBrowserName: 'Telegram',
        }),
      });

      expect(
        screen.getByText(/Открыто во встроенном браузере \(Telegram\)/i),
      ).toBeInTheDocument();
      expect(
        screen.getByText(/Откройте ссылку GeoProof в Chrome или Safari/i),
      ).toBeInTheDocument();
    });
  });

  describe('Предпросмотр штампа и переключатель геоданных', () => {
    it('при молчании браузера показывает ошибку и позволяет заново запросить позицию', async () => {
      vi.useFakeTimers();
      getUserMediaMock.mockResolvedValue(createMockStream().stream);
      const { container } = renderCameraScreen({ env: createBaseEnv({ platform: 'android' }) });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const video = container.querySelector('video') as HTMLVideoElement;
      setVideoMetrics(video, { readyState: 2, videoWidth: 1280, videoHeight: 720 });
      fireEvent(video, new Event('loadeddata'));
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(screen.getByText('Истекло ожидание координат')).toBeInTheDocument();
      expect(screen.getByText(/местоположение на телефоне/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Повторить поиск' }));
      expect(watchPositionMock).toHaveBeenCalledTimes(2);
      expect(clearWatchMock).toHaveBeenCalledWith(77);
      act(() => watchPositionMock.mock.calls[1][0]({
        coords: {latitude: 55, longitude: 37, accuracy: 9}, timestamp: Date.now(),
      }));
      expect(screen.getByText('Точность ±9 м')).toBeVisible();
      expect(screen.queryByText(/местоположение на телефоне/)).toBeNull();
    });

    it('при запрете в Android подсказывает оба разрешения и останавливает поиск', async () => {
      vi.useFakeTimers();
      getUserMediaMock.mockResolvedValue(createMockStream().stream);
      const probe = vi.fn();
      Object.defineProperty(navigator.geolocation, 'getCurrentPosition', { value: probe });
      await act(async () => { renderCameraScreen({ env: createBaseEnv({ platform: 'android' }) }); });
      const [success, fail] = watchPositionMock.mock.calls[0];
      act(() => success({coords: {latitude: 55, longitude: 37, accuracy: 9}, timestamp: Date.now()}));
      act(() => fail({code: 1}));
      await act(async () => { await vi.advanceTimersByTimeAsync(35_000); });
      expect(screen.getByText(/для этого сайта в Chrome.*Android/)).toBeInTheDocument();
      expect(screen.queryByText(/Широта/)).toBeNull();
      expect(clearWatchMock).toHaveBeenCalledWith(77);
      expect(probe).not.toHaveBeenCalled();
    });

    it('при задержке получает позицию обычной точности и заменяет её точной, не теряя при таймауте', async () => {
      vi.useFakeTimers();
      getUserMediaMock.mockResolvedValue(createMockStream().stream);
      const probe = vi.fn();
      Object.defineProperty(navigator.geolocation, 'getCurrentPosition', { value: probe });
      await act(async () => { renderCameraScreen(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
      expect(probe).toHaveBeenCalledTimes(1);
      expect(probe.mock.calls[0][2]).toMatchObject({ enableHighAccuracy: false, maximumAge: 0 });
      act(() => probe.mock.calls[0][0]({
        coords: {latitude: 55, longitude: 37, accuracy: 85}, timestamp: Date.now(),
      }));
      expect(screen.getByText('Низкая точность ±85 м')).toBeVisible();
      const [success, fail] = watchPositionMock.mock.calls[0];
      act(() => success({coords: {latitude: 55, longitude: 37, accuracy: 7}, timestamp: Date.now()}));
      act(() => fail({code: 3}));
      expect(screen.getByText('Точность ±7 м')).toBeVisible();
      await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
      expect(probe).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
      expect(screen.queryByText(/Широта/)).toBeNull();
    });

    it('игнорирует ответ резервного запроса после точной позиции или отключения геоданных', async () => {
      vi.useFakeTimers();
      getUserMediaMock.mockResolvedValue(createMockStream().stream);
      const probe = vi.fn();
      Object.defineProperty(navigator.geolocation, 'getCurrentPosition', { value: probe });
      await act(async () => { renderCameraScreen(); });
      const [success, fail] = watchPositionMock.mock.calls[0];
      act(() => fail({code: 2}));
      const fix = {coords: {latitude: 55, longitude: 37, accuracy: 8}, timestamp: Date.now()};
      act(() => success(fix));
      act(() => probe.mock.calls[0][0]({ ...fix, coords: { ...fix.coords, latitude: 56 } }));
      expect(screen.getByText('Широта 55.000000')).toBeVisible();
      await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
      fireEvent.click(screen.getByRole('switch', { name: 'Геоданные' }));
      act(() => probe.mock.calls[1][0]({ ...fix, timestamp: Date.now() }));
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(screen.queryByText(/Широта/)).toBeNull();
      expect(probe).toHaveBeenCalledTimes(2);
    });

    it('обновляет время, скрывает устаревшие координаты и не отправляет их без согласия на предпросмотр', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 11, 21, 23, 59, 59));
      getUserMediaMock.mockResolvedValue(createMockStream().stream);
      const request = vi.spyOn(globalThis, 'fetch');
      await act(async () => { renderCameraScreen({ addressEnabled: true }); });
      act(() => watchPositionMock.mock.calls[0][0]({
        coords: { latitude: -30.5, longitude: 0, accuracy: 10 },
        timestamp: Date.now() - 30_000,
      }));
      expect(screen.getByText(/21\.12\.2026 23:59:59 UTC/)).toBeInTheDocument();
      expect(screen.getByText('Широта -30.500000')).toBeInTheDocument();
      expect(screen.getByText('Долгота 0.000000')).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(screen.getByText(/22\.12\.2026 00:00:00 UTC/)).toBeInTheDocument();
      expect(screen.queryByText(/Широта/)).toBeNull();
      expect(screen.getByText('Координаты устарели')).toBeInTheDocument();
      expect(request).not.toHaveBeenCalled();
    });

    it('останавливает наблюдение, скрывает адрес, передаёт пустую позицию и отбрасывает запоздалый GPS', async () => {
      getUserMediaMock.mockResolvedValue(createMockStream().stream);
      const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        Response.json({ suggestions: [{ data: { city: 'Казань', street: 'Кремлёвская' } }] }),
      );
      const { container, pipeline } = renderCameraScreen({ addressEnabled: true, previewEnabled: true });
      await waitFor(() => expect(watchPositionMock).toHaveBeenCalledTimes(1));
      const video = container.querySelector('video') as HTMLVideoElement;
      setVideoMetrics(video, { readyState: 2, videoWidth: 1920, videoHeight: 1080 });
      fireEvent(video, new Event('loadeddata'));
      const toggle = screen.getByRole('switch', { name: 'Геоданные' });
      const shutter = screen.getByRole('button', { name: 'Сделать снимок' });
      expect(toggle).toBeChecked();
      const oldWatch = watchPositionMock.mock.calls[0][0];
      const snapshot = {
        coords: { latitude: 55.8, longitude: 49.1, accuracy: 8 },
        timestamp: Date.now(),
      };
      act(() => oldWatch(snapshot));
      await screen.findByText('≈ Казань, Кремлёвская');
      await act(async () => { fireEvent.click(shutter); });
      expect(pipeline.captureFromVideo).toHaveBeenLastCalledWith(
        video, expect.objectContaining(snapshot.coords),
        { previewAddress: expect.objectContaining({ displayText: 'Казань, Кремлёвская' }) },
      );
      fireEvent.click(toggle);
      expect(clearWatchMock).toHaveBeenCalledWith(77);
      expect(screen.queryByText(/Казань/)).toBeNull();
      expect(screen.queryByText(/Широта/)).toBeNull();
      await act(async () => { fireEvent.click(shutter); });
      expect(pipeline.captureFromVideo).toHaveBeenLastCalledWith(video, null, { forceNoCoords: true });
      fireEvent.click(toggle);
      expect(watchPositionMock).toHaveBeenCalledTimes(2);
      act(() => oldWatch(snapshot));
      expect(screen.getByText('Ищем координаты')).toBeInTheDocument();
      expect(request).toHaveBeenCalledTimes(1);
    });

    it('при повторном открытии камеры в той же вкладке не включает выключенный GPS', async () => {
      getUserMediaMock.mockResolvedValue(createMockStream().stream);
      const { unmount } = renderCameraScreen();
      await waitFor(() => expect(watchPositionMock).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole('switch', { name: 'Геоданные' }));
      unmount();
      getUserMediaMock.mockResolvedValue(createMockStream().stream);
      await act(async () => { renderCameraScreen(); });
      expect(screen.getByRole('switch', { name: 'Геоданные' })).not.toBeChecked();
      expect(watchPositionMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('Блокировка спуска и готовность видеопотока', () => {
    it('блокирует спуск при readyState === 1, разблокирует при readyState === 2, защищает от двойного нажатия и блокирует при track.ended', async () => {
      const { stream, track } = createMockStream();
      getUserMediaMock.mockResolvedValue(stream);

      let resolveCapture!: (value: 'accepted') => void;
      const capturePromise = new Promise<'accepted'>((resolve) => {
        resolveCapture = resolve;
      });
      const mockPipeline = createMockPipeline();
      mockPipeline.captureFromVideo.mockReturnValue(capturePromise);

      const { container } = renderCameraScreen({
        onboardingDismissed: true,
        pipeline: mockPipeline,
      });

      await waitFor(() => {
        expect(getUserMediaMock).toHaveBeenCalledTimes(1);
        expect(watchPositionMock).toHaveBeenCalledTimes(1);
      });

      const video = container.querySelector('video') as HTMLVideoElement;
      const shutter = screen.getByRole('button', { name: 'Сделать снимок' });

      // readyState === 1 (только метаданные) — спуск должен оставаться заблокированным!
      setVideoMetrics(video, { readyState: 1, videoWidth: 1920, videoHeight: 1080 });
      fireEvent(video, new Event('loadeddata'));
      expect(shutter).toBeDisabled();

      // readyState === 2 (HAVE_CURRENT_DATA) — спуск разблокирован!
      setVideoMetrics(video, { readyState: 2, videoWidth: 1920, videoHeight: 1080 });
      fireEvent(video, new Event('loadeddata'));
      await waitFor(() => {
        expect(shutter).not.toBeDisabled();
      });

      // Двойное нажатие на спуск — захват вызывается строго 1 раз.
      fireEvent.click(shutter);
      fireEvent.click(shutter);
      expect(mockPipeline.captureFromVideo).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveCapture('accepted');
        await capturePromise;
      });

      // Завершение трека (track.ended) — спуск немедленно блокируется, геолокация остановлена.
      await act(async () => {
        track.readyState = 'ended';
        track.dispatchEvent(new Event('ended'));
      });

      expect(shutter).toBeDisabled();
      expect(
        screen.getByRole('button', { name: 'Включить камеру снова' }),
      ).toBeInTheDocument();
      expect(clearWatchMock).toHaveBeenCalledWith(77);
    });
  });

  describe('Жизненный цикл: фон, pagehide, поздний getUserMedia и P2-3', () => {
    it('останавливает камеру и clearWatch при visibilitychange: hidden', async () => {
      const { stream, track } = createMockStream();
      getUserMediaMock.mockResolvedValue(stream);

      renderCameraScreen({ onboardingDismissed: true });

      await waitFor(() => {
        expect(watchPositionMock).toHaveBeenCalledTimes(1);
      });

      await act(async () => {
        setDocumentVisibility('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
      });

      expect(track.stop).toHaveBeenCalledTimes(1);
      expect(clearWatchMock).toHaveBeenCalledWith(77);
    });

    it('останавливает камеру и clearWatch при pagehide', async () => {
      const { stream, track } = createMockStream();
      getUserMediaMock.mockResolvedValue(stream);

      renderCameraScreen({ onboardingDismissed: true });

      await waitFor(() => {
        expect(watchPositionMock).toHaveBeenCalledTimes(1);
      });

      await act(async () => {
        window.dispatchEvent(new Event('pagehide'));
      });

      expect(track.stop).toHaveBeenCalledTimes(1);
      expect(clearWatchMock).toHaveBeenCalledWith(77);
    });

    it('немедленно останавливает поздний поток getUserMedia, пришедший после ухода в фон', async () => {
      let resolveStream!: (stream: MediaStream) => void;
      const delayedStreamPromise = new Promise<MediaStream>((resolve) => {
        resolveStream = resolve;
      });
      getUserMediaMock.mockReturnValue(delayedStreamPromise);

      renderCameraScreen({ onboardingDismissed: true });

      await waitFor(() => {
        expect(getUserMediaMock).toHaveBeenCalledTimes(1);
      });

      // Уходим в фон до того, как getUserMedia вернул поток.
      await act(async () => {
        setDocumentVisibility('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
      });

      const { stream: lateStream, track: lateTrack } = createMockStream();
      await act(async () => {
        resolveStream(lateStream);
        await delayedStreamPromise;
      });

      expect(lateTrack.stop).toHaveBeenCalledTimes(1);
      expect(watchPositionMock).not.toHaveBeenCalled();
    });

    it('сбрасывает pendingConfirmation при уходе в фон (P2-3)', async () => {
      const { stream, track } = createMockStream();
      getUserMediaMock.mockResolvedValue(stream);

      const mockPipeline = createMockPipeline();
      const ts = captureTimestamp(new Date('2026-12-21T09:41:08.000Z'));

      renderCameraScreen({
        onboardingDismissed: true,
        pipeline: mockPipeline,
        pipelineState: createBasePipelineState({
          pendingConfirmation: {
            id: 'pending-1',
            reason: 'low-accuracy',
            evaluation: {
              status: 'low-accuracy',
              ageMs: 2_000,
              position: {
                latitude: 55.7,
                longitude: 37.6,
                accuracy: 85,
                timestamp: ts.capturedAtEpochMs - 2_000,
                receivedAtEpochMs: ts.capturedAtEpochMs - 1_900,
              },
            },
            timestamp: ts,
            previewUrl: '',
            width: 1280,
            height: 720,
            addressEnabledAtCapture: false,
          },
        }),
      });

      expect(screen.getByText(/Низкая точность координат/i)).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Продолжить с ±85 м' }),
      ).toBeInTheDocument();

      await waitFor(() => {
        expect(watchPositionMock).toHaveBeenCalledTimes(1);
      });

      await act(async () => {
        setDocumentVisibility('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
      });

      expect(mockPipeline.cancelPendingCapture).toHaveBeenCalled();
      expect(track.stop).toHaveBeenCalledTimes(1);
      expect(clearWatchMock).toHaveBeenCalledWith(77);
    });
  });

  describe('Ошибки контекста, разрешений и сбоя хранения', () => {
    it('показывает ошибку небезопасного контекста (isSecureContext === false) и не запрашивает камеру', async () => {
      renderCameraScreen({
        onboardingDismissed: true,
        env: createBaseEnv({ isSecureContext: false }),
      });

      expect(
        await screen.findByText(/Требуется защищённое соединение HTTPS/i),
      ).toBeInTheDocument();
      expect(getUserMediaMock).not.toHaveBeenCalled();
      expect(watchPositionMock).not.toHaveBeenCalled();
      expect(
        screen.getByRole('button', { name: 'Сделать снимок' }),
      ).toBeDisabled();
    });

    it('показывает подсказку восстановления разрешений при NotAllowedError (в т.ч. для iOS standalone)', async () => {
      getUserMediaMock.mockRejectedValue(
        new DOMException('Permission denied', 'NotAllowedError'),
      );

      renderCameraScreen({
        onboardingDismissed: true,
        env: createBaseEnv({
          platform: 'ios',
          isStandalone: true,
          isSafari: true,
          isChrome: false,
        }),
      });

      expect(await screen.findByText(/Нет доступа к камере/i)).toBeInTheDocument();
      expect(
        screen.getByText(/системные «Настройки» iPhone/i),
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Повторить' }),
      ).toBeInTheDocument();
    });

    it('при сбое хранения требует явного подтверждения отказа и сохраняет кадр при отмене диалога', async () => {
      const { stream } = createMockStream();
      getUserMediaMock.mockResolvedValue(stream);

      const mockPipeline = createMockPipeline();
      renderCameraScreen({
        onboardingDismissed: true,
        pipeline: mockPipeline,
        pipelineState: createBasePipelineState({
          failure: {
            id: 'fail-1',
            stage: 'tx-b',
            errorName: 'QuotaExceededError',
            message: 'Недостаточно места в локальном хранилище.',
            isQuotaError: true,
            draftSavedInDb: true,
            finalJpegBlob: new Blob(['jpeg-bytes'], { type: 'image/jpeg' }),
            thumbnailBlob: new Blob(['thumb-bytes'], { type: 'image/jpeg' }),
            cleanBlob: new Blob(['png-bytes'], { type: 'image/png' }),
            metadata: null,
            draftRecord: null,
            fileName: 'GeoProof_20261221_094108_000.jpg',
          },
        }),
      });

      await waitFor(() => {
        expect(watchPositionMock).toHaveBeenCalledTimes(1);
      });

      expect(
        screen.getByText(/Снимок не сохранён\. Не закрывайте приложение/i),
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Экспортировать' }),
      ).toBeInTheDocument();

      // Первый клик открывает подтверждение потери единственной копии.
      fireEvent.click(
        screen.getByRole('button', { name: 'Не сохранять этот кадр' }),
      );
      expect(
        screen.getByText(/Удалить несохранённый кадр\?/i),
      ).toBeInTheDocument();

      // Отмена диалога сохраняет кадр.
      fireEvent.click(
        screen.getByRole('button', { name: 'Вернуться к снимку' }),
      );
      expect(mockPipeline.discardFailureConfirmed).not.toHaveBeenCalled();

      // Повторный клик и подтверждение вызывают discardFailureConfirmed.
      fireEvent.click(
        screen.getByRole('button', { name: 'Не сохранять этот кадр' }),
      );
      fireEvent.click(
        screen.getByRole('button', { name: 'Удалить и не сохранять' }),
      );
      expect(mockPipeline.discardFailureConfirmed).toHaveBeenCalledTimes(1);
    });
  });

  describe('Регрессии дефектов 1, 3, 4 и 6', () => {
    it('блокирует спуск и показывает статус обновления при swState.isUpdating === true (дефект 1)', async () => {
      const { stream } = createMockStream();
      getUserMediaMock.mockResolvedValue(stream);

      const { container } = renderCameraScreen({
        onboardingDismissed: true,
        swState: createBaseSwState({ isUpdating: true }),
      });

      await waitFor(() => {
        expect(watchPositionMock).toHaveBeenCalledTimes(1);
      });

      const video = container.querySelector('video') as HTMLVideoElement;
      setVideoMetrics(video, { readyState: 2, videoWidth: 1920, videoHeight: 1080 });
      fireEvent(video, new Event('loadeddata'));

      const shutter = screen.getByRole('button', { name: 'Сделать снимок' });
      expect(shutter).toBeDisabled();
      expect(
        screen.getByText('Идёт обновление приложения…'),
      ).toBeInTheDocument();
    });

    it('блокирует спуск и показывает статус обновления при pipelineState.isUpdateInProgress === true (дефект 1)', async () => {
      const { stream } = createMockStream();
      getUserMediaMock.mockResolvedValue(stream);

      const { container } = renderCameraScreen({
        onboardingDismissed: true,
        pipelineState: createBasePipelineState({ isUpdateInProgress: true }),
      });

      await waitFor(() => {
        expect(watchPositionMock).toHaveBeenCalledTimes(1);
      });

      const video = container.querySelector('video') as HTMLVideoElement;
      setVideoMetrics(video, { readyState: 2, videoWidth: 1920, videoHeight: 1080 });
      fireEvent(video, new Event('loadeddata'));

      const shutter = screen.getByRole('button', { name: 'Сделать снимок' });
      expect(shutter).toBeDisabled();
      expect(
        screen.getByText('Идёт обновление приложения…'),
      ).toBeInTheDocument();
    });

    it('блокирует спуск и показывает «Обрабатываем кадр…» при isCanvasBusy === true даже при isCapturingCanvas === false (дефект 4)', async () => {
      const { stream } = createMockStream();
      getUserMediaMock.mockResolvedValue(stream);

      const { container } = renderCameraScreen({
        onboardingDismissed: true,
        pipelineState: createBasePipelineState({
          isCapturingCanvas: false,
          isCanvasBusy: true,
        }),
      });

      await waitFor(() => {
        expect(watchPositionMock).toHaveBeenCalledTimes(1);
      });

      const video = container.querySelector('video') as HTMLVideoElement;
      setVideoMetrics(video, { readyState: 2, videoWidth: 1920, videoHeight: 1080 });
      fireEvent(video, new Event('loadeddata'));

      const shutter = screen.getByRole('button', { name: 'Сделать снимок' });
      expect(shutter).toBeDisabled();
      expect(screen.getByText('Обрабатываем кадр…')).toBeInTheDocument();
    });

    it('показывает заметную обратную связь при отказе captureFromVideo с rejected-busy (дефект 4)', async () => {
      const { stream } = createMockStream();
      getUserMediaMock.mockResolvedValue(stream);

      const mockPipeline = createMockPipeline();
      mockPipeline.captureFromVideo.mockResolvedValue('rejected-busy');

      const { container } = renderCameraScreen({
        onboardingDismissed: true,
        pipeline: mockPipeline,
      });

      await waitFor(() => {
        expect(watchPositionMock).toHaveBeenCalledTimes(1);
      });

      const video = container.querySelector('video') as HTMLVideoElement;
      setVideoMetrics(video, { readyState: 2, videoWidth: 1920, videoHeight: 1080 });
      fireEvent(video, new Event('loadeddata'));

      const shutter = screen.getByRole('button', { name: 'Сделать снимок' });
      await waitFor(() => {
        expect(shutter).not.toBeDisabled();
      });

      fireEvent.click(shutter);

      expect(
        await screen.findByText(
          'Кадр не принят: идёт обработка предыдущего снимка',
        ),
      ).toBeInTheDocument();
    });

    it('отображает ошибку сохранения настройки адреса с role="alert" и кнопкой повтора на онбординге (дефект 3)', () => {
      const onRetrySaveAddress = vi.fn();

      renderCameraScreen({
        onboardingDismissed: false,
        addressEnabled: false,
        isDaDataReady: true,
        addressSaveError:
          'Не удалось сохранить отключение адреса в базе данных.',
        onRetrySaveAddress,
      });

      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent(
        'Не удалось сохранить отключение адреса в базе данных.',
      );

      const retryBtn = screen.getByRole('button', {
        name: 'Повторить сохранение',
      });
      fireEvent.click(retryBtn);
      expect(onRetrySaveAddress).toHaveBeenCalledTimes(1);
    });

    it('размещает кнопку «Открыть камеру» в DOM до карточек информации, адреса и установки (дефект 6)', () => {
      renderCameraScreen({
        onboardingDismissed: false,
        env: createBaseEnv({ isStandalone: false }),
      });

      const openBtn = screen.getByRole('button', { name: 'Открыть камеру' });
      const infoCard = screen.getByRole('region', {
        name: 'Разрешения и хранение',
      });
      const addressCard = screen.getByRole('region', {
        name: 'Настройка определения адреса',
      });
      const installCard = screen.getByRole('region', {
        name: 'Установка на домашний экран',
      });

      expect(
        openBtn.compareDocumentPosition(infoCard) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        openBtn.compareDocumentPosition(addressCard) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        openBtn.compareDocumentPosition(installCard) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });

    it('при наличии failure показывает в статусной строке «Снимок не сохранён» и никогда не показывает «Сохраняем…» или «✓» (раунд 2 · дефект 2)', async () => {
      const { stream } = createMockStream();
      getUserMediaMock.mockResolvedValue(stream);

      const failureItem = {
        id: 'fail-status-bar-1',
        stage: 'lock' as const,
        errorName: 'SecurityError',
        message: 'Не удалось получить блокировку локального хранилища.',
        isQuotaError: false,
        draftSavedInDb: false,
        finalJpegBlob: new Blob(['jpeg-bytes'], { type: 'image/jpeg' }),
        thumbnailBlob: new Blob(['thumb-bytes'], { type: 'image/jpeg' }),
        cleanBlob: new Blob(['png-bytes'], { type: 'image/png' }),
        metadata: null,
        draftRecord: null,
        fileName: 'GeoProof_20261221_180000_000.jpg',
      };

      const { container, rerender, props } = renderCameraScreen({
        onboardingDismissed: true,
        pipelineState: createBasePipelineState({
          statusMessage: 'Сохраняем…',
          failure: failureItem,
        }),
      });

      await waitFor(() => {
        expect(watchPositionMock).toHaveBeenCalledTimes(1);
      });

      const video = container.querySelector('video') as HTMLVideoElement;
      setVideoMetrics(video, { readyState: 2, videoWidth: 1920, videoHeight: 1080 });
      fireEvent(video, new Event('loadeddata'));

      const statusBar = screen.getByRole('status');
      expect(statusBar).toHaveTextContent('Снимок не сохранён');
      expect(statusBar).not.toHaveTextContent('Сохраняем…');
      expect(statusBar).not.toHaveTextContent('✓');
      expect(screen.queryByText(/Сохраняем…/)).not.toBeInTheDocument();

      rerender(
        <CameraScreen
          {...props}
          pipelineState={createBasePipelineState({
            statusMessage: 'Сохранено в GeoProof',
            failure: failureItem,
          })}
        />,
      );

      expect(statusBar).toHaveTextContent('Снимок не сохранён');
      expect(statusBar).not.toHaveTextContent('Сохраняем…');
      expect(statusBar).not.toHaveTextContent('✓');
    });
  });
});
