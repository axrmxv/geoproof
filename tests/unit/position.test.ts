import { describe, expect, it } from 'vitest';
import {
  evaluatePosition,
  formatCoordinates,
  isValidCoordinateNumber,
} from '../../src/capture/position';
import type { GeoPositionSnapshot } from '../../src/types/geoproof';

function makePosition(overrides: Partial<GeoPositionSnapshot> = {}): GeoPositionSnapshot {
  return {
    latitude: 55.68342,
    longitude: 37.53018,
    accuracy: 18,
    timestamp: 1_700_000_000_000,
    receivedAtEpochMs: 1_700_000_000_050,
    ...overrides,
  };
}

describe('position module', () => {
  describe('isValidCoordinateNumber', () => {
    it('принимает корректные координаты, границы диапазонов и реальные нули (0, 0, 0)', () => {
      expect(isValidCoordinateNumber(55.68342, 37.53018, 18)).toBe(true);
      expect(isValidCoordinateNumber(0, 0, 0)).toBe(true);
      expect(isValidCoordinateNumber(-90, -180, 0)).toBe(true);
      expect(isValidCoordinateNumber(90, 180, 500)).toBe(true);
    });

    it('отклоняет NaN, Infinity, отрицательную точность и выход за пределы координат', () => {
      expect(isValidCoordinateNumber(Number.NaN, 37, 10)).toBe(false);
      expect(isValidCoordinateNumber(55, Number.NaN, 10)).toBe(false);
      expect(isValidCoordinateNumber(55, 37, Number.NaN)).toBe(false);
      expect(isValidCoordinateNumber(Number.POSITIVE_INFINITY, 37, 10)).toBe(false);
      expect(isValidCoordinateNumber(55, Number.NEGATIVE_INFINITY, 10)).toBe(false);
      expect(isValidCoordinateNumber(55, 37, Number.POSITIVE_INFINITY)).toBe(false);
      expect(isValidCoordinateNumber(90.0001, 37, 10)).toBe(false);
      expect(isValidCoordinateNumber(-90.0001, 37, 10)).toBe(false);
      expect(isValidCoordinateNumber(55, 180.0001, 10)).toBe(false);
      expect(isValidCoordinateNumber(55, -180.0001, 10)).toBe(false);
      expect(isValidCoordinateNumber(55, 37, -0.1)).toBe(false);
    });
  });

  describe('evaluatePosition', () => {
    const baseTime = 1_700_000_100_000;

    it('возвращает missing при position === null', () => {
      expect(evaluatePosition(null, baseTime)).toEqual({
        status: 'missing',
        ageMs: null,
        position: null,
      });
    });

    it('строго отклоняет возраст -1 мс как future (порог MAX_FUTURE_SKEW_MS = 0)', () => {
      const pos = makePosition({ timestamp: baseTime + 1 });
      expect(evaluatePosition(pos, baseTime)).toEqual({
        status: 'future',
        ageMs: -1,
        position: null,
      });
    });

    it('принимает границы возраста 0 мс и 30 000 мс включительно', () => {
      const posZeroAge = makePosition({ timestamp: baseTime });
      expect(evaluatePosition(posZeroAge, baseTime)).toEqual({
        status: 'valid',
        ageMs: 0,
        position: posZeroAge,
      });

      const posMaxAge = makePosition({ timestamp: baseTime - 30_000 });
      expect(evaluatePosition(posMaxAge, baseTime)).toEqual({
        status: 'valid',
        ageMs: 30_000,
        position: posMaxAge,
      });
    });

    it('отклоняет возраст 30 001 мс как stale', () => {
      const pos = makePosition({ timestamp: baseTime - 30_001 });
      expect(evaluatePosition(pos, baseTime)).toEqual({
        status: 'stale',
        ageMs: 30_001,
        position: null,
      });
    });

    it('различает хорошую точность 50 м и низкую точность 50.1 м', () => {
      const posGood = makePosition({ timestamp: baseTime - 5_000, accuracy: 50 });
      expect(evaluatePosition(posGood, baseTime)).toEqual({
        status: 'valid',
        ageMs: 5_000,
        position: posGood,
      });

      const posLow = makePosition({ timestamp: baseTime - 5_000, accuracy: 50.1 });
      expect(evaluatePosition(posLow, baseTime)).toEqual({
        status: 'low-accuracy',
        ageMs: 5_000,
        position: posLow,
      });
    });

    it('допускает реальные нули (0, 0, 0) при допустимом возрасте', () => {
      const zeroPos = makePosition({
        latitude: 0,
        longitude: 0,
        accuracy: 0,
        timestamp: baseTime - 1_200,
      });
      expect(evaluatePosition(zeroPos, baseTime)).toEqual({
        status: 'valid',
        ageMs: 1_200,
        position: zeroPos,
      });
    });

    it('возвращает invalid при некорректных координатах или timestamp', () => {
      expect(
        evaluatePosition(makePosition({ latitude: Number.NaN, timestamp: baseTime }), baseTime),
      ).toEqual({
        status: 'invalid',
        ageMs: null,
        position: null,
      });

      expect(
        evaluatePosition(makePosition({ longitude: 200, timestamp: baseTime }), baseTime),
      ).toEqual({
        status: 'invalid',
        ageMs: null,
        position: null,
      });

      expect(
        evaluatePosition(makePosition({ accuracy: -1, timestamp: baseTime }), baseTime),
      ).toEqual({
        status: 'invalid',
        ageMs: null,
        position: null,
      });

      expect(
        evaluatePosition(makePosition({ timestamp: Number.POSITIVE_INFINITY }), baseTime),
      ).toEqual({
        status: 'invalid',
        ageMs: null,
        position: null,
      });
    });

    it('поддерживает переопределение порогов через overrides', () => {
      const futureWithinSkew = makePosition({ timestamp: baseTime + 500, accuracy: 20 });
      expect(
        evaluatePosition(futureWithinSkew, baseTime, { maxFutureSkewMs: 1_000 }),
      ).toEqual({
        status: 'valid',
        ageMs: 0,
        position: futureWithinSkew,
      });

      const customLowAcc = makePosition({ timestamp: baseTime - 1_000, accuracy: 25 });
      expect(
        evaluatePosition(customLowAcc, baseTime, { maxGoodAccuracyM: 20 }),
      ).toEqual({
        status: 'low-accuracy',
        ageMs: 1_000,
        position: customLowAcc,
      });
    });
  });

  describe('formatCoordinates', () => {
    it('форматирует 6 знаков после запятой и округлённую точность в метрах', () => {
      expect(
        formatCoordinates(
          makePosition({ latitude: 55.68342, longitude: 37.53018, accuracy: 18.4 }),
        ),
      ).toBe('Широта 55.683420  Долгота 37.530180  ±18 м');

      expect(
        formatCoordinates(makePosition({ latitude: -0, longitude: -0, accuracy: 0 })),
      ).toBe('Широта 0.000000  Долгота 0.000000  ±0 м');

      expect(
        formatCoordinates(
          makePosition({ latitude: -33.86882, longitude: -151.209296, accuracy: 12.6 }),
        ),
      ).toBe('Широта -33.868820  Долгота -151.209296  ±13 м');
    });
  });
});
