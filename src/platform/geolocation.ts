import { evaluatePosition } from '../capture/position';
import { CAPTURE_CONFIG } from '../config/constants';
import type { GeoPositionSnapshot } from '../types/geoproof';

export type GeolocationWatchErrorStatus =
  | 'denied'
  | 'timeout'
  | 'unavailable'
  | 'unsupported';

type ReportError = (status: GeolocationWatchErrorStatus, code?: number) => void;

function snapshot(pos: GeolocationPosition): GeoPositionSnapshot {
  return {
    latitude: pos.coords.latitude,
    longitude: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
    timestamp: pos.timestamp,
    receivedAtEpochMs: Date.now(),
  };
}

// Основное наблюдение остаётся точным. Если оно молчит, запрашиваем
// одну свежую позицию с обычной точностью, не включая второй постоянный GPS.
export function startPositionWatch(
  onPosition: (position: GeoPositionSnapshot) => void,
  onError: ReportError,
  geo?: Geolocation,
): () => void {
  let watchId: number | null = null;
  let closed = false;
  let last: GeoPositionSnapshot | null = null;
  let probeStarted = false;
  let generation = 0;
  let probeTimer: ReturnType<typeof setTimeout>;
  let deadline: ReturnType<typeof setTimeout>;
  const active = () => !closed && document.visibilityState !== 'hidden';
  const fresh = () => evaluatePosition(last, Date.now()).position !== null;

  function stop() {
    closed = true;
    clearTimeout(probeTimer);
    clearTimeout(deadline);
    if (watchId !== null) {
      try { geo?.clearWatch(watchId); } catch { /* Наблюдение уже остановлено. */ }
      watchId = null;
    }
  }

  function fail(code: number) {
    if (!active()) return;
    if (code === 1) {
      stop();
      onError('denied', code);
    } else if (!fresh()) {
      clearTimeout(deadline);
      onError(code === 3 ? 'timeout' : 'unavailable', code);
    }
  }

  function accept(pos: GeolocationPosition) {
    if (!active()) return;
    const fix = snapshot(pos);
    const { ageMs, position } = evaluatePosition(fix, Date.now());
    if (!position || ageMs === null) {
      if (!fresh()) onPosition(fix);
      return;
    }
    if (last && fresh() && (fix.timestamp < last.timestamp ||
        (fix.timestamp === last.timestamp && fix.accuracy >= last.accuracy))) return;
    last = fix;
    generation++;
    clearTimeout(deadline);
    clearTimeout(probeTimer);
    probeStarted = false;
    onPosition(fix);

    // На неподвижном телефоне watchPosition может долго не давать новых точек.
    const remaining = CAPTURE_CONFIG.MAX_POSITION_AGE_MS - ageMs;
    const lead = CAPTURE_CONFIG.POSITION_REFRESH_LEAD_MS;
    probeTimer = setTimeout(probe, Math.max(remaining - lead, lead));
  }

  function probe() {
    if (!active() || probeStarted || !geo?.getCurrentPosition) return;
    probeStarted = true;
    clearTimeout(probeTimer);
    const request = generation;
    try {
      geo.getCurrentPosition(
        pos => {
          if (request !== generation || !active()) return;
          // Не заменяем свежую точную позицию менее точной до её истечения.
          if (last && fresh() && pos.coords.accuracy > last.accuracy) {
            // До истечения лучшей точки уже не больше пяти секунд.
            probeStarted = false;
            probeTimer = setTimeout(probe, CAPTURE_CONFIG.POSITION_REFRESH_LEAD_MS + 1);
            return;
          }
          accept(pos);
        },
        err => { if (request === generation) fail(err.code); },
        { enableHighAccuracy: false, maximumAge: 0, timeout: CAPTURE_CONFIG.WATCH_TIMEOUT_MS },
      );
    } catch (error) {
      fail(error instanceof DOMException && error.name === 'SecurityError' ? 1 : 2);
    }
  }

  try {
    geo ??= navigator.geolocation;
    if (!geo?.watchPosition) {
      onError('unsupported');
      return stop;
    }
    // Отсчёт браузера может не начаться, пока пользователь не ответил на запрос доступа.
    deadline = setTimeout(() => fail(3), CAPTURE_CONFIG.WATCH_TIMEOUT_MS);
    probeTimer = setTimeout(probe, CAPTURE_CONFIG.POSITION_PROBE_DELAY_MS);
    watchId = geo.watchPosition(
      accept,
      err => {
        if (!active()) return;
        fail(err.code);
        if (!closed && !fresh()) probe();
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: CAPTURE_CONFIG.WATCH_TIMEOUT_MS },
    );
    if (closed) stop();
  } catch (error) {
    fail(error instanceof DOMException && error.name === 'SecurityError' ? 1 : 2);
    if (!closed) probe();
  }
  return stop;
}
