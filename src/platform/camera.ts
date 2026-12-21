import type { CameraErrorInfo } from '../types/geoproof';

const CONSTRAINT_FALLBACK_ERRORS = new Set([
  'OverconstrainedError',
  'ConstraintNotSatisfiedError',
]);

const CAMERA_CONSTRAINTS_CHAIN: ReadonlyArray<MediaStreamConstraints> = [
  {
    audio: false,
    video: {
      facingMode: { ideal: 'environment' },
      width: { ideal: 1920 },
      height: { ideal: 1080 },
    },
  },
  {
    audio: false,
    video: {
      facingMode: { ideal: 'environment' },
    },
  },
  {
    audio: false,
    video: true,
  },
];

function getErrorName(err: unknown): string {
  if (err instanceof Error) {
    return err.name;
  }
  if (typeof err === 'object' && err !== null && 'name' in err) {
    const raw = (err as { name: unknown }).name;
    if (typeof raw === 'string') {
      return raw;
    }
  }
  return '';
}

export async function requestCameraStream(
  mediaDevices?: MediaDevices,
): Promise<MediaStream> {
  if (
    !mediaDevices &&
    typeof window !== 'undefined' &&
    window.isSecureContext === false
  ) {
    throw new DOMException(
      'Доступ к камере требует защищённого соединения HTTPS.',
      'SecurityError',
    );
  }

  const devices =
    mediaDevices ?? (typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined);

  if (!devices || typeof devices.getUserMedia !== 'function') {
    throw new DOMException(
      'Браузер не поддерживает доступ к камере.',
      'NotSupportedError',
    );
  }

  let lastError: unknown = null;

  for (let i = 0; i < CAMERA_CONSTRAINTS_CHAIN.length; i += 1) {
    try {
      return await devices.getUserMedia(CAMERA_CONSTRAINTS_CHAIN[i]);
    } catch (err: unknown) {
      lastError = err;
      const errName = getErrorName(err);
      const isLastAttempt = i === CAMERA_CONSTRAINTS_CHAIN.length - 1;
      if (!CONSTRAINT_FALLBACK_ERRORS.has(errName) || isLastAttempt) {
        throw err;
      }
    }
  }

  throw lastError;
}

export function stopMediaStream(stream: MediaStream | null): void {
  if (!stream) {
    return;
  }
  const tracks = stream.getTracks();
  for (const track of tracks) {
    try {
      track.stop();
    } catch {
      // Игнорируем ошибку остановки уже завершённого трека.
    }
  }
}

export function mapCameraError(err: unknown): CameraErrorInfo {
  const name = getErrorName(err);

  switch (name) {
    case 'SecurityError':
      return {
        kind: 'insecure-context',
        message:
          'Камера работает только по защищённому соединению HTTPS. Откройте GeoProof по HTTPS-адресу.',
      };
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return {
        kind: 'permission-denied',
        message:
          'Доступ к камере запрещён. Разрешите камеру в настройках сайта или системных настройках устройства и нажмите «Повторить».',
      };
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return {
        kind: 'device-busy',
        message:
          'Камера занята другим приложением или временно недоступна. Закройте другие приложения с камерой и попробуйте снова.',
      };
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return {
        kind: 'not-found',
        message:
          'Камера на устройстве не найдена. Проверьте наличие камеры и повторите попытку.',
      };
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return {
        kind: 'overconstrained',
        message:
          'Не удалось подобрать подходящие параметры видеопотока. Нажмите «Повторить» или перезагрузите страницу.',
      };
    case 'NotSupportedError':
    case 'TypeError':
      return {
        kind: 'unsupported',
        message:
          'Этот браузер не поддерживает доступ к камере. Откройте GeoProof в Chrome или Safari.',
      };
    default:
      return {
        kind: 'unknown',
        message:
          'Не удалось включить камеру. Повторите попытку или перезагрузите страницу.',
      };
  }
}

export function isVideoReadyForCapture(
  video: HTMLVideoElement | null,
  stream: MediaStream | null,
): boolean {
  if (!video || !stream) {
    return false;
  }

  // HAVE_CURRENT_DATA = 2: наличие одних метаданных (readyState === 1) недостаточно.
  if (video.readyState < 2) {
    return false;
  }

  if (video.videoWidth <= 0 || video.videoHeight <= 0) {
    return false;
  }

  if (video.paused || video.ended) {
    return false;
  }

  const videoTracks = stream.getVideoTracks();
  if (videoTracks.length === 0) {
    return false;
  }

  return videoTracks.some(
    (track) => track.readyState === 'live' && track.muted === false,
  );
}
