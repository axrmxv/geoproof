import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureTimestamp } from '../../src/capture/time';
import { ATTRIBUTION, CAPTURE_CONFIG } from '../../src/config/constants';
import {
  canvasToBlob,
  captureVideoToCanvas,
  computeTargetDimensions,
  MAX_CANVAS_AREA_PX,
  releaseCanvas,
  SingleCanvasPool,
} from '../../src/imaging/canvas-pool';
import { renderStampedJpegAndThumbnail } from '../../src/imaging/renderer';

function createMock2dContext() {
  return {
    font: '',
    fillStyle: '',
    textAlign: 'left',
    textBaseline: 'top',
    imageSmoothingEnabled: false,
    imageSmoothingQuality: 'low',
    save: vi.fn(),
    restore: vi.fn(),
    fillRect: vi.fn(),
    fillText: vi.fn(),
    drawImage: vi.fn(),
    measureText: vi.fn((text: string) => ({ width: text.length * 10 })),
  } as unknown as CanvasRenderingContext2D;
}

describe('imaging module', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('computeTargetDimensions', () => {
    it('масштабирует крупные кадры до <= 2560 px без превышения лимита площади 16_777_216 px', () => {
      const cases: ReadonlyArray<{
        input: readonly [number, number];
        expected: readonly [number, number];
      }> = [
        { input: [4032, 3024], expected: [2560, 1920] },
        { input: [5000, 3750], expected: [2560, 1920] },
        { input: [1920, 1080], expected: [1920, 1080] },
        { input: [1280, 720], expected: [1280, 720] },
        { input: [720, 1280], expected: [720, 1280] },
      ];

      for (const { input, expected } of cases) {
        const [vw, vh] = input;
        const dims = computeTargetDimensions(vw, vh);

        expect(dims.width).toBe(expected[0]);
        expect(dims.height).toBe(expected[1]);
        expect(Math.max(dims.width, dims.height)).toBeLessThanOrEqual(
          CAPTURE_CONFIG.MAX_LONG_SIDE_PX,
        );
        expect(dims.width * dims.height).toBeLessThanOrEqual(MAX_CANVAS_AREA_PX);
        expect(dims.width).toBeLessThanOrEqual(vw);
        expect(dims.height).toBeLessThanOrEqual(vh);
        expect(dims.scale).toBeLessThanOrEqual(1);
      }
    });

    it('ограничивает площадь холста до 16_777_216 px даже при большом maxLongSide', () => {
      const dims = computeTargetDimensions(5000, 5000, 5000);
      expect(dims.width * dims.height).toBeLessThanOrEqual(MAX_CANVAS_AREA_PX);
      expect(dims.width).toBe(4096);
      expect(dims.height).toBe(4096);
    });

    it('выбрасывает RangeError при нулевых или некорректных размерах', () => {
      expect(() => computeTargetDimensions(0, 1080)).toThrow(RangeError);
      expect(() => computeTargetDimensions(1920, -10)).toThrow(RangeError);
      expect(() => computeTargetDimensions(Number.NaN, 1080)).toThrow(RangeError);
    });
  });

  describe('releaseCanvas & captureVideoToCanvas', () => {
    it('обнуляет width и height холста при вызове releaseCanvas', () => {
      const canvas = document.createElement('canvas');
      canvas.width = 1920;
      canvas.height = 1080;

      releaseCanvas(canvas);

      expect(canvas.width).toBe(0);
      expect(canvas.height).toBe(0);
    });

    it('переносит весь кадр видео сразу в целевой размер за один drawImage', () => {
      const mockCtx = createMock2dContext();
      const canvas = document.createElement('canvas');
      vi.spyOn(canvas, 'getContext').mockReturnValue(mockCtx);

      const video = document.createElement('video');
      Object.defineProperty(video, 'videoWidth', { value: 4032, configurable: true });
      Object.defineProperty(video, 'videoHeight', { value: 3024, configurable: true });

      const captured = captureVideoToCanvas(video, canvas);

      expect(captured.canvas).toBe(canvas);
      expect(captured.width).toBe(2560);
      expect(captured.height).toBe(1920);
      expect(canvas.width).toBe(2560);
      expect(canvas.height).toBe(1920);
      expect(mockCtx.drawImage).toHaveBeenCalledTimes(1);
      expect(mockCtx.drawImage).toHaveBeenCalledWith(video, 0, 0, 4032, 3024, 0, 0, 2560, 1920);
    });

    it('выбрасывает ошибку при нулевых размерах видео', () => {
      const video = document.createElement('video');
      Object.defineProperty(video, 'videoWidth', { value: 0, configurable: true });
      Object.defineProperty(video, 'videoHeight', { value: 0, configurable: true });

      expect(() => captureVideoToCanvas(video)).toThrow();
    });
  });

  describe('canvasToBlob', () => {
    it('возвращает Blob при успешном кодировании с корректным MIME', async () => {
      const canvas = document.createElement('canvas');
      const expectedBlob = new Blob(['jpeg-data'], { type: 'image/jpeg' });
      vi.spyOn(canvas, 'toBlob').mockImplementation((cb) => {
        cb(expectedBlob);
      });

      const result = await canvasToBlob(canvas, 'image/jpeg', 0.92);
      expect(result).toBe(expectedBlob);
    });

    it('отклоняет промис при null, пустом Blob или неверном MIME-типе', async () => {
      const canvas = document.createElement('canvas');

      vi.spyOn(canvas, 'toBlob').mockImplementationOnce((cb) => cb(null));
      await expect(canvasToBlob(canvas, 'image/jpeg', 0.92)).rejects.toThrow();

      vi.spyOn(canvas, 'toBlob').mockImplementationOnce((cb) =>
        cb(new Blob([], { type: 'image/jpeg' })),
      );
      await expect(canvasToBlob(canvas, 'image/jpeg', 0.92)).rejects.toThrow();

      vi.spyOn(canvas, 'toBlob').mockImplementationOnce((cb) =>
        cb(new Blob(['png-data'], { type: 'image/png' })),
      );
      await expect(canvasToBlob(canvas, 'image/jpeg', 0.92)).rejects.toThrow();
    });
  });

  describe('SingleCanvasPool', () => {
    it('гарантирует не более одного активного холста и всегда вызывает releaseCanvas в finally', async () => {
      const sharedCanvas = document.createElement('canvas');
      const createCanvas = vi.fn(() => sharedCanvas);
      const pool = new SingleCanvasPool(createCanvas);

      expect(pool.isBusy()).toBe(false);

      let activeWorkers = 0;
      let maxActiveWorkers = 0;
      const order: string[] = [];

      const task1 = pool.acquireExclusive(async (canvas) => {
        expect(pool.isBusy()).toBe(true);
        expect(canvas).toBe(sharedCanvas);
        activeWorkers += 1;
        maxActiveWorkers = Math.max(maxActiveWorkers, activeWorkers);
        canvas.width = 1920;
        canvas.height = 1080;
        order.push('start-1');
        await new Promise((resolve) => setTimeout(resolve, 15));
        order.push('end-1');
        activeWorkers -= 1;
        return 'first';
      });

      const task2 = pool.acquireExclusive(async (canvas) => {
        expect(pool.isBusy()).toBe(true);
        expect(canvas).toBe(sharedCanvas);
        // Перед началом второй задачи холст должен быть сброшен в 0x0
        expect(canvas.width).toBe(0);
        expect(canvas.height).toBe(0);
        activeWorkers += 1;
        maxActiveWorkers = Math.max(maxActiveWorkers, activeWorkers);
        canvas.width = 1280;
        canvas.height = 720;
        order.push('start-2');
        activeWorkers -= 1;
        return 'second';
      });

      const results = await Promise.all([task1, task2]);

      expect(results).toEqual(['first', 'second']);
      expect(maxActiveWorkers).toBe(1);
      expect(order).toEqual(['start-1', 'end-1', 'start-2']);
      expect(createCanvas).toHaveBeenCalledTimes(1);
      expect(sharedCanvas.width).toBe(0);
      expect(sharedCanvas.height).toBe(0);
      expect(pool.isBusy()).toBe(false);
    });

    it('освобождает холст и сбрасывает занятость даже при исключении внутри операции', async () => {
      const sharedCanvas = document.createElement('canvas');
      const pool = new SingleCanvasPool(() => sharedCanvas);

      await expect(
        pool.acquireExclusive(async (canvas) => {
          canvas.width = 2560;
          canvas.height = 1920;
          throw new Error('encode failed');
        }),
      ).rejects.toThrow('encode failed');

      expect(sharedCanvas.width).toBe(0);
      expect(sharedCanvas.height).toBe(0);
      expect(pool.isBusy()).toBe(false);
    });
  });

  describe('renderStampedJpegAndThumbnail', () => {
    it('декодирует чистый кадр, рисует штамп, кодирует JPEG 0.92 + миниатюру 0.8 и освобождает ресурсы', async () => {
      const closeMock = vi.fn();
      const fakeBitmap = {
        width: 4032,
        height: 3024,
        close: closeMock,
      } as unknown as ImageBitmap;

      vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(fakeBitmap));

      const mainCanvas = document.createElement('canvas');
      const mainCtx = createMock2dContext();
      vi.spyOn(mainCanvas, 'getContext').mockReturnValue(mainCtx);
      const mainJpegBlob = new Blob(['stamped-jpeg'], { type: 'image/jpeg' });
      const mainToBlobSpy = vi
        .spyOn(mainCanvas, 'toBlob')
        .mockImplementation((cb) => cb(mainJpegBlob));

      const thumbCanvas = document.createElement('canvas');
      const thumbCtx = createMock2dContext();
      vi.spyOn(thumbCanvas, 'getContext').mockReturnValue(thumbCtx);
      const thumbJpegBlob = new Blob(['thumb-jpeg'], { type: 'image/jpeg' });
      const thumbToBlobSpy = vi
        .spyOn(thumbCanvas, 'toBlob')
        .mockImplementation((cb) => cb(thumbJpegBlob));

      const originalCreateElement = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
        if (tagName.toLowerCase() === 'canvas') {
          return thumbCanvas;
        }
        return originalCreateElement(tagName);
      }) as unknown as typeof document.createElement);

      const pool = new SingleCanvasPool(() => mainCanvas);
      const cleanBlob = new Blob(['clean-png'], { type: 'image/png' });

      const result = await renderStampedJpegAndThumbnail(
        cleanBlob,
        {
          timestamp: captureTimestamp(new Date(2026, 11, 21, 9, 41, 8, 0)),
          position: {
            latitude: 55.68342,
            longitude: 37.53018,
            accuracy: 18,
            timestamp: 1_700_000_000_000,
            receivedAtEpochMs: 1_700_000_000_010,
          },
          addressStatus: 'resolved',
          address: {
            displayText: 'Москва, ул. Строителей, 12',
            city: 'Москва',
            street: 'ул. Строителей',
            housenumber: '12',
            attributionText: ATTRIBUTION.BASE_STAMP_TEXT,
          },
        },
        pool,
      );

      expect(result).toEqual({
        jpegBlob: mainJpegBlob,
        thumbnailBlob: thumbJpegBlob,
        width: 2560,
        height: 1920,
      });

      expect(closeMock).toHaveBeenCalledTimes(1);
      expect(mainToBlobSpy).toHaveBeenCalledWith(
        expect.any(Function),
        'image/jpeg',
        CAPTURE_CONFIG.FINAL_JPEG_QUALITY,
      );
      expect(thumbToBlobSpy).toHaveBeenCalledWith(
        expect.any(Function),
        'image/jpeg',
        CAPTURE_CONFIG.THUMBNAIL_JPEG_QUALITY,
      );
      // Миниатюра строится из готового основного холста со штампом
      expect(thumbCtx.drawImage).toHaveBeenCalledWith(
        mainCanvas,
        0,
        0,
        2560,
        1920,
        0,
        0,
        420,
        315,
      );
      // Оба холста освобождены в finally
      expect(mainCanvas.width).toBe(0);
      expect(mainCanvas.height).toBe(0);
      expect(thumbCanvas.width).toBe(0);
      expect(thumbCanvas.height).toBe(0);
      expect(pool.isBusy()).toBe(false);
    });
  });
});
