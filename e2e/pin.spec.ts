import { expect, test, type Page } from '@playwright/test';

async function inputPin(page: Page, code: string) {
  for (const digit of code) {
    await page.getByRole('button', { name: digit, exact: true }).click();
  }
}

test('PIN-код закрывает интерфейс при старте, смене в другом окне и ручной блокировке', async ({ context, page }) => {
  await page.goto('/');
  const nav = page.getByRole('navigation');
  await expect(page.getByText('Введите PIN-код')).toBeVisible();
  await expect(nav).toHaveCount(0);
  await inputPin(page, '1235');
  await expect(page.getByText('Неверный PIN-код')).toBeVisible();
  await inputPin(page, '1234');
  await nav.getByText('Настройки').click();

  const other = await context.newPage();
  await other.goto('/');
  await inputPin(other, '1234');
  await expect(other.getByRole('navigation')).toBeVisible();
  await page.bringToFront();
  await page.getByRole('button', { name: 'Изменить PIN' }).click();
  await inputPin(page, '1234');
  await expect(page.getByText('Новый PIN-код', { exact: true })).toBeVisible();
  await inputPin(page, '3579');
  await expect(page.getByText('Повторите новый PIN-код')).toBeVisible();
  await inputPin(page, '3579');
  await expect(other.getByText('Введите PIN-код')).toBeVisible();
  await page.getByRole('button', { name: 'Заблокировать' }).click();
  await inputPin(page, '1234');
  await expect(page.getByText('Неверный PIN-код')).toBeVisible();
  await page.reload();
  await inputPin(page, '3579');
  await expect(nav).toBeVisible();
});

test('PIN-код требуется после пяти минут в фоне', async ({ page }) => {
  const started = Date.now();
  await page.clock.setFixedTime(started);
  await page.goto('/');
  await inputPin(page, '1234');
  const nav = page.getByRole('navigation');
  await expect(nav).toBeVisible();
  const transition = (name: string) => page.evaluate(type => {
    const target = globalThis as unknown as { dispatchEvent(event: Event): void };
    target.dispatchEvent(new Event(type));
  }, name);
  await transition('pagehide');
  await page.clock.setFixedTime(started + 299_999);
  await transition('pageshow');
  await expect(nav).toBeVisible();
  await transition('pagehide');
  await page.clock.setFixedTime(started + 599_999);
  await transition('pageshow');
  await expect(page.getByText('Введите PIN-код')).toBeVisible();
  await expect(nav).toHaveCount(0);
});
