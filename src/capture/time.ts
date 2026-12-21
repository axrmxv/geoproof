import type { CapturedTimestamp } from '../types/geoproof';

const MONTHS_GENITIVE: readonly string[] = [
  'января',
  'февраля',
  'марта',
  'апреля',
  'мая',
  'июня',
  'июля',
  'августа',
  'сентября',
  'октября',
  'ноября',
  'декабря',
];

const LOCAL_DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function pad3(value: number): string {
  return String(value).padStart(3, '0');
}

function pad4(value: number): string {
  return String(value).padStart(4, '0');
}

/**
 * Форматирует смещение локального часового пояса в минутах относительно UTC.
 * Положительные значения — к востоку от UTC (+180 -> UTC+03:00),
 * отрицательные — к западу (-210 -> UTC-03:30), 0 и -0 -> UTC+00:00.
 */
export function formatUtcOffset(offsetMinutes: number): string {
  const truncated = Number.isFinite(offsetMinutes) ? Math.trunc(offsetMinutes) : 0;
  const normalized = truncated === 0 ? 0 : truncated;
  const sign = normalized < 0 ? '-' : '+';
  const absMinutes = Math.abs(normalized);
  const hours = Math.floor(absMinutes / 60);
  const minutes = absMinutes % 60;
  return `UTC${sign}${pad2(hours)}:${pad2(minutes)}`;
}

/**
 * Извлекает все временные поля строго из одного экземпляра Date,
 * исключая расхождение даты, времени и смещения UTC на границе суток или при переводе часов.
 */
export function captureTimestamp(now?: Date): CapturedTimestamp {
  const date = now ?? new Date();

  const capturedAtEpochMs = date.getTime();
  const rawUtcOffset = -date.getTimezoneOffset();
  const utcOffsetMinutes = rawUtcOffset === 0 ? 0 : rawUtcOffset;

  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = date.getSeconds();
  const milliseconds = date.getMilliseconds();

  const yyyy = pad4(year);
  const mm = pad2(month);
  const dd = pad2(day);
  const hh = pad2(hours);
  const min = pad2(minutes);
  const ss = pad2(seconds);
  const sss = pad3(milliseconds);

  const localDateKey = `${yyyy}-${mm}-${dd}`;
  const formattedStampTime = `${dd}.${mm}.${yyyy}  ${hh}:${min}:${ss}  ${formatUtcOffset(utcOffsetMinutes)}`;
  const fileName = `GeoProof_${yyyy}${mm}${dd}_${hh}${min}${ss}_${sss}.jpg`;

  return {
    capturedAtEpochMs,
    utcOffsetMinutes,
    year,
    month,
    day,
    hours,
    minutes,
    seconds,
    milliseconds,
    localDateKey,
    formattedStampTime,
    fileName,
  };
}

/**
 * Преобразует ключ локальной даты YYYY-MM-DD в читаемый русский заголовок для галереи
 * (например, '2026-12-21' -> '21 декабря 2026').
 */
export function formatLocalDateHeader(localDateKey: string): string {
  const match = LOCAL_DATE_KEY_RE.exec(localDateKey.trim());
  if (!match) {
    return localDateKey;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return localDateKey;
  }

  const monthName = MONTHS_GENITIVE[month - 1];
  return `${day} ${monthName} ${year}`;
}
