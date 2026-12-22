import { expect, test } from '@playwright/test';
import {
  analyzeJpegInBrowser,
  getIdbSnapshot,
  holdDraftWebLock,
  installSyntheticDevice,
  releaseDraftWebLock,
  seedInterruptedDraft,
  setSyntheticPosition,
} from './helpers/synthetic-device';

test.describe('Сценарий 2: конкурентность двух окон, восстановление черновика, геокодер и мобильные цели касания', () => {
  test('восстановление прерванного черновика после перезапуска без повторного запроса адреса', async ({
    page,
  }) => {
    const geoapifyRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('api.geoapify.com')) {
        geoapifyRequests.push(req.url());
      }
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

    // Перезагрузка запускает локальное восстановление без обращений к Geoapify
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
    expect(geoapifyRequests).toEqual([]);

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
    const geoapifyRequests: string[] = [];
    context.on('request', (req) => {
      if (req.url().includes('api.geoapify.com')) {
        geoapifyRequests.push(req.url());
      }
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

      expect(geoapifyRequests).toEqual([]);
    } finally {
      if (!page2.isClosed()) {
        await page2.close();
      }
    }
  });

  test('съёмка без геоданных при хорошей и низкой точности действует только на выбранный кадр', async ({
    page, context,
  }) => {
    let requests = 0;
    await context.route('https://api.geoapify.com/**', async (route) => {
      requests++;
      await route.fulfill({ json: { results: [{ city: 'Москва' }] } });
    });
    const position = { lat: 55.68342, lon: 37.53018, accuracy: 12 };
    await installSyntheticDevice(page, { initialPosition: position });
    await page.goto('/');
    const address = page.getByRole('switch', { name: 'Определять адрес' });
    const hasKey = await address.isEnabled();
    if (hasKey) {
      await address.click();
      await expect(address).toBeChecked();
    }
    await page.getByRole('button', { name: 'Открыть камеру' }).click();
    await expect(page.getByText('Точность ±12 м')).toBeVisible();
    await page.getByRole('button', { name: 'Снять без геоданных' }).click();
    const photos = async () => (await getIdbSnapshot(page)).photos;
    await expect.poll(photos).toHaveLength(1);

    const shutter = page.getByRole('button', { name: 'Сделать снимок' });
    await setSyntheticPosition(page, { ...position, accuracy: 85 });
    await expect(page.getByText('Низкая точность ±85 м')).toBeVisible();
    await shutter.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await setSyntheticPosition(page, position);
    await dialog.getByRole('button', { name: 'Сохранить без геоданных' }).click();
    await expect.poll(photos).toHaveLength(2);
    for (const photo of await photos()) {
      expect(photo).toMatchObject({ position: null, addressStatus: 'no-coords', addressText: null });
      expect(photo.capturedAtEpochMs).toBeGreaterThan(0);
    }
    expect(requests).toBe(0);

    await expect(page.getByText('Точность ±12 м')).toBeVisible();
    await shutter.click();
    await expect.poll(photos).toHaveLength(3);
    expect((await photos())[2].position).toMatchObject({
      latitude: position.lat, longitude: position.lon,
    });
    expect(requests).toBe(hasKey ? 1 : 0);
  });

  test('геокодер Geoapify: задержка 1200 мс в двух окнах и отзыв согласия между вкладками (или строгий локальный режим без ключа)', async ({
    page,
    context,
  }) => {
    const geoapifyCalls: string[] = [];
    const secondGeocoderGate: { release: (() => void) | null } = { release: null };
    let secondGeocoderStarted: (() => void) | null = null;
    const secondGeocoderStartedPromise = new Promise<void>((resolve) => {
      secondGeocoderStarted = resolve;
    });

    await context.route('https://api.geoapify.com/v1/geocode/reverse*', async (route) => {
      const url = route.request().url();
      geoapifyCalls.push(url);

      if (geoapifyCalls.length === 1) {
        // Задержка 1200 мс для проверки конкурентности с перезагружающимся вторым окном
        await new Promise((resolve) => setTimeout(resolve, 1_200));
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            results: [
              {
                city: 'Москва',
                street: 'ул. Строителей',
                housenumber: '12',
                formatted: 'Москва, ул. Строителей, 12',
                datasource: {
                  sourcename: 'openstreetmap',
                  attribution: '© OpenStreetMap contributors',
                },
              },
            ],
          }),
        });
        return;
      }

      // Второй запрос удерживается до отзыва согласия во второй вкладке
      secondGeocoderStarted?.();
      await new Promise<void>((resolve) => {
        secondGeocoderGate.release = resolve;
      });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [
            {
              city: 'Москва',
              street: 'Поздний проспект',
              housenumber: '99',
              formatted: 'Москва, Поздний проспект, 99',
              datasource: {
                sourcename: 'openstreetmap',
                attribution: '© OpenStreetMap contributors',
              },
            },
          ],
        }),
      });
    });

    await installSyntheticDevice(page, {
      initialPosition: { lat: 55.68342, lon: 37.53018, accuracy: 12 },
    });
    await page.goto('/', { waitUntil: 'load' });

    const addressSwitch = page.getByRole('switch', { name: 'Определять адрес' });
    await expect(addressSwitch).toBeVisible();

    const isKeyEnabledInBuild = await addressSwitch.isEnabled();
    if (!isKeyEnabledInBuild) {
      // В локальной сборке без VITE_GEOAPIFY_API_KEY переключатель обязан быть отключён с пояснением
      await expect(addressSwitch).toBeDisabled();
      await expect(addressSwitch).not.toBeChecked();
      await expect(
        page.getByText(/в этой сборке не настроен ключ Geoapify/i),
      ).toBeVisible();
      expect(geoapifyCalls).toEqual([]);
      return;
    }

    // В сборке с ключом проверяем отложенный ответ в двух окнах и отзыв согласия между вкладками
    // (используем click(), т.к. включение согласия подтверждается асинхронно после записи в IDB).
    await addressSwitch.click();
    await expect(addressSwitch).toBeChecked();
    await page.getByRole('button', { name: 'Открыть камеру' }).click();

    const shutterBtn = page.getByRole('button', { name: 'Сделать снимок' });
    await expect(shutterBtn).toBeEnabled();
    await expect(page.getByText(/Точность ±\d+ м/)).toBeVisible();

    const page2 = await context.newPage();
    try {
      await installSyntheticDevice(page2);
      await page2.goto('/', { waitUntil: 'load' });

      // Снимок 1: ответ геокодера задержан на 1200 мс, пока page2 перезагружается и запускает восстановление
      await shutterBtn.click();
      await expect.poll(() => geoapifyCalls.length, { timeout: 5_000 }).toBe(1);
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

      expect(geoapifyCalls).toHaveLength(1);
      const snap1 = await getIdbSnapshot(page);
      expect(snap1.photos[0].addressStatus).toBe('resolved');
      expect(snap1.photos[0].addressText).toContain('Москва');

      // Снимок 2: отзыв согласия из второй вкладки во время активного запроса Geoapify
      await setSyntheticPosition(page, { lat: 55.69, lon: 37.54, accuracy: 14 });
      await shutterBtn.click();
      await secondGeocoderStartedPromise;

      // Переходим в Настройки во второй вкладке и отключаем «Определять адрес»
      await page2
        .getByRole('navigation', { name: 'Основная навигация' })
        .getByRole('button', { name: 'Настройки' })
        .click();
      const settingsAddressCheckbox = page2.getByRole('checkbox', {
        name: 'Определять адрес',
      });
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
    } finally {
      secondGeocoderGate.release?.();
      if (!page2.isClosed()) {
        await page2.close();
      }
    }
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
