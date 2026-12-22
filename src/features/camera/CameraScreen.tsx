import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { evaluatePosition } from '../../capture/position';
import { captureTimestamp } from '../../capture/time';
import { useAddressPreview } from '../../capture/address-preview';
import type { CapturePipeline } from '../../capture/pipeline';
import { CAPTURE_CONFIG } from '../../config/constants';
import {
  isVideoReadyForCapture,
  mapCameraError,
  requestCameraStream,
  stopMediaStream,
} from '../../platform/camera';
import { prepareExport, sharePreparedFiles } from '../../platform/export';
import { startPositionWatch } from '../../platform/geolocation';
import type {
  CameraErrorInfo,
  CameraStatus,
  EnvironmentInfo,
  GeoPositionSnapshot,
  LiveGeoState,
  PipelineState,
  PositionEvaluationStatus,
  ScreenId,
  SwUpdateState,
} from '../../types/geoproof';
import { Icon } from '../../app/Icon';
import styles from './CameraScreen.module.css';

export interface CameraScreenProps {
  pipeline: CapturePipeline;
  pipelineState: PipelineState;
  env: EnvironmentInfo;
  addressEnabled: boolean;
  addressSaveError?: string | null;
  isDaDataReady: boolean;
  previewEnabled?: boolean;
  onTogglePreview?: (enabled: boolean) => void;
  onboardingDismissed: boolean;
  swState: SwUpdateState;
  onToggleAddress: (enabled: boolean) => void;
  onRetrySaveAddress?: () => void;
  onDismissOnboarding: () => void;
  onPromptInstall: () => void;
  onOpenLatestPhoto: (photoId: string) => void;
  onNavigate: (screen: ScreenId) => void;
  onOpenManualIosSave: (blob: Blob, fileName: string) => void;
}

type VideoWithFrameCallback = Omit<
  HTMLVideoElement,
  'requestVideoFrameCallback' | 'cancelVideoFrameCallback'
