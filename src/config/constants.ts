export const APP_NAME = 'GeoProof';
export const DB_NAME = 'geoproof';
export const DB_VERSION = 1;

export const CAPTURE_CONFIG = {
  /** Максимально допустимый возраст геопозиции (мс), включительно */
  MAX_POSITION_AGE_MS: 30_000,
  /** Максимально допустимое опережение часов позиции относительно времени спуска (мс). Строго 0 по решению §5 аудита. */
  MAX_FUTURE_SKEW_MS: 0,
  /** Порог хорошей точности (метры), включительно */
  MAX_GOOD_ACCURACY_M: 50,
  /** Таймаут watchPosition (мс) */
  WATCH_TIMEOUT_MS: 10_000,
  /** Резервный поиск при молчании watchPosition и обновление перед истечением позиции. */
  POSITION_PROBE_DELAY_MS: 4_000,
  POSITION_REFRESH_LEAD_MS: 5_000,
  /** Ограничение длинной стороны итогового и чернового изображения (px) */
  MAX_LONG_SIDE_PX: 2560,
  /** Качество итогового JPEG со штампом */
  FINAL_JPEG_QUALITY: 0.92,
  /** Формат чистого черновика (PNG без потерь по решению §5 аудита) */
  DRAFT_MIME_TYPE: 'image/png' as const,
  /** Длинная сторона миниатюры (px) */
  THUMBNAIL_MAX_SIDE_PX: 420,
  /** Качество миниатюры */
  THUMBNAIL_JPEG_QUALITY: 0.8,
  /** Максимальная доля высоты кадра под плашку штампа */
  STAMP_MAX_HEIGHT_RATIO: 0.28,
  /** Максимум принятых кадров в очереди, включая обрабатываемый */
  MAX_QUEUE_SIZE: 3,
  /** Таймаут обратного геокодирования DaData, включая чтение тела ответа (мс) */
  GEOCODER_TIMEOUT_MS: 2_000,
  /** Максимум файлов в одном пакете экспорта */
  EXPORT_MAX_BATCH_FILES: 10,
  /** Максимальный суммарный объём одного пакета экспорта (байты, 40 МБ) */
  EXPORT_MAX_BATCH_BYTES: 40 * 1024 * 1024,
  /** Размер страницы списка миниатюр в галерее */
  GALLERY_PAGE_SIZE: 30,
  /** Версия формата черновика */
  DRAFT_FORMAT_VERSION: 1,
  /** Версия формата штампа */
  STAMP_VERSION: 3,
  /** Срок владения черновиком в fallback-режиме без Web Locks (мс) */
  LEASE_TTL_MS: 15_000,
  /** Период продления fallback-владения (мс) */
  LEASE_RENEW_INTERVAL_MS: 5_000,
  /** Страховочный интервал перепроверки после смены ориентации (мс) */
  ORIENTATION_SETTLE_TIMEOUT_MS: 500,
  /** Задержка освобождения Object URL после запуска скачивания (мс) */
  DOWNLOAD_REVOKE_DELAY_MS: 45_000,
} as const;

export const LOCK_NAMES = {
  CLIENT: 'geoproof:client',
  BUSY: 'geoproof:busy',
  draft: (id: string) => `geoproof:draft:${id}`,
} as const;

export const BROADCAST_CHANNEL_NAME = 'geoproof:sync';

export const ATTRIBUTION = {
  OSM_TEXT: '© OpenStreetMap contributors',
  OSM_URL: 'https://www.openstreetmap.org/copyright',
  GEOAPIFY_TEXT: 'Powered by Geoapify',
  GEOAPIFY_SHORT: 'Geoapify',
  GEOAPIFY_URL: 'https://www.geoapify.com/',
  BASE_STAMP_TEXT: '© OpenStreetMap contributors · Geoapify',
} as const;
