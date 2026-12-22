import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { strFromU8, unzipSync } from 'fflate';
import {
  computeSha256Hex, getIdbSnapshot, getPhotoSha256Map, installSyntheticDevice,
} from './helpers/synthetic-device';

test('Галерея: удержание, выбор дня, скачивание JPEG в ZIP с JSON и удаление', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'В WebKit на Windows недоступен тестовый видеопоток.');
  await installSyntheticDevice(page, {
    initialPosition: { lat: 55.68342, lon: 37.53018, accuracy: 12 },
    shareBehavior: 'unsupported',
  });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page.goto('/');
  await button('Открыть камеру').click();
  await expect(page.getByText('Точность ±12 м')).toBeVisible();
  await button('Сделать снимок').click();
  await expect.poll(async () => (await getIdbSnapshot(page)).photos.length).toBe(1);
  await page.getByRole('switch', { name: 'Геоданные' }).uncheck();
  await button('Сделать снимок').click();
  await expect.poll(async () => (await getIdbSnapshot(page)).photos.length).toBe(2);

  const snap = await getIdbSnapshot(page);
  const digests = await getPhotoSha256Map(page);
  await button('Галерея').click();
  await page.getByRole('button', { name: /Открыть снимок/ }).first().click({ delay: 650 });
  await expect(page.getByText('Выбрано: 1')).toBeVisible();
  await page.getByRole('button', { name: /^Выбрать за / }).click();
  await expect(page.getByText('Выбрано: 2')).toBeVisible();

  await button('Сохранить').click();
  const toggle = page.getByRole('switch', { name: /metadata.json/ });
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  const [download] = await Promise.all([page.waitForEvent('download'), button('Скачать ZIP').click()]);
  const files = unzipSync(new Uint8Array(await readFile(await download.path())));
  for (const photo of snap.photos) {
    expect(computeSha256Hex(Buffer.from(files[photo.fileName]))).toBe(digests[photo.id].sha256);
  }
  expect(JSON.parse(strFromU8(files['metadata.json']))).toEqual([
    expect.objectContaining({ filename: snap.photos[1].fileName, latitude: null, longitude: null,
      address: null, accuracy_m: null, geo_enabled: false }),
    expect.objectContaining({ filename: snap.photos[0].fileName, latitude: 55.68342,
      longitude: 37.53018, accuracy_m: 12, geo_enabled: true }),
  ]);
  await button('Удалить (2)').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Отмена' }).click();
  expect((await getIdbSnapshot(page)).photos).toHaveLength(2);
  await button('Удалить (2)').click();
  await button('Подтвердить удаление').click();
  await expect.poll(() => getIdbSnapshot(page)).toMatchObject({ photos: [], thumbnailIds: [], imageIds: [] });
});