> & {
  requestVideoFrameCallback?: (callback: () => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

const INITIAL_GEO_STATE: LiveGeoState = {
  status: 'idle',
  position: null,
  ageMs: null,
};

// Не включать геоданные заново при возвращении из галереи или настроек.
const SESSION_GEO_DISABLED = 'geoproof:geo-disabled';

function isSessionGeoEnabled(): boolean {
  try {
    return sessionStorage.getItem(SESSION_GEO_DISABLED) !== '1';
  } catch {
    return true;
  }
}

function computeLiveGeoFromSnapshot(
  position: GeoPositionSnapshot | null,
  nowMs: number,
  prev: LiveGeoState,
): LiveGeoState {
  if (!position) {
    return prev;
  }
  const evaluation = evaluatePosition(position, nowMs);
  if (evaluation.status === 'valid') {
    return {
      status: 'ready',
      position,
      ageMs: evaluation.ageMs,
    };
  }
  if (evaluation.status === 'low-accuracy') {
    return {
      status: 'low-accuracy',
      position,
      ageMs: evaluation.ageMs,
    };
  }
  return {
    status: 'stale',
    position,
    ageMs: evaluation.ageMs,
  };
}

function getPermissionRecoveryHint(env: EnvironmentInfo): string {
  if (env.platform === 'ios' && env.isStandalone) {
    return 'Откройте системные «Настройки» iPhone, разрешите доступ к камере и геолокации для веб-приложений Safari и вернитесь в GeoProof.';
  }
  if (env.platform === 'ios') {
    return 'В Safari откройте меню страницы рядом с адресной строкой → «Настройки веб-сайта» → разрешите «Камера» и «Геопозиция», затем нажмите «Повторить».';
  }
  return 'Нажмите значок настроек сайта рядом с адресной строкой браузера, разрешите «Камера» и «Местоположение», затем нажмите «Повторить».';
}

function getGeoStatusView(liveGeo: LiveGeoState): {
  icon: 'warning' | 'location' | 'pin';
  label: string;
  tone: 'ok' | 'warn' | 'error' | 'neutral';
} {
  switch (liveGeo.status) {
    case 'ready': {
      const acc = liveGeo.position ? Math.round(liveGeo.position.accuracy) : 0;
      return {
        icon: 'location',
        label: `Точность ±${acc} м`,
        tone: 'ok',
      };
    }
    case 'low-accuracy': {
      const acc = liveGeo.position ? Math.round(liveGeo.position.accuracy) : 0;
      return {
        icon: 'warning',
        label: `Низкая точность ±${acc} м`,
        tone: 'warn',
      };
    }
    case 'stale':
      return {
        icon: 'warning',
        label: 'Координаты устарели',
        tone: 'warn',
      };
    case 'denied':
      return {
        icon: 'warning',
        label: 'Доступ к геолокации запрещён',
        tone: 'error',
      };
    case 'timeout':
      return {
        icon: 'warning',
        label: 'Истекло ожидание координат',
        tone: 'warn',
      };
    case 'unavailable':
      return {
        icon: 'warning',
        label: 'Геолокация недоступна',
        tone: 'error',
      };
    case 'unsupported':
      return {
        icon: 'warning',
        label: 'Геолокация не поддерживается',
        tone: 'error',
      };
    case 'searching':
    case 'idle':
    default:
      return {
        icon: 'pin',
        label: 'Ищем координаты',
        tone: 'neutral',
      };
  }
}

function geoHelp(status: LiveGeoState['status'], env: EnvironmentInfo): string | null {
  if (status === 'denied') {
    if (env.platform === 'android') {
      return 'Разрешите геоданные для этого сайта в Chrome и для Chrome в настройках Android.';
    }
    return getPermissionRecoveryHint(env);
  }
  if (status === 'timeout' || status === 'unavailable') {
    return env.platform === 'android'
      ? 'Проверьте, включено ли местоположение на телефоне и разрешён ли доступ для Chrome.'
      : 'Проверьте, включена ли геолокация на устройстве. У окна или на улице сигнал может быть лучше.';
  }
  return null;
}

function getNoPositionReasonText(status: PositionEvaluationStatus): string {
  switch (status) {
    case 'stale':
      return 'Последняя полученная позиция старше 30 секунд и не может быть записана в снимок.';
    case 'future':
      return 'Метка времени геолокации опережает часы устройства и отклонена.';
    case 'invalid':
      return 'Получены некорректные данные координат.';
    case 'missing':
    default:
      return 'Свежие координаты ещё не получены.';
  }
}

export function CameraScreen({
  pipeline,
  pipelineState,
  env,
  addressEnabled,
  addressSaveError = null,
  isDaDataReady,
  previewEnabled = false,
  onTogglePreview,
  onboardingDismissed,
  swState,
  onToggleAddress,
  onRetrySaveAddress,
  onDismissOnboarding,
  onPromptInstall,
  onOpenLatestPhoto,
  onNavigate,
  onOpenManualIosSave,
}: CameraScreenProps) {
  const [cameraStatus, setCameraStatus] = useState<CameraStatus>('idle');
  const [cameraError, setCameraError] = useState<CameraErrorInfo | null>(null);
  const [videoReady, setVideoReady] = useState(false);
  const [orientationPaused, setOrientationPaused] = useState(false);
  const [liveGeo, setLiveGeo] = useState<LiveGeoState>(INITIAL_GEO_STATE);
  const [stampTime, setStampTime] = useState(() => captureTimestamp().formattedStampTime);
  const [geoEnabled, setGeoEnabled] = useState(isSessionGeoEnabled);
  const geoEnabledRef = useRef(geoEnabled);
  const watchGeneration = useRef(0);
  const livePosition = geoEnabled && (liveGeo.status === 'ready' || liveGeo.status === 'low-accuracy')
    ? liveGeo.position
    : null;
  const showAddress = geoEnabled && addressEnabled && previewEnabled && isDaDataReady;
  const preview = useAddressPreview(showAddress, livePosition, pipeline);
  const [isSubmittingCapture, setIsSubmittingCapture] = useState(false);
  const [captureFeedback, setCaptureFeedback] = useState<string | null>(null);
  const [flashVisible, setFlashVisible] = useState(false);
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const [exportFeedback, setExportFeedback] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const shutterButtonRef = useRef<HTMLButtonElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const stopWatchRef = useRef<(() => void) | null>(null);
  const sessionIdRef = useRef(0);
  const unmountedRef = useRef(false);
  const wasActiveBeforeHideRef = useRef(false);
  const captureClickGuardRef = useRef(false);
  const trackCleanupRef = useRef<(() => void) | null>(null);
  const orientationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const frameCallbackIdRef = useRef<number | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const captureFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevModalOpenRef = useRef(false);

  const pipelineRef = useRef(pipeline);
  pipelineRef.current = pipeline;
  const envRef = useRef(env);
  envRef.current = env;
  const onboardingDismissedRef = useRef(onboardingDismissed);
  onboardingDismissedRef.current = onboardingDismissed;
  const cameraStatusRef = useRef(cameraStatus);
  cameraStatusRef.current = cameraStatus;

  const clearOrientationWaiters = useCallback(() => {
    if (orientationTimerRef.current !== null) {
      clearTimeout(orientationTimerRef.current);
      orientationTimerRef.current = null;
    }
    const video = videoRef.current as VideoWithFrameCallback | null;
    if (
      frameCallbackIdRef.current !== null &&
      video &&
      typeof video.cancelVideoFrameCallback === 'function'
    ) {
      try {
        video.cancelVideoFrameCallback(frameCallbackIdRef.current);
      } catch {
        // Игнорируем ошибку отмены уже завершённого frame callback.
      }
    }
    frameCallbackIdRef.current = null;
  }, []);

  const stopGeolocation = useCallback(() => {
    watchGeneration.current += 1;
    stopWatchRef.current?.();
    stopWatchRef.current = null;
    setLiveGeo(INITIAL_GEO_STATE);
  }, []);

  const startGeolocation = useCallback((expectedSessionId: number) => {
    stopGeolocation();
    if (!geoEnabledRef.current) {
      return;
    }
    const generation = watchGeneration.current;
    const isCurrent = () =>
      !unmountedRef.current &&
      sessionIdRef.current === expectedSessionId &&
      watchGeneration.current === generation;

    setLiveGeo({
      status: 'searching',
      position: null,
      ageMs: null,
    });

    const stop = startPositionWatch(
      (snapshot: GeoPositionSnapshot) => {
        if (!isCurrent()) {
          return;
        }
        setLiveGeo((prev) =>
          computeLiveGeoFromSnapshot(snapshot, Date.now(), prev),
        );
      },
      (errStatus, code) => {
        if (!isCurrent()) {
          return;
        }
        setLiveGeo({
          status: errStatus,
          position: null,
          ageMs: null,
          errorCode: code,
        });
      },
    );

    if (isCurrent()) {
      stopWatchRef.current = stop;
    } else {
      stop();
    }
  }, [stopGeolocation]);

  const toggleGeolocation = (enabled: boolean) => {
    geoEnabledRef.current = enabled;
    setGeoEnabled(enabled);
    if (enabled && streamRef.current) {
      startGeolocation(sessionIdRef.current);
    } else {
      stopGeolocation();
    }
    try {
      if (enabled) {
        sessionStorage.removeItem(SESSION_GEO_DISABLED);
      } else {
        sessionStorage.setItem(SESSION_GEO_DISABLED, '1');
      }
    } catch {
      // При недоступном хранилище выбор действует до закрытия экрана камеры.
    }
  };

  const stopCameraAndGeo = useCallback(
    (options?: { keepError?: boolean; resetStatusToIdle?: boolean }) => {
      sessionIdRef.current += 1;
      clearOrientationWaiters();

      if (trackCleanupRef.current) {
        trackCleanupRef.current();
        trackCleanupRef.current = null;
      }

      if (streamRef.current) {
        stopMediaStream(streamRef.current);
        streamRef.current = null;
      }

      const video = videoRef.current;
      if (video && 'srcObject' in video) {
        try {
          video.srcObject = null;
        } catch {
          // Игнорируем ошибку очистки srcObject.
        }
      }

      stopGeolocation();
      setVideoReady(false);
      setOrientationPaused(false);

      if (options?.resetStatusToIdle) {
        setCameraStatus('idle');
      }
      if (!options?.keepError) {
        setCameraError(null);
      }
    },
    [clearOrientationWaiters, stopGeolocation],
  );

  const checkVideoReadiness = useCallback(() => {
    if (unmountedRef.current) {
      return;
    }
    const video = videoRef.current;
    const stream = streamRef.current;
    if (!video || !stream) {
      return;
    }

    const tracks = stream.getVideoTracks();
    if (tracks.length === 0 || tracks.every((t) => t.readyState === 'ended')) {
      setVideoReady(false);
      setCameraStatus('track-ended');
      return;
    }
    if (tracks.every((t) => t.muted)) {
      setVideoReady(false);
      setCameraStatus('track-muted');
      return;
    }

    if (isVideoReadyForCapture(video, stream)) {
      setVideoReady(true);
      setOrientationPaused(false);
      setCameraStatus('ready');
    } else {
      setVideoReady(false);
    }
  }, []);

  const scheduleFrameSettleCheck = useCallback(() => {
    clearOrientationWaiters();
    const mySessionId = sessionIdRef.current;
    const video = videoRef.current as VideoWithFrameCallback | null;

    const verify = (): void => {
      if (unmountedRef.current || sessionIdRef.current !== mySessionId) {
        return;
      }
      checkVideoReadiness();
    };

    if (video && typeof video.requestVideoFrameCallback === 'function') {
      frameCallbackIdRef.current = video.requestVideoFrameCallback(() => {
        frameCallbackIdRef.current = null;
        verify();
      });
    }

    // Таймаут только запускает повторную проверку готовности кадра, но сам спуск не разрешает.
    orientationTimerRef.current = setTimeout(() => {
      orientationTimerRef.current = null;
      verify();
    }, CAPTURE_CONFIG.ORIENTATION_SETTLE_TIMEOUT_MS);
  }, [checkVideoReadiness, clearOrientationWaiters]);

  const startCamera = useCallback(async () => {
    if (unmountedRef.current) {
      return;
    }

    if (!envRef.current.isSecureContext) {
      stopCameraAndGeo({ keepError: true });
      setCameraStatus('error');
      setCameraError({
        kind: 'insecure-context',
        message:
          'Камера работает только по защищённому соединению HTTPS. Откройте GeoProof по HTTPS-адресу.',
      });
      return;
    }

    stopCameraAndGeo();
    const mySessionId = sessionIdRef.current;
    setStampTime(captureTimestamp().formattedStampTime);
    setCameraStatus('starting');
    setCameraError(null);

    let stream: MediaStream;
    try {
      stream = await requestCameraStream();
    } catch (err: unknown) {
      if (unmountedRef.current || sessionIdRef.current !== mySessionId) {
        return;
      }
      setCameraStatus('error');
      setCameraError(mapCameraError(err));
      return;
    }

    // Если пользователь ушёл в фон или размонтировал экран, пока getUserMedia решался —
    // немедленно останавливаем поздний поток!
    if (unmountedRef.current || sessionIdRef.current !== mySessionId) {
      stopMediaStream(stream);
      return;
    }

    streamRef.current = stream;

    const video = videoRef.current;
    if (video) {
      video.srcObject = stream;
      if (typeof video.play === 'function') {
        try {
          const playResult = video.play();
          if (playResult && typeof playResult.then === 'function') {
            await playResult.catch(() => undefined);
          }
        } catch {
          // Игнорируем ошибку автовоспроизведения; готовность проверяется по readyState.
        }
      }
    }

    if (unmountedRef.current || sessionIdRef.current !== mySessionId) {
      stopMediaStream(stream);
      streamRef.current = null;
      return;
    }

    // Подписываемся на события видеотреков: ended / mute / unmute.
    const videoTracks = stream.getVideoTracks();
    const cleanups: Array<() => void> = [];

    for (const track of videoTracks) {
      const handleEnded = (): void => {
        if (unmountedRef.current || sessionIdRef.current !== mySessionId) {
          return;
        }
        stopGeolocation();
        setVideoReady(false);
        setOrientationPaused(false);
        setCameraStatus('track-ended');
      };

      const handleMute = (): void => {
        if (unmountedRef.current || sessionIdRef.current !== mySessionId) {
          return;
        }
        setVideoReady(false);
        setCameraStatus('track-muted');
      };

      const handleUnmute = (): void => {
        if (unmountedRef.current || sessionIdRef.current !== mySessionId) {
          return;
        }
        scheduleFrameSettleCheck();
      };

      if (typeof track.addEventListener === 'function') {
        track.addEventListener('ended', handleEnded);
        track.addEventListener('mute', handleMute);
        track.addEventListener('unmute', handleUnmute);
        cleanups.push(() => {
          track.removeEventListener('ended', handleEnded);
          track.removeEventListener('mute', handleMute);
          track.removeEventListener('unmute', handleUnmute);
        });
      }

      const prevOnEnded = track.onended;
      const prevOnMute = track.onmute;
      const prevOnUnmute = track.onunmute;
      track.onended = handleEnded;
      track.onmute = handleMute;
      track.onunmute = handleUnmute;
      cleanups.push(() => {
        if (track.onended === handleEnded) {
          track.onended = prevOnEnded;
        }
        if (track.onmute === handleMute) {
          track.onmute = prevOnMute;
        }
        if (track.onunmute === handleUnmute) {
          track.onunmute = prevOnUnmute;
        }
      });
    }

    trackCleanupRef.current = () => {
      for (const fn of cleanups) {
        fn();
      }
    };

    // Запускаем геолокацию строго только при активной камере.
    startGeolocation(mySessionId);

    // Проверяем, не готов ли видеокадр уже сейчас.
    checkVideoReadiness();
  }, [
    checkVideoReadiness,
    scheduleFrameSettleCheck,
    startGeolocation,
    stopCameraAndGeo,
    stopGeolocation,
  ]);

  // Автозапуск камеры при активном экране видоискателя и остановка при размонтировании.
  useEffect(() => {
    unmountedRef.current = false;

    if (onboardingDismissed) {
      void startCamera();
    } else {
      stopCameraAndGeo({ resetStatusToIdle: true });
    }

    return () => {
      unmountedRef.current = true;
      if (flashTimerRef.current !== null) {
        clearTimeout(flashTimerRef.current);
        flashTimerRef.current = null;
      }
      if (captureFeedbackTimerRef.current !== null) {
        clearTimeout(captureFeedbackTimerRef.current);
        captureFeedbackTimerRef.current = null;
      }
      pipelineRef.current.cancelPendingCapture();
      stopCameraAndGeo({ resetStatusToIdle: true });
    };
  }, [onboardingDismissed, env.isSecureContext, startCamera, stopCameraAndGeo]);

  // Часы видоискателя и возраст позиции. Снимок получает своё время точно при спуске.
  useEffect(() => {
    if (!onboardingDismissed) {
      return;
    }
    const timer = setInterval(() => {
      setStampTime(captureTimestamp().formattedStampTime);
      setLiveGeo((prev) => {
        if (!prev.position) {
          return prev;
        }
        return computeLiveGeoFromSnapshot(prev.position, Date.now(), prev);
      });
    }, 1000);

    return () => {
      clearInterval(timer);
    };
  }, [onboardingDismissed]);

  // Жизненный цикл вкладки: visibilitychange / pagehide / pageshow.
  useEffect(() => {
    const handleHide = (): void => {
      const hadActiveCamera =
        onboardingDismissedRef.current &&
        (streamRef.current !== null || cameraStatusRef.current === 'starting');
      if (hadActiveCamera) {
        wasActiveBeforeHideRef.current = true;
      }
      pipelineRef.current.cancelPendingCapture();
      stopCameraAndGeo({ resetStatusToIdle: true });
    };

    const handleVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') {
        handleHide();
      } else if (
        document.visibilityState === 'visible' &&
        onboardingDismissedRef.current &&
        wasActiveBeforeHideRef.current &&
        streamRef.current === null
      ) {
        wasActiveBeforeHideRef.current = false;
        void startCamera();
      }
    };

    const handlePageHide = (): void => {
      handleHide();
    };

    const handlePageShow = (): void => {
      if (
        onboardingDismissedRef.current &&
        wasActiveBeforeHideRef.current &&
        streamRef.current === null &&
        document.visibilityState !== 'hidden'
      ) {
        wasActiveBeforeHideRef.current = false;
        void startCamera();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', handlePageShow);
    };
  }, [startCamera, stopCameraAndGeo]);

  // Реакция на смену ориентации экрана.
  useEffect(() => {
    if (!onboardingDismissed) {
      return;
    }

    const handleOrientation = (): void => {
      if (!streamRef.current) {
        return;
      }
      setOrientationPaused(true);
      setCameraStatus('paused-orientation');
      scheduleFrameSettleCheck();
    };

    window.addEventListener('orientationchange', handleOrientation);
    const orientationObj =
      typeof screen !== 'undefined' ? screen.orientation : undefined;
    if (orientationObj && typeof orientationObj.addEventListener === 'function') {
      orientationObj.addEventListener('change', handleOrientation);
    }

    return () => {
      window.removeEventListener('orientationchange', handleOrientation);
      if (
        orientationObj &&
        typeof orientationObj.removeEventListener === 'function'
      ) {
        orientationObj.removeEventListener('change', handleOrientation);
      }
    };
  }, [onboardingDismissed, scheduleFrameSettleCheck]);

  // Object URL для последней сохранённой миниатюры с корректным revokeObjectURL.
  const latestThumbBlob = pipelineState.lastSavedPhoto?.thumbnailBlob ?? null;
  useEffect(() => {
    if (!latestThumbBlob || typeof URL.createObjectURL !== 'function') {
      setThumbUrl(null);
      return;
    }
    const url = URL.createObjectURL(latestThumbBlob);
    setThumbUrl(url);
    return () => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Игнорируем ошибку освобождения URL.
      }
    };
  }, [latestThumbBlob]);

  // Сброс локальных диалогов отказа/экспорта при смене или очистке failure.
  const failureId = pipelineState.failure?.id ?? null;
  useEffect(() => {
    setConfirmDiscardOpen(false);
    setExportFeedback(null);
  }, [failureId]);

  // Возврат фокуса на кнопку спуска после закрытия модальных диалогов.
  const isModalOpen =
    pipelineState.pendingConfirmation !== null || pipelineState.failure !== null;
  useEffect(() => {
    if (prevModalOpenRef.current && !isModalOpen) {
      shutterButtonRef.current?.focus();
    }
    prevModalOpenRef.current = isModalOpen;
  }, [isModalOpen]);

  // Поддержка Escape для отмены диалога подтверждения (но не для failure!).
  useEffect(() => {
    if (!pipelineState.pendingConfirmation) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        pipelineRef.current.cancelPendingCapture();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [pipelineState.pendingConfirmation]);

  // Предподготовка файла экспорта до нажатия «Экспортировать» (сохраняет user activation).
  const failure = pipelineState.failure;
  const preparedFailureExport = useMemo(() => {
    if (!failure?.finalJpegBlob) {
      return null;
    }
    return prepareExport([
      {
        blob: failure.finalJpegBlob,
        fileName: failure.fileName,
      },
    ]);
  }, [failure?.finalJpegBlob, failure?.fileName]);

  const showCaptureFeedback = useCallback((message: string | null) => {
    if (captureFeedbackTimerRef.current !== null) {
      clearTimeout(captureFeedbackTimerRef.current);
      captureFeedbackTimerRef.current = null;
    }
    setCaptureFeedback(message);
    if (message !== null) {
      captureFeedbackTimerRef.current = setTimeout(() => {
        captureFeedbackTimerRef.current = null;
        if (!unmountedRef.current) {
          setCaptureFeedback(null);
        }
      }, 2_500);
    }
  }, []);

  const triggerShutterFlash = useCallback(() => {
    setFlashVisible(true);
    if (flashTimerRef.current !== null) {
      clearTimeout(flashTimerRef.current);
    }
    flashTimerRef.current = setTimeout(() => {
      flashTimerRef.current = null;
      setFlashVisible(false);
    }, 150);
  }, []);

  const isUpdatingApp = swState.isUpdating || pipelineState.isUpdateInProgress;

  const canCapture =
    cameraStatus === 'ready' &&
    videoReady &&
    !orientationPaused &&
    !pipelineState.isCapturingCanvas &&
    !pipelineState.isCanvasBusy &&
    !isUpdatingApp &&
    pipelineState.queueCount < pipelineState.maxQueueSize &&
    pipelineState.pendingConfirmation === null &&
    pipelineState.failure === null &&
    !pipelineState.dbBlocked &&
    !pipelineState.dbVersionChanged &&
    !isSubmittingCapture;

  const executeCapture = useCallback(
    async () => {
      if (captureClickGuardRef.current) {
        showCaptureFeedback(
          'Кадр не принят: идёт обработка предыдущего снимка',
        );
        return;
      }
      if (swState.isUpdating || pipelineState.isUpdateInProgress) {
        showCaptureFeedback('Кадр не принят: идёт обновление приложения');
        return;
      }
      const video = videoRef.current;
      const stream = streamRef.current;
      if (
        !video ||
        !stream ||
        cameraStatus !== 'ready' ||
        orientationPaused ||
        !isVideoReadyForCapture(video, stream)
      ) {
        showCaptureFeedback('Кадр не принят: камера ещё не готова');
        return;
      }

      captureClickGuardRef.current = true;
      setIsSubmittingCapture(true);
      try {
        const outcome = await pipeline.captureFromVideo(
          video,
          geoEnabled ? liveGeo.position : null,
          !geoEnabled
            ? { forceNoCoords: true }
            : showAddress
              ? { previewAddress: preview.address }
              : undefined,
        );
        if (outcome === 'accepted') {
          showCaptureFeedback(null);
          triggerShutterFlash();
        } else if (outcome === 'needs-confirmation') {
          showCaptureFeedback(null);
        } else if (outcome === 'rejected-busy') {
          showCaptureFeedback(
            'Кадр не принят: идёт обработка предыдущего снимка',
          );
        } else if (outcome === 'rejected-not-ready') {
          showCaptureFeedback('Кадр не принят: камера ещё не готова');
        }
      } finally {
        captureClickGuardRef.current = false;
        if (!unmountedRef.current) {
          setIsSubmittingCapture(false);
        }
      }
    },
    [
      cameraStatus,
      geoEnabled,
      liveGeo.position,
      orientationPaused,
      pipeline,
      pipelineState.isUpdateInProgress,
      preview.address,
      showAddress,
      showCaptureFeedback,
      swState.isUpdating,
      triggerShutterFlash,
    ],
  );

  const handleRetryGeolocation = useCallback(() => {
    if (streamRef.current) {
      startGeolocation(sessionIdRef.current);
    }
  }, [startGeolocation]);

  const handleVideoResize = useCallback(() => {
    if (!streamRef.current) {
      return;
    }
    setOrientationPaused(true);
    setCameraStatus('paused-orientation');
    scheduleFrameSettleCheck();
  }, [scheduleFrameSettleCheck]);

  const handleFailureExport = useCallback(() => {
    if (!preparedFailureExport) {
      return;
    }
    setExportFeedback(null);
    // Вызываем sharePreparedFiles синхронно из клика без предшествующего await.
    void sharePreparedFiles(preparedFailureExport, env).then((outcome) => {
      if (unmountedRef.current) {
        return;
      }
      switch (outcome.status) {
        case 'manual-ios':
          onOpenManualIosSave(outcome.blob, outcome.fileName);
          break;
        case 'shared':
          setExportFeedback(
            'Системное меню закрыто. Убедитесь, что файл сохранился, прежде чем отказываться от кадра.',
          );
          break;
        case 'downloaded':
          setExportFeedback(
            'Загрузка файла запущена. Копия в памяти сохранена до вашего решения.',
          );
          break;
        case 'cancelled':
          setExportFeedback(null);
          break;
        case 'fallback-per-file':
          setExportFeedback(outcome.reason);
          break;
        case 'error':
          setExportFeedback(outcome.message);
          break;
      }
    });
  }, [env, onOpenManualIosSave, preparedFailureExport]);

  // ===== РЕНДЕР ПЕРВОГО ЭКРАНА (ОНБОРДИНГ) =====
  if (!onboardingDismissed) {
    return (
      <main className={styles.onboardingContainer} aria-label="Первый вход в GeoProof">
        <div className={styles.onboardingInner}>
          <header className={styles.onboardingHeader}>
            <img className={styles.logo} src="/favicon.svg" alt="" width="90" height="90" />
            <h1 className={styles.brandTitle}>GeoProof</h1>
            <p className={styles.brandSubtitle}>
              Дата и время на каждом фото<br />Координаты и адрес по выбору
            </p>
          </header>

          {env.isInAppBrowser && (
            <section
              className={styles.warningCard}
              role="alert"
              aria-label="Предупреждение о встроенном браузере"
            >
              <h2 className={styles.warningTitle}>
                {`Открыто во встроенном браузере${
                  env.inAppBrowserName ? ` (${env.inAppBrowserName})` : ''
                }`}
              </h2>
              <p className={styles.warningText}>
                Встроенные браузеры ограничивают доступ к камере, установке и локальному
                хранилищу. Откройте ссылку GeoProof в Chrome или Safari.
              </p>
            </section>
          )}

          <button
            type="button"
            className={styles.primaryButton}
            onClick={onDismissOnboarding}
          >
            <Icon name="camera" size={23} />
            Открыть камеру
          </button>

          <section className={styles.card} aria-label="Разрешения и хранение">
            <ul className={styles.infoList}>
              <li>
                <span className={styles.iconTile}><Icon name="location" size={19} /></span>
                <div>
                  <strong>Геопозиция</strong>
                  Только пока открыта камера. Выключите «Геоданные», чтобы снимать без координат и адреса.
                </div>
              </li>
              <li>
                <span className={styles.iconTile}><Icon name="lock" size={20} /></span>
                <div>
                  <strong>Снимки на устройстве</strong>
                  Фото остаются в GeoProof. Для отправки откройте снимок и нажмите «Поделиться».
                </div>
              </li>
            </ul>
          </section>

          {!env.isStandalone && (
            <section className={styles.card} aria-label="Установка на домашний экран">
              <details className={styles.installGuide}>
                <summary>
                  <Icon name="add" /> Установите на главный экран <Icon name="arrow" size={17} />
                </summary>
                <div className={styles.installBlock}>
                  <p><strong>iPhone</strong> · В Safari нажмите «Поделиться» → «На экран Домой».
                    Включите «Открывать как веб-приложение», если есть, и нажмите «Добавить».</p>
                  <p><strong>Android</strong> · В Chrome откройте меню ⋮ → «Установить и создать ярлык» → «Установить».
                    Обычный ярлык может открыть вкладку.</p>
                  <p>Safari может очистить данные вкладки после 7 дней без использования.
                    Выгружайте важные снимки заранее.</p>
                </div>
              </details>
              <p className={styles.switchHint}>
                Откройте с иконки до первой съёмки.
                {env.platform === 'ios' && ' В Safari и в приложении разные галереи.'}
              </p>
              {swState.canPromptInstall && (
                <button
                  type="button"
                  className={styles.secondaryButton}
                  onClick={onPromptInstall}
                >
                  Установить GeoProof
                </button>
              )}
            </section>
          )}

          <section className={styles.card} aria-label="Настройка определения адреса">
            <label
              className={`${styles.switchRow} ${
                !isDaDataReady ? styles.switchRowDisabled : ''
              }`}
            >
              <span>Определять адрес</span>
              <input
                type="checkbox"
                role="switch"
                data-switch=""
                checked={addressEnabled && isDaDataReady}
                disabled={!isDaDataReady}
                aria-checked={addressEnabled && isDaDataReady}
                onChange={(event) => onToggleAddress(event.target.checked)}
              />
            </label>
            {isDaDataReady ? (
              <p className={styles.switchHint}>
                После спуска сервер GeoProof передаст координаты в DaData для поиска адреса в России.
                Сервер видит ваш IP-адрес. Фото остаётся на устройстве.
              </p>
            ) : (
              <p className={styles.switchHint}>
                Сервис DaData недоступен. Координаты и точность работают без него.
              </p>
            )}
            {isDaDataReady && addressEnabled && onTogglePreview && (
              <>
                <label className={styles.switchRow}>
                  <span>Адрес до съёмки</span>
                  <input
                    type="checkbox"
                    role="switch"
                    data-switch=""
                    checked={previewEnabled}
                    onChange={(event) => onTogglePreview(event.target.checked)}
                  />
                </label>
                <p className={styles.switchHint}>
                  Пока камера открыта, координаты поступают на сервер GeoProof и в DaData
                  ещё до спуска. При перемещении адрес обновляется.
                </p>
              </>
            )}
            {addressSaveError && (
              <div className={styles.warningCard} role="alert">
                <p className={styles.warningText}>{addressSaveError}</p>
                {onRetrySaveAddress && (
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    onClick={onRetrySaveAddress}
                  >
                    Повторить сохранение
                  </button>
                )}
              </div>
            )}
          </section>
        </div>
      </main>
    );
  }

  // ===== РЕНДЕР ЭКРАНА ВИДОИСКАТЕЛЯ =====
  const geoView = getGeoStatusView(liveGeo);
  const geoBadgeToneClass =
    geoView.tone === 'ok'
      ? styles.statusBadgeOk
      : geoView.tone === 'warn'
        ? styles.statusBadgeWarn
        : geoView.tone === 'error'
          ? styles.statusBadgeError
          : '';

  const locationHint = geoEnabled ? geoHelp(liveGeo.status, env) : null;
  const canRetryGeolocation = geoEnabled && !livePosition &&
    liveGeo.status !== 'searching' && liveGeo.status !== 'idle';

  const queueFull = pipelineState.queueCount >= pipelineState.maxQueueSize;
  const hasFailure = pipelineState.failure !== null;
  const saveStatusText = hasFailure
    ? null
    : pipelineState.queueCount > 0
      ? `Сохраняем… (${pipelineState.queueCount}/${pipelineState.maxQueueSize})`
      : pipelineState.isRecovering
        ? 'Восстанавливаем незавершённые снимки…'
        : pipelineState.statusMessage;
  const saveStatusIcon =
    saveStatusText === 'Сохранено в GeoProof'
      ? 'check'
      : pipelineState.queueCount > 0 ||
          pipelineState.isRecovering ||
          Boolean(saveStatusText?.startsWith('Сохраняем'))
        ? 'clock'
        : 'warning';

  const pending = pipelineState.pendingConfirmation;

  return (
    <main className={styles.screen} aria-label="Камера GeoProof">
      <div className={styles.viewportArea}>
        <video
          ref={videoRef}
          className={`${styles.video} ${
            cameraStatus === 'error' || cameraStatus === 'track-ended'
              ? styles.videoHidden
              : ''
          }`}
          playsInline
          muted
          autoPlay
          onLoadedData={checkVideoReadiness}
          onCanPlay={checkVideoReadiness}
          onPlaying={checkVideoReadiness}
          onResize={handleVideoResize}
          onPause={checkVideoReadiness}
          onEnded={() => setCameraStatus('track-ended')}
        />

        {flashVisible && <div className={styles.shutterFlash} aria-hidden="true" />}

        {/* Часы и координаты без aria-live, чтобы не озвучивать каждую секунду. */}
        <div className={styles.topOverlay}>
          <section className={styles.liveStamp} aria-label="Данные съёмки">
            <div className={styles.stampText}>
              <span className={styles.stampTime}>{stampTime}</span>
              {showAddress && livePosition && (
                <span className={styles.stampAddress}>
                  {preview.address
                    ? `≈ ${preview.address.displayText}`
                    : preview.status === 'unavailable'
                      ? 'Адрес недоступен'
                      : 'Ищем адрес…'}
                </span>
              )}
              {livePosition && (
                <div className={styles.stampCoords}>
                  <span>Широта {livePosition.latitude.toFixed(6)}</span>
                  <span>Долгота {livePosition.longitude.toFixed(6)}</span>
                </div>
              )}
              {geoEnabled && (
                <div className={`${styles.accuracy} ${geoBadgeToneClass}`}>
                  <Icon name={geoView.icon} size={14} />
                  <span>{geoView.label}</span>
                </div>
              )}
              {locationHint && <span role="status" className={styles.locationHint}>{locationHint}</span>}
            </div>
            <label className={styles.geoSwitch}>
              <input
                type="checkbox"
                role="switch"
                data-switch=""
                checked={geoEnabled}
                disabled={isModalOpen}
                onChange={(event) => toggleGeolocation(event.target.checked)}
              />
              Геоданные
            </label>
          </section>
        </div>

        <div className={styles.notices}>
          <div className={styles.statusRow}>
            {canRetryGeolocation && cameraStatus === 'ready' && !isModalOpen && (
              <button
                type="button"
                className={styles.compactActionButton}
                onClick={handleRetryGeolocation}
              >
                Повторить поиск
              </button>
            )}

            {!env.isOnline && (
              <div
                className={`${styles.statusBadge} ${styles.statusBadgeOffline}`}
                aria-label="Режим офлайн"
              >
                <span aria-hidden="true">⊘</span>
                <span>Офлайн</span>
              </div>
            )}

            {/* Статус сохранения и очереди с вежливым озвучиванием */}
            <div role="status" aria-live="polite" className={styles.statusRow}>
              {isUpdatingApp && (
                <div className={`${styles.statusBadge} ${styles.statusBadgeWarn}`}>
                  <Icon name="clock" size={16} />
                  <span>Идёт обновление приложения…</span>
                </div>
              )}
              {pipelineState.isCanvasBusy && !pipelineState.isCapturingCanvas && (
                <div className={styles.statusBadge}>
                  <Icon name="clock" size={16} />
                  <span>Обрабатываем кадр…</span>
                </div>
              )}
              {hasFailure && (
                <div
                  className={`${styles.statusBadge} ${styles.statusBadgeError}`}
                >
                  <span aria-hidden="true">✕</span>
                  <span>Снимок не сохранён</span>
                </div>
              )}
              {saveStatusText && (
                <div className={styles.statusBadge}>
                  <Icon name={saveStatusIcon} size={16} />
                  <span>{saveStatusText}</span>
                </div>
              )}
              {queueFull && (
                <div className={`${styles.statusBadge} ${styles.statusBadgeWarn}`}>
                  <Icon name="warning" size={16} />
                  <span>Очередь заполнена — подождите</span>
                </div>
              )}
              {captureFeedback && (
                <div className={`${styles.statusBadge} ${styles.statusBadgeWarn}`}>
                  <Icon name="warning" size={16} />
                  <span>{captureFeedback}</span>
                </div>
              )}
            </div>
          </div>

          {pipelineState.dbUnavailable && (
            <div className={styles.bannerNotice} role="alert">
              История недоступна. Сохраняйте каждый снимок отдельно.
            </div>
          )}

          {pipelineState.dbBlocked && (
            <div className={styles.bannerNotice} role="alert">
              Обновление базы данных ожидает закрытия другой вкладки GeoProof.
            </div>
          )}

          {pipelineState.dbVersionChanged && (
            <div className={styles.bannerNotice} role="alert">
              База данных обновлена в другой вкладке. Перезагрузите GeoProof после
              завершения сохранения.
            </div>
          )}

          {pipelineState.unreadableDraftIds.length > 0 && (
            <div className={styles.bannerNotice} role="status">
              {`Не удалось восстановить повреждённый черновик (${pipelineState.unreadableDraftIds.length}). Остальные снимки работают как обычно.`}
            </div>
          )}
        </div>

        {/* Оверлей состояний камеры (запуск, пауза, ошибка, завершение трека) */}
        {(cameraStatus === 'starting' ||
          cameraStatus === 'paused-orientation' ||
          cameraStatus === 'track-muted' ||
          cameraStatus === 'track-ended' ||
          cameraStatus === 'error') && (
          <div className={styles.cameraStateOverlay}>
            <div className={styles.cameraStateBox} role="status">
              {cameraStatus === 'starting' && (
                <>
                  <h2 className={styles.cameraStateTitle}>Подключаем камеру</h2>
                  <p className={styles.cameraStateMessage}>
                    Ожидаем готовность видеопотока и первого кадра…
                  </p>
                </>
              )}

              {cameraStatus === 'paused-orientation' && (
                <>
                  <h2 className={styles.cameraStateTitle}>Обновляем ориентацию кадра</h2>
                  <p className={styles.cameraStateMessage}>
                    Подождите секунду, пока камера подстроит размеры изображения.
                  </p>
                </>
              )}

              {cameraStatus === 'track-muted' && (
                <>
                  <h2 className={styles.cameraStateTitle}>Видеопоток приостановлен</h2>
                  <p className={styles.cameraStateMessage}>
                    Ожидаем возобновления потока камеры. Вы также можете включить её
                    заново.
                  </p>
                  <button
                    type="button"
                    className={styles.primaryButton}
                    onClick={() => void startCamera()}
                  >
                    Включить камеру снова
                  </button>
                </>
              )}

              {cameraStatus === 'track-ended' && (
                <>
                  <h2 className={styles.cameraStateTitle}>Камера остановлена</h2>
                  <p className={styles.cameraStateMessage}>
                    Видеопоток был завершён системой или другим приложением.
                  </p>
                  <button
                    type="button"
                    className={styles.primaryButton}
                    onClick={() => void startCamera()}
                  >
                    Включить камеру снова
                  </button>
                </>
              )}

              {cameraStatus === 'error' && cameraError && (
                <>
                  <h2 className={styles.cameraStateTitle}>
                    {cameraError.kind === 'insecure-context'
                      ? 'Требуется защищённое соединение HTTPS'
                      : cameraError.kind === 'permission-denied'
                        ? 'Нет доступа к камере'
                        : cameraError.kind === 'device-busy'
                          ? 'Камера занята'
                          : cameraError.kind === 'not-found'
                            ? 'Камера не найдена'
                            : 'Не удалось включить камеру'}
                  </h2>
                  <p className={styles.cameraStateMessage}>{cameraError.message}</p>

                  {cameraError.kind === 'permission-denied' && (
                    <p className={styles.cameraStateHint}>
                      {getPermissionRecoveryHint(env)}
                    </p>
                  )}

                  {cameraError.kind !== 'insecure-context' && (
                    <button
                      type="button"
                      className={styles.primaryButton}
                      onClick={() => void startCamera()}
                    >
                      Повторить
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Нижняя (в ландшафте — боковая) панель управления */}
      <nav className={styles.controlsBar} aria-label="Управление камерой">
        <button
          type="button"
          className={thumbUrl ? styles.thumbnailButton : styles.sideButton}
          aria-label={
            pipelineState.lastSavedPhoto
              ? 'Открыть последний снимок'
              : 'Открыть галерею'
          }
          onClick={() => {
            if (pipelineState.lastSavedPhoto) {
              onOpenLatestPhoto(pipelineState.lastSavedPhoto.metadata.id);
            } else {
              onNavigate('gallery');
            }
          }}
        >
          {thumbUrl ? (
            <img
              src={thumbUrl}
              alt="Последний снимок"
              className={styles.thumbImage}
            />
          ) : (
            <Icon name="gallery" size={25} />
          )}
        </button>

        <button
          ref={shutterButtonRef}
          type="button"
          className={styles.shutterButton}
          aria-label="Сделать снимок"
          disabled={!canCapture}
          onClick={() => void executeCapture()}
        >
          <span className={styles.shutterInner} aria-hidden="true" />
        </button>

        <button
          type="button"
          className={styles.sideButton}
          aria-label="Настройки"
          onClick={() => onNavigate('settings')}
        >
          <Icon name="settings" size={26} />
        </button>
      </nav>

      {/* Модальный диалог подтверждения (низкая точность или нет свежей позиции) */}
      {pending && (
        <div className={styles.sheetBackdrop}>
          {pending.previewUrl && (
            <img
              src={pending.previewUrl}
              alt="Замороженный кадр перед подтверждением"
              className={styles.previewFrame}
            />
          )}
          <div
            className={styles.choiceSheet}
            role="dialog"
            aria-modal="true"
            aria-labelledby="geoproof-confirm-title"
          >
            {pending.reason === 'low-accuracy' ? (
              <>
                <h2 id="geoproof-confirm-title" className={styles.modalTitle}>
                  Низкая точность координат
                </h2>
                <p className={styles.modalText}>
                  Погрешность больше {CAPTURE_CONFIG.MAX_GOOD_ACCURACY_M} м.
                </p>
                <div className={styles.sheetActions}>
                  <button
                    type="button"
                    onClick={() =>
                      void pipeline.confirmPendingCapture('accept-low-accuracy')
                    }
                  >
                    {`Продолжить с ±${Math.round(
                      pending.evaluation.position?.accuracy ?? 0,
                    )} м`}
                  </button>
                  <button
                    type="button"
                    onClick={() => void pipeline.confirmPendingCapture('without-coords')}
                  >
                    Сохранить без геоданных
                  </button>
                  <button
                    type="button"
                    onClick={() => pipeline.cancelPendingCapture()}
                  >
                    Подождать
                  </button>
                </div>
              </>
            ) : (
              <>
                <h2 id="geoproof-confirm-title" className={styles.modalTitle}>
                  Свежие координаты недоступны
                </h2>
                <p className={styles.modalText}>
                  {getNoPositionReasonText(pending.evaluation.status)} {locationHint}
                </p>
                <div className={styles.sheetActions}>
                  <button
                    type="button"
                    onClick={() =>
                      void pipeline.confirmPendingCapture('without-coords')
                    }
                  >
                    Снять без координат
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      pipeline.cancelPendingCapture();
                      handleRetryGeolocation();
                    }}
                  >
                    Повторить определение
                  </button>
                  <button type="button" onClick={() => pipeline.cancelPendingCapture()}>
                    Отмена
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Постоянный модал сбоя хранения с экспортом из памяти, повтором и подтверждаемым отказом */}
      {failure && (
        <div className={styles.modalBackdrop}>
          <div
            className={styles.modalDialog}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="geoproof-failure-title"
          >
            {!confirmDiscardOpen ? (
              <>
                <h2 id="geoproof-failure-title" className={styles.modalTitle}>
                  Снимок не сохранён. Не закрывайте приложение
                </h2>
                <p className={styles.modalText}>{failure.message}</p>

                {exportFeedback && (
                  <p className={styles.exportFeedback} role="status">
                    {exportFeedback}
                  </p>
                )}

                <div className={styles.modalActions}>
                  {preparedFailureExport && (
                    <button
                      type="button"
                      className={styles.primaryButton}
                      onClick={handleFailureExport}
                    >
                      Экспортировать
                    </button>
                  )}

                  <button
                    type="button"
                    className={styles.secondaryButton}
                    onClick={() => void pipeline.retryFailure()}
                  >
                    Повторить запись
                  </button>

                  <button
                    type="button"
                    className={styles.dangerButton}
                    onClick={() => setConfirmDiscardOpen(true)}
                  >
                    Не сохранять этот кадр
                  </button>
                </div>
              </>
            ) : (
              <>
                <h2 id="geoproof-failure-title" className={styles.modalTitle}>
                  Удалить несохранённый кадр?
                </h2>
                <p className={styles.modalText}>
                  Этот снимок не записан в галерею GeoProof. Если подтвердить отказ, его
                  единственная копия в памяти и временный черновик будут удалены без
                  возможности восстановления.
                </p>
                <div className={styles.modalActions}>
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    onClick={() => setConfirmDiscardOpen(false)}
                  >
                    Вернуться к снимку
                  </button>
                  <button
                    type="button"
                    className={styles.dangerButton}
                    onClick={() => {
                      setConfirmDiscardOpen(false);
                      void pipeline.discardFailureConfirmed();
                    }}
                  >
                    Удалить и не сохранять
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </main>
  );
}
