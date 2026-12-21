import { describe, expect, it, vi } from 'vitest';
import {
  captureTimestamp,
  formatLocalDateHeader,
  formatUtcOffset,
} from '../../src/capture/time';

function createDateWithOffset(
  year: number,
  monthIndex: number,
  day: number,
  hours: number,
  minutes: number,
  seconds: number,
  milliseconds: number,
  timezoneOffsetMinutes: number,
): Date {
  const date = new Date(year, monthIndex, day, hours, minutes, seconds, milliseconds);
  vi.spyOn(date, 'getTimezoneOffset').mockReturnValue(timezoneOffsetMinutes);
  return date;
}

describe('time module', () => {
  describe('formatUtcOffset', () => {
    it('форматирует положительные, отрицательные, дробные и нулевые смещения UTC', () => {
      expect(formatUtcOffset(180)).toBe('UTC+03:00');
      expect(formatUtcOffset(-210)).toBe('UTC-03:30');
      expect(formatUtcOffset(345)).toBe('UTC+05:45');
      expect(formatUtcOffset(0)).toBe('UTC+00:00');
      expect(formatUtcOffset(-0)).toBe('UTC+00:00');
      expect(formatUtcOffset(-600)).toBe('UTC-10:00');
      expect(formatUtcOffset(840)).toBe('UTC+14:00');
    });
  });

  describe('captureTimestamp', () => {
    it('извлекает все поля строго из одного переданного экземпляра Date', () => {
      const date = createDateWithOffset(2026, 11, 21, 9, 41, 8, 42, -180);
      const getTimeSpy = vi.spyOn(date, 'getTime');
      const getFullYearSpy = vi.spyOn(date, 'getFullYear');
      const getMonthSpy = vi.spyOn(date, 'getMonth');
      const getDateSpy = vi.spyOn(date, 'getDate');
      const getHoursSpy = vi.spyOn(date, 'getHours');
      const getMinutesSpy = vi.spyOn(date, 'getMinutes');
      const getSecondsSpy = vi.spyOn(date, 'getSeconds');
      const getMillisecondsSpy = vi.spyOn(date, 'getMilliseconds');

      const ts = captureTimestamp(date);

      expect(getTimeSpy).toHaveBeenCalledTimes(1);
      expect(getFullYearSpy).toHaveBeenCalledTimes(1);
      expect(getMonthSpy).toHaveBeenCalledTimes(1);
      expect(getDateSpy).toHaveBeenCalledTimes(1);
      expect(getHoursSpy).toHaveBeenCalledTimes(1);
      expect(getMinutesSpy).toHaveBeenCalledTimes(1);
      expect(getSecondsSpy).toHaveBeenCalledTimes(1);
      expect(getMillisecondsSpy).toHaveBeenCalledTimes(1);

      expect(ts).toEqual({
        capturedAtEpochMs: date.getTime(),
        utcOffsetMinutes: 180,
        year: 2026,
        month: 12,
        day: 21,
        hours: 9,
        minutes: 41,
        seconds: 8,
        milliseconds: 42,
        localDateKey: '2026-12-21',
        formattedStampTime: '21.12.2026  09:41:08  UTC+03:00',
        fileName: 'GeoProof_20261221_094108_042.jpg',
      });
    });

    it('корректно обрабатывает границу полуночи 23:59:59.999 -> 00:00:00.000', () => {
      const beforeMidnight = createDateWithOffset(2026, 11, 21, 23, 59, 59, 999, -180);
      const atMidnight = createDateWithOffset(2026, 11, 22, 0, 0, 0, 0, -180);

      const tsBefore = captureTimestamp(beforeMidnight);
      const tsAfter = captureTimestamp(atMidnight);

      expect(tsBefore.localDateKey).toBe('2026-12-21');
      expect(tsBefore.formattedStampTime).toBe('21.12.2026  23:59:59  UTC+03:00');
      expect(tsBefore.fileName).toBe('GeoProof_20261221_235959_999.jpg');

      expect(tsAfter.localDateKey).toBe('2026-12-22');
      expect(tsAfter.formattedStampTime).toBe('22.12.2026  00:00:00  UTC+03:00');
      expect(tsAfter.fileName).toBe('GeoProof_20261222_000000_000.jpg');
    });

    it('корректно фиксирует перевод часов назад с изменением смещения UTC', () => {
      const beforeDstRollback = createDateWithOffset(2026, 9, 25, 2, 30, 15, 7, -180);
      const afterDstRollback = createDateWithOffset(2026, 9, 25, 1, 30, 15, 7, -120);

      const tsBefore = captureTimestamp(beforeDstRollback);
      const tsAfter = captureTimestamp(afterDstRollback);

      expect(tsBefore.utcOffsetMinutes).toBe(180);
      expect(tsBefore.formattedStampTime).toBe('25.10.2026  02:30:15  UTC+03:00');
      expect(tsBefore.fileName).toBe('GeoProof_20261025_023015_007.jpg');

      expect(tsAfter.utcOffsetMinutes).toBe(120);
      expect(tsAfter.formattedStampTime).toBe('25.10.2026  01:30:15  UTC+02:00');
      expect(tsAfter.fileName).toBe('GeoProof_20261025_013015_007.jpg');
    });

    it('не допускает -0 для UTC+00:00 и поддерживает дробные часовые пояса', () => {
      const utcZero = createDateWithOffset(2026, 0, 1, 0, 5, 9, 1, 0);
      const newfoundland = createDateWithOffset(2026, 5, 15, 14, 2, 3, 50, 210);
      const nepal = createDateWithOffset(2026, 5, 15, 14, 2, 3, 500, -345);

      const tsZero = captureTimestamp(utcZero);
      const tsNewfoundland = captureTimestamp(newfoundland);
      const tsNepal = captureTimestamp(nepal);

      expect(Object.is(tsZero.utcOffsetMinutes, 0)).toBe(true);
      expect(tsZero.formattedStampTime).toBe('01.01.2026  00:05:09  UTC+00:00');
      expect(tsZero.fileName).toBe('GeoProof_20260101_000509_001.jpg');

      expect(tsNewfoundland.utcOffsetMinutes).toBe(-210);
      expect(tsNewfoundland.formattedStampTime).toBe('15.06.2026  14:02:03  UTC-03:30');
      expect(tsNewfoundland.fileName).toBe('GeoProof_20260615_140203_050.jpg');

      expect(tsNepal.utcOffsetMinutes).toBe(345);
      expect(tsNepal.formattedStampTime).toBe('15.06.2026  14:02:03  UTC+05:45');
      expect(tsNepal.fileName).toBe('GeoProof_20260615_140203_500.jpg');
    });
  });

  describe('formatLocalDateHeader', () => {
    it('форматирует ключ YYYY-MM-DD в читаемый русский заголовок даты', () => {
      expect(formatLocalDateHeader('2026-12-21')).toBe('21 декабря 2026');
      expect(formatLocalDateHeader('2026-01-05')).toBe('5 января 2026');
      expect(formatLocalDateHeader('2026-05-09')).toBe('9 мая 2026');
    });

    it('возвращает исходную строку при некорректном формате', () => {
      expect(formatLocalDateHeader('2026-13-01')).toBe('2026-13-01');
      expect(formatLocalDateHeader('invalid')).toBe('invalid');
    });
  });
});
