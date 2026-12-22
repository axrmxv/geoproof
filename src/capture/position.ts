import { CAPTURE_CONFIG } from '../config/constants';
import type { GeoPositionSnapshot, PositionEvaluation } from '../types/geoproof';

export interface PositionEvaluationOverrides {
  maxAgeMs?: number;
  maxFutureSkewMs?: number;
  maxGoodAccuracyM?: number;
}

/**
 * Проверяет корректность координат и точности.
 * Реальные нулевые значения (0, 0, 0) допустимы; NaN, Infinity и выход за границы запрещены.
 */
export function isValidCoordinateNumber(
  lat: number,
  lon: number,
  accuracy: number,
): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Number.isFinite(accuracy) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180 &&
    accuracy >= 0
  );
}

/**
 * Оценивает пригодность зафиксированной геопозиции на момент спуска.
 * По умолчанию используется строгий порог опережения 0 мс (решение §5 аудита),
 * допустимый возраст 0..30 000 мс включительно и порог хорошей точности 50 м включительно.
 */
export function evaluatePosition(
  position: GeoPositionSnapshot | null,
  captureEpochMs: number,
  overrides?: PositionEvaluationOverrides,
): PositionEvaluation {
  if (position === null) {
    return {
      status: 'missing',
      ageMs: null,
      position: null,
    };
  }

  if (
    !Number.isFinite(captureEpochMs) ||
    !Number.isFinite(position.timestamp) ||
    !isValidCoordinateNumber(position.latitude, position.longitude, position.accuracy)
  ) {
    return {
      status: 'invalid',
      ageMs: null,
      position: null,
    };
  }

  const maxAgeMs = overrides?.maxAgeMs ?? CAPTURE_CONFIG.MAX_POSITION_AGE_MS;
  const maxFutureSkewMs = overrides?.maxFutureSkewMs ?? CAPTURE_CONFIG.MAX_FUTURE_SKEW_MS;
  const maxGoodAccuracyM = overrides?.maxGoodAccuracyM ?? CAPTURE_CONFIG.MAX_GOOD_ACCURACY_M;

  const ageMs = captureEpochMs - position.timestamp;

  if (ageMs < -maxFutureSkewMs) {
    return {
      status: 'future',
      ageMs,
      position: null,
    };
  }

  if (ageMs > maxAgeMs) {
    return {
      status: 'stale',
      ageMs,
      position: null,
    };
  }

  const normalizedAgeMs = ageMs <= 0 ? 0 : ageMs;

  if (position.accuracy > maxGoodAccuracyM) {
    return {
      status: 'low-accuracy',
      ageMs: normalizedAgeMs,
      position,
    };
  }

  return {
    status: 'valid',
    ageMs: normalizedAgeMs,
    position,
  };
}

/**
 * Форматирует координаты (6 знаков после запятой) и округлённую точность в метрах.
 * Пример: 'Широта 55.683420  Долгота 37.530180  ±18 м'.
 */
export function formatCoordinates(position: GeoPositionSnapshot): string {
  const lat = position.latitude === 0 ? 0 : position.latitude;
  const lon = position.longitude === 0 ? 0 : position.longitude;
  const roundedAccuracy = Math.round(position.accuracy) || 0;
  return `Широта ${lat.toFixed(6)}  Долгота ${lon.toFixed(6)}  ±${roundedAccuracy} м`;
}
