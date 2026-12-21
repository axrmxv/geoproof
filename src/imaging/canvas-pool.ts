import { CAPTURE_CONFIG } from '../config/constants';

/** Аппаратный предел площади одного canvas в iOS WebKit (4096 × 4096 пикселей). */
export const MAX_CANVAS_AREA_PX = 16_777_216;

export interface TargetDimensions {
  width: number;
  height: number;
  scale: number;
}

/**
 * Вычисляет целевые размеры холста без увеличения исходного кадра,
 * с ограничением длинной стороны (по умолчанию 2560 px) и общей площади (≤ 16 777 216 px).
 */
export function computeTargetDimensions(
  videoWidth: number,
  videoHeight: number,
  maxLongSide: number = CAPTURE_CONFIG.MAX_LONG_SIDE_PX,
): TargetDimensions {
  if (
    !Number.isFinite(videoWidth) ||
    !Number.isFinite(videoHeight) ||
    videoWidth <= 0 ||
    videoHeight <= 0
  ) {
    throw new RangeError(
      `Некорректные исходные размеры кадра: ${videoWidth}×${videoHeight}`,
    );
  }

  if (!Number.isFinite(maxLongSide) || maxLongSide <= 0) {
    throw new RangeError(`Некорректное ограничение длинной стороны: ${maxLongSide}`);
  }

  const longSide = Math.max(videoWidth, videoHeight);
  let scale = Math.min(1, maxLongSide / longSide);

  const projectedArea = videoWidth * scale * (videoHeight * scale);
  if (projectedArea > MAX_CANVAS_AREA_PX) {
    scale = Math.min(scale, Math.sqrt(MAX_CANVAS_AREA_PX / (videoWidth * videoHeight)));
  }

  let width = Math.max(1, Math.min(Math.floor(videoWidth), Math.round(videoWidth * scale)));
  let height = Math.max(1, Math.min(Math.floor(videoHeight), Math.round(videoHeight * scale)));

  const currentLongSide = Math.max(width, height);
  if (currentLongSide > maxLongSide) {
    const fixScale = maxLongSide / currentLongSide;
    width = Math.max(1, Math.floor(width * fixScale));
    height = Math.max(1, Math.floor(height * fixScale));
  }

  if (width * height > MAX_CANVAS_AREA_PX) {
    const areaScale = Math.sqrt(MAX_CANVAS_AREA_PX / (width * height));
    width = Math.max(1, Math.floor(width * areaScale));
    height = Math.max(1, Math.floor(height * areaScale));
  }

  return {
    width,
    height,
    scale,
  };
}

/**
 * Безопасно освобождает буфер пикселей холста обнулением ширины и высоты.
 */
export function releaseCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

/**
 * Копирует всё поле зрения видео сразу в целевой размер за один вызов drawImage
 * без создания промежуточного холста исходного разрешения.
 */
export function captureVideoToCanvas(
  video: HTMLVideoElement,
  targetCanvas?: HTMLCanvasElement,
  maxLongSide: number = CAPTURE_CONFIG.MAX_LONG_SIDE_PX,
): { canvas: HTMLCanvasElement; width: number; height: number } {
  const vw = video.videoWidth;
  const vh = video.videoHeight;

  if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) {
    throw new Error('Видеокадр недоступен: нулевые размеры видео.');
  }

  const { width, height } = computeTargetDimensions(vw, vh, maxLongSide);
  const canvas = targetCanvas ?? document.createElement('canvas');

  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    releaseCanvas(canvas);
    throw new Error('Не удалось получить 2D-контекст холста для захвата кадра.');
  }

  ctx.imageSmoothingEnabled = true;
  if ('imageSmoothingQuality' in ctx) {
    ctx.imageSmoothingQuality = 'high';
  }

  ctx.drawImage(video, 0, 0, vw, vh, 0, 0, width, height);

  return { canvas, width, height };
}

/**
 * Кодирует содержимое холста в Blob и проверяет ненулевой размер и соответствие MIME-типа.
 */
export function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality?: number,
): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    if (typeof canvas.toBlob !== 'function') {
      reject(new Error('Метод canvas.toBlob недоступен в этом браузере.'));
      return;
    }

    try {
      canvas.toBlob(
        (blob) => {
          if (blob === null) {
            reject(new Error(`Не удалось закодировать изображение в формат ${mimeType}: пустой результат.`));
            return;
          }

          if (blob.size === 0) {
            reject(new Error(`Не удалось закодировать изображение в формат ${mimeType}: нулевой размер.`));
            return;
          }

          if (blob.type !== '' && blob.type.toLowerCase() !== mimeType.toLowerCase()) {
            reject(
              new Error(
                `Неожиданный MIME-тип закодированного изображения: ожидался ${mimeType}, получен ${blob.type}.`,
              ),
            );
            return;
          }

          resolve(blob);
        },
        mimeType,
        quality,
      );
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/**
 * Гарантирует, что в окне одновременно используется не более одного полноразмерного холста.
 * Если пул свободен, переданная функция начинает работу синхронно до первого await.
 * После завершения (или ошибки) холст всегда освобождается через releaseCanvas.
 */
export class SingleCanvasPool {
  private canvas: HTMLCanvasElement | null = null;
  private activeCount = 0;
  private tail: Promise<void> = Promise.resolve();
  private readonly createCanvas: () => HTMLCanvasElement;
  private readonly listeners = new Set<(busy: boolean) => void>();

  constructor(createCanvas?: () => HTMLCanvasElement) {
    this.createCanvas = createCanvas ?? (() => document.createElement('canvas'));
  }

  isBusy(): boolean {
    return this.activeCount > 0;
  }

  subscribe(listener: (busy: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(busy: boolean): void {
    for (const listener of this.listeners) {
      try {
        listener(busy);
      } catch {
        // Ошибка отдельного подписчика не должна прерывать уведомление остальных.
      }
    }
  }

  acquireExclusive<T>(fn: (canvas: HTMLCanvasElement) => Promise<T>): Promise<T> {
    const canRunImmediately = this.activeCount === 0;
    const wasBusy = this.activeCount > 0;
    this.activeCount += 1;
    if (!wasBusy) {
      this.notify(true);
    }

    const run = async (): Promise<T> => {
      let currentCanvas: HTMLCanvasElement | null = null;
      try {
        if (!this.canvas) {
          this.canvas = this.createCanvas();
        }
        currentCanvas = this.canvas;
        return await fn(currentCanvas);
      } finally {
        if (currentCanvas) {
          releaseCanvas(currentCanvas);
        }
        this.activeCount = Math.max(0, this.activeCount - 1);
        if (this.activeCount === 0) {
          this.notify(false);
        }
      }
    };

    const resultPromise = canRunImmediately ? run() : this.tail.then(() => run());
    this.tail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }
}
