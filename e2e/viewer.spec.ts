import { expect, test } from '@playwright/test';
import { getIdbSnapshot, installSyntheticDevice } from './helpers/synthetic-device';

test('Просмотр JPEG: щипок, перенос, двойное касание, панели и листание', async ({
  page, context, browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Для двух одновременных касаний требуется CDP.');
  await installSyntheticDevice(page, { width: 1080, height: 1920 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Открыть камеру' }).click();
  await expect(page.getByText('Точность ±12 м')).toBeVisible();
  for (const count of [1, 2]) {
    await page.getByRole('button', { name: 'Сделать снимок' }).click();
    await expect.poll(async () => (await getIdbSnapshot(page)).photos.length).toBe(count);
  }
  await page.getByRole('button', { name: 'Открыть последний снимок' }).click();
  const viewer = page.getByRole('dialog');
  const img = viewer.getByRole('img');
  const info = viewer.getByRole('button', { name: 'Информация' });
  await expect(img).toBeVisible();
  await expect(viewer.getByText('1 из 2')).toBeVisible();
  const box = (await img.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const cdp = await context.newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', ...offsets: number[]) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: offsets.map((dx, id) => ({ x: x + dx, y, id })),
    });
  const imageWidth = async () => (await img.boundingBox())?.width ?? 0;
  await touch('touchStart', -35, 35);
  await touch('touchMove', -90, 90);
  await touch('touchEnd');
  await expect.poll(imageWidth).toBeGreaterThan(box.width * 2);
  const before = (await img.boundingBox())!;
  await touch('touchStart', 60);
  await touch('touchMove', -60);
  await touch('touchEnd');
  await expect.poll(async () => (await img.boundingBox())!.x).toBeLessThan(before.x - 50);
  await expect(viewer.getByText('1 из 2')).toBeVisible();

  await page.touchscreen.tap(x, y);
  await page.touchscreen.tap(x, y);
  await expect.poll(imageWidth).toBeCloseTo(box.width, 0);
  await expect(info).toBeVisible();
  await touch('touchStart', 80);
  await touch('touchMove', -80);
  await touch('touchEnd');
  await expect(viewer.getByText('2 из 2')).toBeVisible();
  await expect(img).toBeVisible();
  await page.touchscreen.tap(x, y);
  await expect(info).toBeHidden();
  await page.touchscreen.tap(x, y);
  await expect(info).toBeVisible();
  await info.click();
  await expect(viewer.getByText('Время съёмки')).toBeVisible();
  await cdp.detach();
});
