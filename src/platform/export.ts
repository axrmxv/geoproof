import { CAPTURE_CONFIG } from '../config/constants';
import type {
  EnvironmentInfo,
  ExportBatchValidation,
  ExportOutcome,
  PreparedExport,
} from '../types/geoproof';

const pendingDownloadUrls = new Map<string, ReturnType<typeof setTimeout>>();
let pageHideListenerAttached = false;

export function validateExportBatch(
  items: Array<{ sizeBytes: number }>,
): ExportBatchValidation {
  const count = items.length;
  let totalBytes = 0;

  for (const item of items) {
    totalBytes += Math.max(0, item.sizeBytes);
  }

  if (count === 0) {
    return { ok: false, count: 0, totalBytes: 0, reason: 'empty' };
  }

  if (count > CAPTURE_CONFIG.EXPORT_MAX_BATCH_FILES) {
    return { ok: false, count, totalBytes, reason: 'too-many-files' };
  }

  if (totalBytes > CAPTURE_CONFIG.EXPORT_MAX_BATCH_BYTES) {
    return { ok: false, count, totalBytes, reason: 'too-large' };
  }

  return { ok: true, count, totalBytes };
}

export function createExportFiles(
  items: Array<{ blob: Blob; fileName: string }>,
): File[] {
  return items.map(
    (item) => new File([item.blob], item.fileName, { type: 'image/jpeg' }),
  );
}

export function canShareFiles(files: File[]): boolean {
  if (files.length === 0) {
    return false;
  }
  if (typeof navigator === 'undefined') {
    return false;
  }
  if (
    typeof navigator.share !== 'function' ||
    typeof navigator.canShare !== 'function'
  ) {
    return false;
  }
  try {
    return Boolean(navigator.canShare({ files }));
  } catch {
    return false;
  }
}

export function buildSelectionKey(ids: readonly string[]): string {
  return ids.join('\0');
}

export function isPreparedExportMatching(
  prepared: PreparedExport | null,
  currentIds: readonly string[],
): boolean {
  if (prepared === null) {
    return false;
  }
  if (
    prepared.photoIds.length !== currentIds.length ||
    prepared.files.length !== currentIds.length
  ) {
    return false;
  }
  if (prepared.selectionKey !== buildSelectionKey(currentIds)) {
    return false;
  }
  for (let i = 0; i < currentIds.length; i += 1) {
    if (prepared.photoIds[i] !== currentIds[i]) {
      return false;
    }
  }
  return true;
}

export function prepareExport(
  items: Array<{ id?: string; blob: Blob; fileName: string }>,
): PreparedExport {
  const files = createExportFiles(items);
  const photoIds = items.map((item, idx) => item.id ?? `${item.fileName}#${idx}`);
  const selectionKey = buildSelectionKey(photoIds);
  let totalBytes = 0;
  for (const file of files) {
    totalBytes += file.size;
  }
  return {
    files,
    canShareFiles: canShareFiles(files),
    totalBytes,
    photoIds,
    selectionKey,
  };
}

export function revokePendingDownloadUrls(): void {
  for (const [url, timerId] of pendingDownloadUrls.entries()) {
    clearTimeout(timerId);
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Игнорируем ошибку освобождения уже отозванного URL.
    }
  }
  pendingDownloadUrls.clear();
}

function ensurePageHideCleanup(): void {
  if (pageHideListenerAttached || typeof window === 'undefined') {
    return;
  }
  pageHideListenerAttached = true;
  window.addEventListener('pagehide', revokePendingDownloadUrls);
}

export function exportSingleFallback(
  blob: Blob,
  fileName: string,
  env: EnvironmentInfo,
): ExportOutcome {
  // В iOS standalone <a download> с blob: может запереть окно без кнопки «Назад».
  // Показываем JPEG внутри приложения для сохранения через долгое нажатие.
  if (env.platform === 'ios' && env.isStandalone) {
    return {
      status: 'manual-ios',
      fileName,
      blob,
    };
  }

  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return {
      status: 'error',
      message: 'В этом браузере недоступно прямое скачивание файла.',
    };
  }

  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = fileName;
  link.rel = 'noopener';
  link.style.display = 'none';

  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    document.body.removeChild(link);
  }

  ensurePageHideCleanup();
  const timerId = setTimeout(() => {
    pendingDownloadUrls.delete(objectUrl);
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // Игнорируем ошибку освобождения URL.
    }
  }, CAPTURE_CONFIG.DOWNLOAD_REVOKE_DELAY_MS);
  pendingDownloadUrls.set(objectUrl, timerId);

  return { status: 'downloaded' };
}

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

export async function sharePreparedFiles(
  prepared: PreparedExport,
  env: EnvironmentInfo,
): Promise<ExportOutcome> {
  if (prepared.files.length === 0) {
    return {
      status: 'error',
      message: 'Нет подготовленных файлов для экспорта.',
    };
  }

  if (
    prepared.canShareFiles &&
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function'
  ) {
    try {
      // Вызываем navigator.share строго с { files } (без title, text, url)
      // и без предшествующего await, чтобы сохранить transient user activation.
      await navigator.share({ files: prepared.files });
      return { status: 'shared' };
    } catch (err: unknown) {
      const errName = getErrorName(err);
      if (errName === 'AbortError') {
        return { status: 'cancelled' };
      }
      if (errName === 'NotAllowedError' || errName === 'TypeError') {
        if (prepared.files.length > 1) {
          return {
            status: 'fallback-per-file',
            reason:
              'Системное меню не приняло пакет файлов. Выгрузите снимки по одному.',
          };
        }
        const single = prepared.files[0];
        return exportSingleFallback(single, single.name, env);
      }
      return {
        status: 'error',
        message: 'Не удалось открыть системное меню отправки. Попробуйте сохранить файл вручную.',
      };
    }
  }

  if (prepared.files.length > 1) {
    return {
      status: 'fallback-per-file',
      reason:
        'Браузер не поддерживает отправку нескольких файлов сразу. Выгрузите снимки по одному.',
    };
  }

  const single = prepared.files[0];
  return exportSingleFallback(single, single.name, env);
}
