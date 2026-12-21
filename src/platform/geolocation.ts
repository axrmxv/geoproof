import { CAPTURE_CONFIG } from '../config/constants';
import type { GeoPositionSnapshot } from '../types/geoproof';

export type GeolocationWatchErrorStatus =
  | 'denied'
  | 'timeout'
  | 'unavailable'
  | 'unsupported';

export function startPositionWatch(
  onPosition: (snapshot: GeoPositionSnapshot) => void,
  onError: (status: GeolocationWatchErrorStatus, code?: number) => void,
  geo?: Geolocation,
): number | null {
  const geolocation =
    geo ?? (typeof navigator !== 'undefined' ? navigator.geolocation : undefined);

  if (!geolocation || typeof geolocation.watchPosition !== 'function') {
    onError('unsupported');
    return null;
  }

  const watchId = geolocation.watchPosition(
    (pos: GeolocationPosition) => {
      const receivedAtEpochMs = Date.now();
      onPosition({
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        accuracy: pos.coords.accuracy,
        timestamp: pos.timestamp,
        receivedAtEpochMs,
      });
    },
    (err: GeolocationPositionError) => {
      if (err.code === 1) {
        onError('denied', err.code);
        return;
      }
      if (err.code === 3) {
        onError('timeout', err.code);
        return;
      }
      onError('unavailable', err.code);
    },
    {
      enableHighAccuracy: true,
      maximumAge: 0,
      timeout: CAPTURE_CONFIG.WATCH_TIMEOUT_MS,
    },
  );

  return watchId;
}

export function stopPositionWatch(
  watchId: number | null,
  geo?: Geolocation,
): void {
  if (watchId === null) {
    return;
  }

  const geolocation =
    geo ?? (typeof navigator !== 'undefined' ? navigator.geolocation : undefined);

  if (geolocation && typeof geolocation.clearWatch === 'function') {
    try {
      geolocation.clearWatch(watchId);
    } catch {
      // Игнорируем ошибку при повторной остановке наблюдения.
    }
  }
}
