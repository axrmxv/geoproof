import { readFile } from 'node:fs/promises';
import { expect, test, type Request } from '@playwright/test';
import {
  analyzeJpegInBrowser,
  computeSha256Hex,
  getCacheStorageEntries,
  getExpectedFrameColor,
  getIdbSnapshot,
  getPhotoSha256Map,
  getSyntheticShareCalls,
  installSyntheticDevice,
  isRgbClose,
  setSyntheticFrame,
  setSyntheticPosition,
  waitForServiceWorkerActivated,
} from './helpers/synthetic-device';

function isPhotoUploadRequest(req: Request): boolean {
  const method = req.method().toUpperCase();
  const headers = req.headers();
  const contentType = (headers['content-type'] ?? '').toLowerCase();
  if (
    contentType.includes('image/jpeg') ||
    contentType.includes('image/png') ||
    contentType.includes('multipart/form-data')
  ) {
    return true;
  }
  if (method === 'POST' || method === 'PUT') {
    const body = req.postDataBuffer();
    if (body && body.length > 10_000) {
      return true;
    }
  }
  return false;
}

test.describe('Сценарий 1: серия из 10 кадров, штампы, экспорт, удаление и холодный запуск офлайн', () => {
  test('10 уникальных кадров, проверка JPEG, отмена share, скачивание, офлайн и контроль сети', async ({
    page,
    context,
  }) => {
    test.setTimeout(90_000);

    const geocoderRequests: string[] = [];
    const photoUploadRequests: string[] = [];

    page.on('request', (req) => {
      const url = req.url();
      if (url.includes('/geocoder/address')) {
        geocoderRequests.push(url);
      }
      if (isPhotoUploadRequest(req)) {
        photoUploadRequests.push(`${req.method()} ${url}`);
      }
    });

    await installSyntheticDevice(page, {
      width: 1280,
      height: 720,
      initialFrameIndex: 1,
      initialPosition: { lat: 55.681, lon: 37.531, accuracy: 11 },
      shareBehavior: 'abort',
    });

    await page.goto('/', { waitUntil: 'load' });

    // 1. Первый экран (онбординг): кнопка «Открыть камеру», адрес выключен по умолчанию
    const openCameraBtn = page.getByRole('button', { name: 'Открыть камеру' });
    await expect(openCameraBtn).toBeVisible();

    const addressSwitch = page.getByRole('switch', { name: 'Определять адрес' });
    await expect(addressSwitch).toBeVisible();
    await expect(addressSwitch).not.toBeChecked();

    // 2. Переход в камеру и ожидание готовности видеопотока и GPS
    await openCameraBtn.click();

    const shutterBtn = page.getByRole('button', { name: 'Сделать снимок' });
    await expect(shutterBtn).toBeVisible();
    await expect(shutterBtn).toBeEnabled();
    await expect(page.getByText(/Точность ±\d+ м/)).toBeVisible();
    const liveStamp = page.getByRole('region', { name: 'Данные съёмки' });
    await expect(liveStamp.getByRole('switch', { name: 'Геоданные' })).toBeChecked();
    await expect(liveStamp).toContainText(/\d{2}\.\d{2}\.\d{4}\s+\d{2}:\d{2}:\d{2}\s+UTC[+-]\d{2}:\d{2}/);

    // 3. Серия из 10 уникальных кадров с разными цветами и координатами
    for (let i = 1; i <= 10; i += 1) {
      const accuracy = 10 + i;
      await setSyntheticFrame(page, i);
      await setSyntheticPosition(page, {
        lat: 55.68 + i * 0.001,
        lon: 37.53 + i * 0.001,
        accuracy,
      });

      await expect(page.getByText(`Точность ±${accuracy} м`)).toBeVisible();
      await expect(liveStamp.getByText(`Широта ${(55.68 + i * 0.001).toFixed(6)}`)).toBeVisible();
      await expect(liveStamp.getByText(`Долгота ${(37.53 + i * 0.001).toFixed(6)}`)).toBeVisible();
      await expect(shutterBtn).toBeEnabled();
      await shutterBtn.click();

      await expect
        .poll(
          async () => {
            const snap = await getIdbSnapshot(page);
            return {
              photos: snap.photos.length,
              drafts: snap.draftIds.length,
            };
          },
          { timeout: 15_000 },
        )
        .toEqual({ photos: i, drafts: 0 });
    }

    await expect(page.getByText('Сохранено в GeoProof')).toBeVisible();

    // 4. Проверка IndexedDB: 10 уникальных записей, 10 JPEG, 10 миниатюр, 0 черновиков
    const snapshotAfter10 = await getIdbSnapshot(page);
    expect(snapshotAfter10.photos).toHaveLength(10);
    expect(snapshotAfter10.imageIds).toHaveLength(10);
    expect(snapshotAfter10.thumbnailIds).toHaveLength(10);
    expect(snapshotAfter10.draftIds).toHaveLength(0);

    const uniquePhotoIds = new Set(snapshotAfter10.photos.map((p) => p.id));
    expect(uniquePhotoIds.size).toBe(10);

    const shaMap = await getPhotoSha256Map(page);
    const uniqueHashes = new Set(Object.values(shaMap).map((d) => d.sha256));
    expect(uniqueHashes.size).toBe(10);

    // Независимое декодирование всех 10 JPEG и проверка штампа + соответствия кадрам #1..#10
    for (let i = 0; i < snapshotAfter10.photos.length; i += 1) {
      const photo = snapshotAfter10.photos[i];
      const digest = shaMap[photo.id];
      expect(digest).toBeDefined();
      expect(digest.type).toBe('image/jpeg');
      expect(digest.magicHex.startsWith('ffd8')).toBe(true);

      const analysis = await analyzeJpegInBrowser(page, { photoId: photo.id });
      expect(analysis.width).toBe(1280);
      expect(analysis.height).toBe(720);
      expect(Math.max(analysis.width, analysis.height)).toBeLessThanOrEqual(2560);
      expect(analysis.magicHex.startsWith('ffd8')).toBe(true);

      // Центральная полоса соответствует уникальному цвету кадра #(i+1)
      const expectedRgb = getExpectedFrameColor(i + 1);
      expect(
        isRgbClose(analysis.probeRgb, expectedRgb, 48),
        `Кадр #${i + 1}: ожидался цвет ${expectedRgb.join(',')}, получено ${analysis.probeRgb.join(',')}`,
      ).toBe(true);

      // Контрольные угловые квадраты (нижний левый синий, нижний правый жёлтый) — нет обрезки
      expect(isRgbClose(analysis.bottomLeftCornerRgb, [0, 0, 255], 60)).toBe(true);
      expect(isRgbClose(analysis.bottomRightCornerRgb, [255, 255, 0], 60)).toBe(true);

      // В верхней части кадра есть тёмная подложка штампа и светлые пиксели текста
      expect(analysis.stampBandDarkRatio).toBeGreaterThan(0.35);
      expect(analysis.stampBandBrightPixelCount).toBeGreaterThan(40);
    }

    // 5. Галерея, просмотр, отмена navigator.share (AbortError) и скачивание JPEG
    const bottomNav = page.getByRole('navigation', { name: 'Основная навигация' });
    await bottomNav.getByRole('button', { name: 'Галерея' }).click();

    await expect(page.getByRole('heading', { name: 'Галерея' })).toBeVisible();
    const thumbCards = page.locator('button[aria-label^="Открыть снимок "]');
    await expect(thumbCards).toHaveCount(10);

    // Открываем самый свежий (10-й) снимок
    await thumbCards.first().click();
    const viewerDialog = page.getByRole('dialog');
    await expect(viewerDialog).toBeVisible();
    await expect(viewerDialog.getByText('1 из 10')).toBeVisible();

    const newestPhoto = snapshotAfter10.photos[snapshotAfter10.photos.length - 1];
    const shareBtn = viewerDialog.getByRole('button', { name: 'Поделиться / Сохранить' });
    await expect(shareBtn).toBeEnabled();
    await shareBtn.click();

    // AbortError — отмена без ошибки, вызов строго с { files }, локальная копия на месте
    await expect
      .poll(async () => (await getSyntheticShareCalls(page)).length)
      .toBe(1);
    const shareCalls = await getSyntheticShareCalls(page);
    expect(shareCalls[0].keys).toEqual(['files']);
    expect(shareCalls[0].fileCount).toBe(1);
    expect(shareCalls[0].fileNames[0]).toBe(newestPhoto.fileName);
    await expect(viewerDialog.getByRole('alert')).toHaveCount(0);

    // Скачивание JPEG и побайтная проверка с Blob в IndexedDB
    const downloadBtn = viewerDialog.getByRole('button', { name: 'Скачать' });
    await expect(downloadBtn).toBeEnabled();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      downloadBtn.click(),
    ]);
    expect(download.suggestedFilename()).toBe(newestPhoto.fileName);

    const downloadPath = await download.path();
    expect(downloadPath).toBeTruthy();
    const downloadedBytes = await readFile(downloadPath as string);
    expect(downloadedBytes[0]).toBe(0xff);
    expect(downloadedBytes[1]).toBe(0xd8);
    expect(computeSha256Hex(downloadedBytes)).toBe(shaMap[newestPhoto.id].sha256);

    const downloadedAnalysis = await analyzeJpegInBrowser(page, {
      base64: downloadedBytes.toString('base64'),
    });
    expect(downloadedAnalysis.width).toBe(1280);
    expect(downloadedAnalysis.height).toBe(720);
    expect(downloadedAnalysis.stampBandDarkRatio).toBeGreaterThan(0.35);
    expect(downloadedAnalysis.stampBandBrightPixelCount).toBeGreaterThan(40);

    await viewerDialog.getByRole('button', { name: 'Закрыть' }).click();
    await expect(viewerDialog).toBeHidden();

    // 6. Перезагрузка страницы: все 10 снимков восстановлены
    await page.reload({ waitUntil: 'load' });
    await page.getByRole('navigation', { name: 'Основная навигация' }).getByRole('button', { name: 'Галерея' }).click();
    await expect(page.locator('button[aria-label^="Открыть снимок "]')).toHaveCount(10);

    // 7. Холодный запуск офлайн после активации Service Worker
    const swActive = await waitForServiceWorkerActivated(page);
    expect(swActive).toBe(true);

    // Проверяем Cache Storage: нет фотографий и нет ответов геокодера
    const cacheEntries = await getCacheStorageEntries(page);
    expect(cacheEntries.length).toBeGreaterThan(0);
    for (const entry of cacheEntries) {
      expect(entry.url).not.toContain('/geocoder/address');
      expect(entry.url).not.toMatch(/^blob:/i);
      expect(entry.url).not.toContain('GeoProof_');
      expect(entry.contentType.toLowerCase()).not.toContain('image/jpeg');
    }

    await context.setOffline(true);
    try {
      await page.reload({ waitUntil: 'load' });

      // Проверяем статус офлайн и сохранность 10 кадров
      await expect(page.getByLabel('Режим офлайн')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Сделать снимок' })).toBeEnabled();

      // Делаем 11-й снимок офлайн
      await setSyntheticFrame(page, 11);
      await setSyntheticPosition(page, { lat: 55.7012, lon: 37.5512, accuracy: 15 });
      await expect(page.getByText('Точность ±15 м')).toBeVisible();
      await page.getByRole('button', { name: 'Сделать снимок' }).click();

      await expect
        .poll(
          async () => {
            const snap = await getIdbSnapshot(page);
            return { photos: snap.photos.length, drafts: snap.draftIds.length };
          },
          { timeout: 15_000 },
        )
        .toEqual({ photos: 11, drafts: 0 });

      // Открываем галерею офлайн, открываем 11-й кадр и удаляем только его с подтверждением
      await page
        .getByRole('navigation', { name: 'Основная навигация' })
        .getByRole('button', { name: 'Галерея' })
        .click();
      const cardsOffline = page.locator('button[aria-label^="Открыть снимок "]');
      await expect(cardsOffline).toHaveCount(11);

      await cardsOffline.first().click();
      const offlineViewer = page.getByRole('dialog');
      await expect(offlineViewer).toBeVisible();

      await offlineViewer.getByRole('button', { name: 'Удалить' }).click();
      const deleteDialog = page.getByRole('alertdialog');
      await expect(deleteDialog).toBeVisible();
      await deleteDialog.getByRole('button', { name: 'Подтвердить удаление' }).click();

      await expect(deleteDialog).toBeHidden();
      await expect
        .poll(async () => (await getIdbSnapshot(page)).photos.length)
        .toBe(10);

      // Закрываем полноэкранный просмотр перед переходом по нижней навигации
      if (await offlineViewer.isVisible()) {
        await offlineViewer.getByRole('button', { name: 'Закрыть' }).click();
        await expect(offlineViewer).toBeHidden();
      }
    } finally {
      await context.setOffline(false);
    }

    // Возврат в сеть: проверяем, что старые координаты НЕ отправляются в DaData
    await page
      .getByRole('navigation', { name: 'Основная навигация' })
      .getByRole('button', { name: 'Камера' })
      .click();
    await expect(page.getByRole('button', { name: 'Сделать снимок' })).toBeVisible();

    const finalSnapshot = await getIdbSnapshot(page);
    expect(finalSnapshot.photos).toHaveLength(10);
    expect(finalSnapshot.imageIds).toHaveLength(10);
    expect(finalSnapshot.thumbnailIds).toHaveLength(10);
    expect(finalSnapshot.draftIds).toHaveLength(0);

    // Контроль сети: 0 запросов к DaData и 0 отправок фотографий
    expect(geocoderRequests).toEqual([]);
    expect(photoUploadRequests).toEqual([]);
  });
});
