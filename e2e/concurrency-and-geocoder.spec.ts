import { expect, test } from '@playwright/test';
import {
  analyzeJpegInBrowser,
  getIdbSnapshot,
  holdDraftWebLock,
  installSyntheticDevice,
  releaseDraftWebLock,
  seedInterruptedDraft,
  setSyntheticPosition,
  triggerSyntheticGeoError,
} from './helpers/synthetic-device';

function addressResponse(house = '12') {
  return {
    suggestions: [{
      value: `Москва, ул. Строителей, ${house}`,
      data: { city: 'Москва', street_with_type: 'ул. Строителей', house },
    }],
  };
}

test.describe('Сценарий 2: конкурентность двух окон, восстановление черновика, геокодер и мобильные цели касания', () => {
  test('восстановление прерванного черновика после перезапуска без повторного запроса адреса', async ({
    page,
  }) => {
    let requests = 0;
    await page.route('**/geocoder/address*', async (route) => {
      requests++;
      await route.abort();
    });

    await installSyntheticDevice(page);
    await page.goto('/', { waitUntil: 'load' });
    await expect(page.getByRole('button', { name: 'Открыть камеру' })).toBeVisible();

    // Имитируем падение процесса сразу после транзакции A до финализации B
    await seedInterruptedDraft(page, {
      id: 'e2e-recovered-draft-1',
      frameIndex: 4,
      addressMode: 'enabled',
      position: { lat: 55.751244, lon: 37.618423, accuracy: 14 },
    });

    const beforeReload = await getIdbSnapshot(page);
    expect(beforeReload.draftIds).toContain('e2e-recovered-draft-1');
    expect(beforeReload.photos).toHaveLength(0);

    // Перезагрузка запускает локальное восстановление без обращений к DaData
    await page.reload({ waitUntil: 'load' });

    await expect
      .poll(
        async () => {
          const snap = await getIdbSnapshot(page);
          return {
            draftCount: snap.draftIds.length,
            photoIds: snap.photos.map((p) => p.id),
            imageIds: snap.imageIds,
            thumbIds: snap.thumbnailIds,
          };
        },
        { timeout: 15_000 },
      )
      .toEqual({
        draftCount: 0,
        photoIds: ['e2e-recovered-draft-1'],
        imageIds: ['e2e-recovered-draft-1'],
        thumbIds: ['e2e-recovered-draft-1'],
      });

    const afterRecovery = await getIdbSnapshot(page);
    expect(afterRecovery.photos[0].addressStatus).toBe('unavailable');
    expect(afterRecovery.photos[0].recovered).toBe(true);
    expect(requests).toBe(0);

    const analysis = await analyzeJpegInBrowser(page, {
      photoId: 'e2e-recovered-draft-1',
    });
    expect(analysis.magicHex.startsWith('ffd8')).toBe(true);
    expect(analysis.width).toBe(1280);
    expect(analysis.height).toBe(720);
    expect(analysis.stampBandDarkRatio).toBeGreaterThan(0.35);
    expect(analysis.stampBandBrightPixelCount).toBeGreaterThan(40);
  });

  test('два окна и один черновик (P1-2): блокировка Web Locks защищает активный черновик от второго окна', async ({
    page,
    context,
  }) => {
    let requests = 0;
    await context.route('**/geocoder/address*', async (route) => {
      requests++;
      await route.abort();
    });

    await installSyntheticDevice(page);
    await page.goto('/', { waitUntil: 'load' });
    await expect(page.getByRole('button', { name: 'Открыть камеру' })).toBeVisible();

    const draftId = 'e2e-locked-draft-1';
    const lockAcquired = await holdDraftWebLock(page, draftId);
    expect(lockAcquired).toBe(true);

    // Записываем черновик, пока окно 1 удерживает эксклюзивную блокировку geoproof:draft:<id>
    await seedInterruptedDraft(page, {
      id: draftId,
      frameIndex: 6,
      addressMode: 'enabled',
      position: { lat: 55.702, lon: 37.542, accuracy: 16 },
    });

    // Открываем второе окно в том же контексте: оно запускает recoverDrafts() при старте,
    // но должно пропустить заблокированный черновик окна 1.
    const page2 = await context.newPage();
    try {
      await installSyntheticDevice(page2);
      await page2.goto('/', { waitUntil: 'load' });
      await expect(
        page2.getByRole('navigation', { name: 'Основная навигация' }),
      ).toBeVisible();

      // Перезагружаем окно 2, пока окно 1 удерживает блокировку, чтобы гарантированно
      // пройти полный цикл старта и recoverDrafts() при занятом черновике.
      await page2.reload({ waitUntil: 'load' });
      await expect(page2.getByRole('button', { name: 'Открыть камеру' })).toBeVisible();

      const whileLocked = await getIdbSnapshot(page2);
      expect(whileLocked.draftIds).toContain(draftId);
      expect(whileLocked.photos.find((p) => p.id === draftId)).toBeUndefined();

      // Имитируем освобождение блокировки / закрытие первого окна после транзакции A
      await releaseDraftWebLock(page, draftId);
      await page.close();

      // Повторный запуск восстановления во втором окне финализирует черновик ровно один раз без сети
      await page2.reload({ waitUntil: 'load' });

      await expect
        .poll(
          async () => {
            const snap = await getIdbSnapshot(page2);
            return {
              draftIds: snap.draftIds,
              photoIds: snap.photos.map((p) => p.id),
            };
          },
          { timeout: 15_000 },
        )
        .toEqual({
          draftIds: [],
          photoIds: [draftId],
        });

      expect(requests).toBe(0);
    } finally {
      if (!page2.isClosed()) {
        await page2.close();
      }
    }
  });

  test('отключение геоданных действует на серию, а выбор при низкой точности только на один кадр', async ({
    page, context,
  }) => {
    let requests = 0;
    await context.route('**/geocoder/address*', async (route) => {
      requests++;
      await route.fulfill({ json: addressResponse() });
    });
    const position = { lat: 55.68342, lon: 37.53018, accuracy: 12 };
    await installSyntheticDevice(page, { initialPosition: position });
    await page.goto('/');
    const address = page.getByRole('switch', { name: 'Определять адрес' });
    await expect(address).toBeVisible();
    const hasKey = await address.isEnabled();
    if (hasKey) {
      await address.click();
      await expect(address).toBeChecked();
    }
    await page.getByRole('button', { name: 'Открыть камеру' }).click();
    await expect(page.getByText('Точность ±12 м')).toBeVisible();
    const geo = page.getByRole('switch', { name: 'Геоданные' });
    await expect(geo).toBeChecked();
    await geo.click();
    await expect(geo).not.toBeChecked();
    await expect(page.getByText('Точность ±12 м')).toBeHidden();
    await expect(page.getByText(/Широта/)).toBeHidden();
    const watches = () => page.evaluate(() =>
      (globalThis as unknown as { __geoproofTest: { getActiveWatchCount(): number } })
        .__geoproofTest.getActiveWatchCount());
    await expect.poll(watches).toBe(0);
    const photos = async () => (await getIdbSnapshot(page)).photos;
    const shutter = page.getByRole('button', { name: 'Сделать снимок' });
    for (const n of [1, 2]) {
      await shutter.click();
      await expect.poll(photos).toHaveLength(n);
      await expect(geo).not.toBeChecked();
    }

    await setSyntheticPosition(page, { ...position, accuracy: 85 });
    await geo.click();
    await expect.poll(watches).toBe(1);
    await expect(page.getByText('Низкая точность ±85 м')).toBeVisible();
    await shutter.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await setSyntheticPosition(page, position);
    await dialog.getByRole('button', { name: 'Сохранить без геоданных' }).click();
    await expect.poll(photos).toHaveLength(3);
    for (const photo of await photos()) {
      expect(photo).toMatchObject({ position: null, addressStatus: 'no-coords', addressText: null });
      expect(photo.capturedAtEpochMs).toBeGreaterThan(0);
    }
    expect(requests).toBe(0);

    await expect(geo).toBeChecked();
    await expect(page.getByText('Точность ±12 м')).toBeVisible();
    await shutter.click();
    await expect.poll(photos).toHaveLength(4);
    expect((await photos())[3].position).toMatchObject({
      latitude: position.lat, longitude: position.lon,
    });
    expect(requests).toBe(hasKey ? 1 : 0);
  });

  test('DaData: задержка 1200 мс в двух окнах и отзыв согласия между вкладками (или строгий локальный режим без ключа)', async ({
    page,
    context,
  }) => {
    let requests = 0;
    const secondGeocoderGate: { release: (() => void) | null } = { release: null };
    let secondGeocoderStarted: (() => void) | null = null;
    const secondGeocoderStartedPromise = new Promise<void>((resolve) => {
      secondGeocoderStarted = resolve;
    });

    await context.route('**/geocoder/address*', async (route) => {
      requests++;
      if (requests === 1) {
        await new Promise((resolve) => setTimeout(resolve, 1_200));
        await route.fulfill({ json: addressResponse() });
        return;
      }

      // Второй запрос удерживается до отзыва согласия во второй вкладке.
      secondGeocoderStarted?.();
      await new Promise<void>((resolve) => {
        secondGeocoderGate.release = resolve;
      });
      await route.fulfill({ json: addressResponse('99') });
    });

    await installSyntheticDevice(page, {
      initialPosition: { lat: 55.68342, lon: 37.53018, accuracy: 12 },
    });
    await page.goto('/', { waitUntil: 'load' });

    const addressSwitch = page.getByRole('switch', { name: 'Определять адрес' });
    await expect(addressSwitch).toBeVisible();

    const isKeyEnabledInBuild = await addressSwitch.isEnabled();
    if (!isKeyEnabledInBuild) {
      // Без DADATA_API переключатель обязан быть отключён с пояснением.
      await expect(addressSwitch).toBeDisabled();
      await expect(addressSwitch).not.toBeChecked();
      await expect(
        page.getByText('Сервис DaData недоступен. Координаты и точность работают без него.'),
      ).toBeVisible();
      expect(requests).toBe(0);
      return;
    }

    // В сборке с ключом проверяем отложенный ответ в двух окнах и отзыв согласия между вкладками
    // (используем click(), т.к. включение согласия подтверждается асинхронно после записи в IDB).
    await addressSwitch.click();
    await expect(addressSwitch).toBeChecked();
    await expect(page.getByRole('switch', { name: 'Адрес до съёмки' })).not.toBeChecked();
    await page.getByRole('button', { name: 'Открыть камеру' }).click();

    const shutterBtn = page.getByRole('button', { name: 'Сделать снимок' });
    await expect(shutterBtn).toBeEnabled();
    await expect(page.getByText(/Точность ±\d+ м/)).toBeVisible();

    const page2 = await context.newPage();
    try {
      await installSyntheticDevice(page2);
      await page2.goto('/', { waitUntil: 'load' });

      // Снимок 1: ответ геокодера задержан на 1200 мс, пока page2 перезагружается и запускает восстановление
      expect(requests).toBe(0);
      await shutterBtn.click();
      await expect.poll(() => requests, { timeout: 5_000 }).toBe(1);
      await page2.reload({ waitUntil: 'load' });

      await expect
        .poll(
          async () => {
            const snap = await getIdbSnapshot(page);
            return { photos: snap.photos.length, drafts: snap.draftIds.length };
          },
          { timeout: 15_000 },
        )
        .toEqual({ photos: 1, drafts: 0 });

      expect(requests).toBe(1);
      const snap1 = await getIdbSnapshot(page);
      expect(snap1.photos[0].addressStatus).toBe('resolved');
      expect(snap1.photos[0].addressText).toContain('Москва');

      // Снимок 2: отзыв согласия из второй вкладки во время активного запроса DaData
      await setSyntheticPosition(page, { lat: 55.69, lon: 37.54, accuracy: 14 });
      await shutterBtn.click();
      await secondGeocoderStartedPromise;

      // Переходим в Настройки во второй вкладке и отключаем «Определять адрес»
      await page2
        .getByRole('navigation', { name: 'Основная навигация' })
        .getByRole('button', { name: 'Настройки' })
        .click();
      const settingsAddressCheckbox = page2.getByLabel('Определять адрес', { exact: true });
      await expect(settingsAddressCheckbox).toBeChecked();
      await settingsAddressCheckbox.uncheck();
      await expect(settingsAddressCheckbox).not.toBeChecked();

      secondGeocoderGate.release?.();

      await expect
        .poll(
          async () => {
            const snap = await getIdbSnapshot(page);
            return { photos: snap.photos.length, drafts: snap.draftIds.length };
          },
          { timeout: 15_000 },
        )
        .toEqual({ photos: 2, drafts: 0 });

      const snap2 = await getIdbSnapshot(page);
      const secondPhoto = snap2.photos[1];
      expect(secondPhoto.addressStatus).toBe('disabled');
      expect(secondPhoto.addressText).toBeNull();
      expect(requests).toBe(2);
    } finally {
      secondGeocoderGate.release?.();
      if (!page2.isClosed()) {
        await page2.close();
      }
    }
  });

  test('DaData: предпросмотр по отдельному согласию, обновление после перемещения и отсутствие запросов при спуске', async ({
    page, context,
  }) => {
    const initial = { lat: 55.68342, lon: 37.53018, accuracy: 9 };
    const moved = { ...initial, lat: 55.68402 };
    const calls: boolean[] = [];
    await installSyntheticDevice(page, { initialPosition: initial });
    await page.route('**/geocoder/status', route => route.fulfill({ json: { enabled: true } }));
    await context.route('**/geocoder/address*', async route => {
      const request = route.request();
      const expected = calls.length === 0 ? initial : moved;
      const headers = request.headers();
      calls.push(
        request.method() === 'POST' && request.url() === new URL('/geocoder/address', page.url()).href &&
        !request.postDataBuffer()?.length && !headers.authorization &&
        headers['x-geo-lat'] === expected.lat.toFixed(7) &&
        headers['x-geo-lon'] === expected.lon.toFixed(7),
      );
      await route.fulfill({ json: addressResponse(calls.length === 1 ? '12' : '14') });
    });

    await page.goto('/');
    const address = page.getByRole('switch', { name: 'Определять адрес' });
    const preview = page.getByRole('switch', { name: 'Адрес до съёмки' });
    await expect(address).not.toBeChecked();
    await expect(preview).toBeHidden();
    await address.click();
    await expect(preview).not.toBeChecked();
    await preview.click();
    await expect(preview).toBeChecked();
    expect(calls).toEqual([]);
    await page.getByRole('button', { name: 'Открыть камеру' }).click();
    const first = page.getByText('≈ Москва, ул. Строителей, 12');
    await expect(first).toBeVisible();
    expect(calls).toEqual([true]);

    const shutter = page.getByRole('button', { name: 'Сделать снимок' });
    const photos = async () => (await getIdbSnapshot(page)).photos;
    await setSyntheticPosition(page, { ...initial, lat: initial.lat + 0.00001 });
    await expect(page.getByText('Широта 55.683430')).toBeVisible();
    await expect(first).toBeVisible();
    await shutter.click();
    await expect.poll(photos).toHaveLength(1);
    expect((await photos())[0].addressText).toBe('Москва, ул. Строителей, 12');
    expect(calls).toEqual([true]);

    await setSyntheticPosition(page, moved);
    await expect(first).toBeHidden();
    await expect(page.getByText('≈ Москва, ул. Строителей, 14')).toBeVisible({ timeout: 12_000 });
    await shutter.click();
    await expect.poll(photos).toHaveLength(2);
    expect((await photos())[1].addressText).toBe('Москва, ул. Строителей, 14');

    await page.getByRole('switch', { name: 'Геоданные' }).click();
    await expect(page.getByText(/ул\. Строителей/)).toBeHidden();
    await setSyntheticPosition(page, initial);
    await shutter.click();
    await expect.poll(photos).toHaveLength(3);
    expect((await photos())[2]).toMatchObject({ addressText: null, position: null });
    expect(calls).toEqual([true, true]);
  });

  test('Android Chrome: резервная позиция, отзыв разрешения и повторный поиск в камере', async ({ page }) => {
    await installSyntheticDevice(page, { initialPosition: null });
    let requests = 0;
    await page.route('**/geocoder/address*', route => {
      requests++;
      return route.abort();
    });
    await page.goto('/');
    // Наблюдение не даёт результатов, но разовый запрос обычной точности работает.
    await page.evaluate(() => {
      const geo = (globalThis as unknown as { navigator: { geolocation: object } }).navigator.geolocation;
      Object.defineProperty(geo, 'getCurrentPosition', {
        value: (success: (fix: unknown) => void, _error: unknown, options: { enableHighAccuracy: boolean }) => {
          if (!options.enableHighAccuracy) success({
            coords: { latitude: 55.68, longitude: 37.53, accuracy: 85 }, timestamp: Date.now(),
          });
        },
      });
    });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await button('Открыть камеру').click();
    await expect(page.getByText('Ищем координаты')).toBeVisible();
    await expect(page.getByText('Низкая точность ±85 м')).toBeVisible();
    await button('Сделать снимок').click();
    await button('Подождать').click();
    await setSyntheticPosition(page, { lat: 55.681, lon: 37.531, accuracy: 7 });
    await expect(page.getByText('Точность ±7 м')).toBeVisible();
    await triggerSyntheticGeoError(page, 1);
    await expect(page.getByText('Доступ к геолокации запрещён')).toBeVisible();
    await expect(page.getByText(/Широта/)).toHaveCount(0);
    await button('Повторить поиск').click();
    await expect(page.getByText('Точность ±7 м')).toBeVisible();
    await button('Сделать снимок').click();
    await expect.poll(async () => (await getIdbSnapshot(page)).photos[0]?.position?.accuracy).toBe(7);
    expect(requests).toBe(0);
  });

  test('мобильные ориентации (портрет 390×844 и ландшафт 844×390) и сенсорные цели >= 48 CSS px', async ({
    page,
  }) => {
    await installSyntheticDevice(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/', { waitUntil: 'load' });
    await page.getByRole('button', { name: 'Открыть камеру' }).click();

    const checkLayoutForViewport = async (viewport: { width: number; height: number }) => {
      await page.setViewportSize(viewport);

      const shutterBtn = page.getByRole('button', { name: 'Сделать снимок' });
      await expect(shutterBtn).toBeVisible();
      await expect(shutterBtn).toBeEnabled();

      const shutterBox = await shutterBtn.boundingBox();
      expect(shutterBox).not.toBeNull();
      if (!shutterBox) {
        throw new Error('Shutter button has no bounding box');
      }
      expect(shutterBox.width).toBeGreaterThanOrEqual(72);
      expect(shutterBox.height).toBeGreaterThanOrEqual(72);

      const videoBox = await page.locator('video').boundingBox();
      expect(videoBox).not.toBeNull();
      if (!videoBox) {
        throw new Error('Video element has no bounding box');
      }
      expect(videoBox.width).toBeGreaterThan(100);
      expect(videoBox.height).toBeGreaterThan(100);

      const toggle = page.getByRole('switch', { name: 'Геоданные' });
      await expect(toggle).toBeInViewport();
      const toggleBox = await toggle.boundingBox();
      expect(toggleBox?.width).toBeGreaterThanOrEqual(48);
      expect(toggleBox?.height).toBeGreaterThanOrEqual(48);

      // Кнопки панели камеры (>= 48 CSS px)
      const cameraControls = page
        .getByRole('navigation', { name: 'Управление камерой' })
        .getByRole('button');
      const controlCount = await cameraControls.count();
      expect(controlCount).toBeGreaterThanOrEqual(3);
      for (let i = 0; i < controlCount; i += 1) {
        const box = await cameraControls.nth(i).boundingBox();
        expect(box).not.toBeNull();
        if (!box) {
          throw new Error(`Camera control #${i} has no bounding box`);
        }
        expect(box.width).toBeGreaterThanOrEqual(48);
        expect(box.height).toBeGreaterThanOrEqual(48);
      }

      // Кнопки основной навигации (>= 48 CSS px)
      const navButtons = page
        .getByRole('navigation', { name: 'Основная навигация' })
        .getByRole('button');
      const navCount = await navButtons.count();
      expect(navCount).toBe(3);
      for (let i = 0; i < navCount; i += 1) {
        const box = await navButtons.nth(i).boundingBox();
        expect(box).not.toBeNull();
        if (!box) {
          throw new Error(`Navigation button #${i} has no bounding box`);
        }
        expect(box.width).toBeGreaterThanOrEqual(48);
        expect(box.height).toBeGreaterThanOrEqual(48);
      }
    };

    await checkLayoutForViewport({ width: 390, height: 844 });
    await checkLayoutForViewport({ width: 844, height: 390 });
  });
});
