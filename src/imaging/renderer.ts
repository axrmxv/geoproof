import { CAPTURE_CONFIG } from '../config/constants';
import type { StampInput } from '../types/geoproof';
import {
  canvasToBlob,
  computeTargetDimensions,
  releaseCanvas,
  SingleCanvasPool,
} from './canvas-pool';
import { computeStampLayout, type StampLayout } from './stamp-layout';

export interface DecodedDrawable {
  source: CanvasImageSource;
  width: number;
  height: number;
  close: () => void;
}

export interface RenderedPhotoResult {
  jpegBlob: Blob;
  thumbnailBlob: Blob;
  width: number;
  height: number;
}

const defaultCanvasPool = new SingleCanvasPool();

function decodeViaImageElement(blob: Blob): Promise<DecodedDrawable> {
  return new Promise<DecodedDrawable>((resolve, reject) => {
    if (typeof Image === 'undefined' || typeof URL.createObjectURL !== 'function') {
      reject(new Error('Декодирование изображения недоступно в текущем окружении.'));
      return;
    }

    const objectUrl = URL.createObjectURL(blob);
    let revoked = false;
    const revokeOnce = (): void => {
      if (!revoked) {
        revoked = true;
        URL.revokeObjectURL(objectUrl);
      }
    };

    const img = new Image();
    img.decoding = 'async';

    img.onload = () => {
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      if (width <= 0 || height <= 0) {
        revokeOnce();
        reject(new Error('Декодированное изображение имеет нулевые размеры.'));
        return;
      }

      resolve({
        source: img,
        width,
        height,
        close: revokeOnce,
      });
    };

    img.onerror = () => {
      revokeOnce();
      reject(new Error('Не удалось декодировать исходный кадр через HTMLImageElement.'));
    };

    img.src = objectUrl;
  });
}

/**
 * Декодирует Blob чистого кадра в рисуемый источник.
 * Предпочитает createImageBitmap (с закрытием через .close()),
 * при недоступности использует fallback через HTMLImageElement и Object URL.
 */
export async function decodeBlobToDrawable(blob: Blob): Promise<DecodedDrawable> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob);
      let closed = false;
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close: () => {
          if (!closed) {
            closed = true;
            bitmap.close();
          }
        },
      };
    } catch (bitmapError) {
      if (typeof Image === 'undefined' || typeof URL.createObjectURL !== 'function') {
        throw bitmapError;
      }
    }
  }

  return decodeViaImageElement(blob);
}

/**
 * Наносит полупрозрачную тёмную подложку, тонкую нижнюю границу и текст штампа
 * поверх изображения на 2D-контексте холста.
 */
export function drawStampOnContext(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  input: StampInput,
): StampLayout {
  const layout = computeStampLayout(width, height, input, (text, font) => {
    ctx.font = font;
    return ctx.measureText(text).width;
  });

  ctx.save();
  try {
    // Тёмная полупрозрачная подложка
    ctx.fillStyle = 'rgba(10, 14, 20, 0.94)';
    ctx.fillRect(layout.boxX, layout.boxY, layout.boxWidth, layout.boxHeight);

    // Тонкая нижняя граница подложки
    ctx.fillStyle = 'rgba(255, 255, 255, 0.18)';
    const borderHeight = Math.max(1, Math.round(height * 0.001));
    ctx.fillRect(layout.boxX, layout.boxY + layout.boxHeight - borderHeight, layout.boxWidth, borderHeight);

    // Читаемый текст штампа
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';

    for (const line of layout.lines) {
      ctx.font = line.font;
      ctx.fillStyle = line.color;
      ctx.fillText(line.text, line.x, line.y);
    }
  } finally {
    ctx.restore();
  }

  return layout;
}

/**
 * Рендерит итоговый JPEG (качество 0.92, длинная сторона ≤ 2560 px без увеличения)
 * со штампом и миниатюру (≤ 420 px, JPEG 0.8), построенную из готового кадра со штампом.
 * Гарантирует освобождение обоих холстов и закрытие ImageBitmap в finally.
 */
export async function renderStampedJpegAndThumbnail(
  cleanBlob: Blob,
  stampInput: StampInput,
  canvasPool?: SingleCanvasPool,
): Promise<RenderedPhotoResult> {
  const pool = canvasPool ?? defaultCanvasPool;

  return pool.acquireExclusive(async (canvas) => {
    const drawable = await decodeBlobToDrawable(cleanBlob);

    try {
      const { width, height } = computeTargetDimensions(
        drawable.width,
        drawable.height,
        CAPTURE_CONFIG.MAX_LONG_SIDE_PX,
      );

      canvas.width = width;
      canvas.height = height;

      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Не удалось получить 2D-контекст для рендера итогового JPEG.');
      }

      ctx.imageSmoothingEnabled = true;
      if ('imageSmoothingQuality' in ctx) {
        ctx.imageSmoothingQuality = 'high';
      }

      ctx.drawImage(drawable.source, 0, 0, drawable.width, drawable.height, 0, 0, width, height);
      // Освобождаем ImageBitmap сразу после переноса на холст для снижения пика RAM
      drawable.close();

      drawStampOnContext(ctx, width, height, stampInput);

      const jpegBlob = await canvasToBlob(
        canvas,
        'image/jpeg',
        CAPTURE_CONFIG.FINAL_JPEG_QUALITY,
      );

      const thumbDims = computeTargetDimensions(
        width,
        height,
        CAPTURE_CONFIG.THUMBNAIL_MAX_SIDE_PX,
      );

      const thumbCanvas = document.createElement('canvas');
      let thumbnailBlob: Blob;
      try {
        thumbCanvas.width = thumbDims.width;
        thumbCanvas.height = thumbDims.height;

        const thumbCtx = thumbCanvas.getContext('2d');
        if (!thumbCtx) {
          throw new Error('Не удалось получить 2D-контекст для рендера миниатюры.');
        }

        thumbCtx.imageSmoothingEnabled = true;
        if ('imageSmoothingQuality' in thumbCtx) {
          thumbCtx.imageSmoothingQuality = 'high';
        }

        thumbCtx.drawImage(
          canvas,
          0,
          0,
          width,
          height,
          0,
          0,
          thumbDims.width,
          thumbDims.height,
        );

        thumbnailBlob = await canvasToBlob(
          thumbCanvas,
          'image/jpeg',
          CAPTURE_CONFIG.THUMBNAIL_JPEG_QUALITY,
        );
      } finally {
        releaseCanvas(thumbCanvas);
      }

      return {
        jpegBlob,
        thumbnailBlob,
        width,
        height,
      };
    } finally {
      drawable.close();
    }
  });
}
