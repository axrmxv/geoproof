import { cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  analyzeJpegInBrowser,
  configureCanvasToBlob,
  configureSwPostMessage,
  disableAllWebLocksSecurityError,
  disableBroadcastChannel,
  getCanvasToBlobStats,
  getDraftLockRejectedCount,
  getExpectedFrameColor,
  getIdbSnapshot,
  getImagesGetPendingCount,
  getPhotoSha256Map,
  getSwSkipWaitingCount,
  getSyntheticShareCalls,
  getWebLocksAttemptCounts,
  installAllWebLocksSecurityError,
  installRegressionControls,
  installSyntheticDevice,
  isRgbClose,
  readIdbSettings,
  releaseCanvasToBlobGate,
  releaseImagesGetGate,
  setConsentLocalStorageQuotaError,
  setDraftLockSecurityError,
  setImagesGetGate,
  setSettingsPutQuotaError,
  setSyntheticFrame,
  setSyntheticPosition,
  setSyntheticShareBehavior,
  simulateVisibilityReturn,
  triggerSwUpdateCheck,
  waitForServiceWorkerActivated,
} from './helpers/synthetic-device';

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

const WEBKIT_CAMERA_SKIP_REASON =
  'Ограничение Playwright WebKit на Windows: отсутствуют canvas.captureStream и/или стабильная запись Blob в IndexedDB (не дефект приложения).';

const WEBKIT_SW_SKIP_REASON =
  'Ограничение Playwright WebKit на Windows: регистрация Service Worker и Web Locks на http://127.0.0.1 недоступны в тестовом окружении (не дефект приложения).';

interface SwitchableStaticServer {
  url: string;
  setActiveDir: (dir: string) => void;
  close: () => Promise<void>;
}

interface StaticServerOptions {
  failSwWith500?: boolean;
}

async function startLocalStaticServer(
  initialDir: string,
  options: StaticServerOptions = {},
): Promise<SwitchableStaticServer> {
  let activeDir = initialDir;

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rawUrl = req.url ?? '/';
    const parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
    const pathname = decodeURIComponent(parsedUrl.pathname);

    if (options.failSwWith500 && pathname === '/sw.js') {
      res.writeHead(500, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end('Simulated SW registration failure');
      return;
    }

    const safeRel = pathname.replace(/^\/+/, '');
    const resolvedRoot = path.resolve(activeDir);
    const candidate = path.resolve(resolvedRoot, safeRel || 'index.html');

    if (!candidate.startsWith(resolvedRoot)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    const sendFile = async (filePath: string, urlPath: string): Promise<void> => {
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
      const isImmutableAsset = urlPath.startsWith('/assets/');
      const cacheControl = isImmutableAsset
        ? 'public, max-age=31536000, immutable'
        : 'no-cache, must-revalidate';

      const data = await readFile(filePath);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': cacheControl,
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(data);
    };

    try {
      const info = await stat(candidate);
      if (info.isFile()) {
        await sendFile(candidate, pathname);
        return;
      }
    } catch {
      // Файл не найден — возвращаем 404 для файлов/ассетов или SPA fallback для маршрутов.
    }

    const hasExtension = path.extname(pathname).length > 0;
    if (pathname.startsWith('/assets/') || hasExtension) {
      res.writeHead(404, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-cache, must-revalidate',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end('Not Found');
      return;
    }

    await sendFile(path.join(resolvedRoot, 'index.html'), '/index.html');
  };

  const server = createServer((req, res) => {
    void handler(req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500);
      }
      res.end('Internal Server Error');
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to obtain local HTTP server port');
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    setActiveDir: (dir: string) => {
      activeDir = dir;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      }),
  };
}

async function prepareBuildBDirectory(
  sourceDist: string,
  targetDistB: string,
): Promise<void> {
  await cp(sourceDist, targetDistB, { recursive: true });

  const indexPath = path.join(targetDistB, 'index.html');
  const indexHtml = await readFile(indexPath, 'utf8');
  const updatedHtml = indexHtml.replace(
    '</head>',
    '    <meta name="geoproof-e2e-build" content="build-b" />\n  </head>',
  );
  await writeFile(indexPath, updatedHtml, 'utf8');

  const swPath = path.join(targetDistB, 'sw.js');
  const swJs = await readFile(swPath, 'utf8');
  const patchedSw =
    swJs.replace(
      /(\{url:"index\.html",revision:")[^"]+("\})/g,
      '$1buildb00000000000000000000000002$2',
    ) + '\n/* geoproof-e2e-regressions-build-b */\n';
  await writeFile(swPath, patchedSw, 'utf8');
}

interface BuildPairFixture {
  server: SwitchableStaticServer;
  distA: string;
  distB: string;
  usingSyntheticBuildB: boolean;
  cleanup: () => Promise<void>;
}

async function createSwitchableBuildPair(): Promise<BuildPairFixture> {
  const customDistA = process.env.E2E_DIST_A;
  const customDistB = process.env.E2E_DIST_B;
  const defaultDist = customDistA
    ? path.resolve(customDistA)
    : path.resolve(process.cwd(), 'dist');

  let tempRoot: string | null = null;
  let distA: string;
  let distB: string;
  let usingSyntheticBuildB = false;

  if (customDistA && customDistB) {
    distA = path.resolve(customDistA);
    distB = path.resolve(customDistB);
  } else {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'geoproof-e2e-reg-'));
    distA = path.join(tempRoot, 'dist-a');
    distB = path.join(tempRoot, 'dist-b');
    await cp(defaultDist, distA, { recursive: true });
    await prepareBuildBDirectory(defaultDist, distB);
    usingSyntheticBuildB = true;
  }

  const server = await startLocalStaticServer(distA);

  return {
    server,
    distA,
    distB,
    usingSyntheticBuildB,
    cleanup: async () => {
      await server.close();
      if (tempRoot) {
        await rm(tempRoot, { recursive: true, force: true });
      }
    },
  };
}

async function getBuildMetaTag(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const doc = (globalThis as unknown as {
      document: {
        querySelector: (
          selector: string,
        ) => { getAttribute: (name: string) => string | null } | null;
      };
    }).document;
    return (
      doc
        .querySelector('meta[name="geoproof-e2e-build"]')
        ?.getAttribute('content') ?? null
    );
  });
}

async function setNoReloadMarker(page: Page, value: string): Promise<void> {
  await page.evaluate((marker: string) => {
    (globalThis as unknown as { __gpNoReloadMarker?: string }).__gpNoReloadMarker =
      marker;
  }, value);
}

async function getNoReloadMarker(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    return (
      (globalThis as unknown as { __gpNoReloadMarker?: string }).__gpNoReloadMarker ??
      null
    );
  });
}

async function openCameraReady(page: Page): Promise<Locator> {
  const openCameraBtn = page.getByRole('button', { name: 'Открыть камеру' });
  if (await openCameraBtn.isVisible().catch(() => false)) {
    await openCameraBtn.click();
  }
  const shutterBtn = page.getByRole('button', { name: 'Сделать снимок' });
  await expect(shutterBtn).toBeVisible();
  await expect(shutterBtn).toBeEnabled();
  await expect(page.getByText(/Точность ±\d+ м/)).toBeVisible();
  return shutterBtn;
}

async function setupBuildAWithWaitingBuildB(
  page: Page,
  fixture: BuildPairFixture,
): Promise<Locator> {
  await installSyntheticDevice(page, {
    width: 1280,
    height: 720,
    initialFrameIndex: 1,
    initialPosition: { lat: 55.681, lon: 37.531, accuracy: 12 },
    shareBehavior: 'resolve',
  });
  await installRegressionControls(page);

  await page.goto(fixture.server.url, { waitUntil: 'load' });
  await openCameraReady(page);

  const swActive = await waitForServiceWorkerActivated(page);
  expect(swActive).toBe(true);

  const shutterBtn = await openCameraReady(page);

  fixture.server.setActiveDir(fixture.distB);
  await triggerSwUpdateCheck(page);
  await expect(page.getByText('Доступна новая версия GeoProof')).toBeVisible({
    timeout: 15_000,
  });

  return shutterBtn;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function expectBoxInsideViewport(
  locator: Locator,
  viewport: { width: number; height: number },
  label: string,
  minTouchSizePx?: number,
): Promise<void> {
  await expect(locator, `${label} должен быть видим`).toBeVisible();
  const box = await locator.boundingBox();
  expect(box, `${label} должен иметь boundingBox`).not.toBeNull();
  if (!box) {
    throw new Error(`Missing bounding box for ${label}`);
  }

  expect(
    box.x,
    `${label}: левый край (${box.x}) не должен выходить за 0`,
  ).toBeGreaterThanOrEqual(-1);
  expect(
    box.y,
    `${label}: верхний край (${box.y}) не должен выходить за 0`,
  ).toBeGreaterThanOrEqual(-1);
  expect(
    box.x + box.width,
    `${label}: правый край (${box.x + box.width}) не должен превышать ширину ${viewport.width}`,
  ).toBeLessThanOrEqual(viewport.width + 1);
  expect(
    box.y + box.height,
    `${label}: нижний край (${box.y + box.height}) не должен превышать высоту ${viewport.height}`,
  ).toBeLessThanOrEqual(viewport.height + 1);

  if (typeof minTouchSizePx === 'number') {
    expect(
      box.width,
      `${label}: ширина (${box.width}) должна быть >= ${minTouchSizePx} CSS px`,
    ).toBeGreaterThanOrEqual(minTouchSizePx);
    expect(
      box.height,
      `${label}: высота (${box.height}) должна быть >= ${minTouchSizePx} CSS px`,
    ).toBeGreaterThanOrEqual(minTouchSizePx);
  }
}

// ============================================================================
// Группа 1 — Дефект 1: Потеря снимка при обновлении PWA
// ============================================================================
test.describe('Регрессия 1: защита снимков при обновлении PWA', () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName === 'webkit', WEBKIT_SW_SKIP_REASON);
  });

  test('1a. Обновление нажато первым (SKIP_WAITING +900 мс, PNG +3 с): спуск мгновенно блокируется, переход на B без потерь', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const fixture = await createSwitchableBuildPair();
    try {
      const shutterBtn = await setupBuildAWithWaitingBuildB(page, fixture);

      await configureSwPostMessage(page, 'delay', 900);
      await configureCanvasToBlob(page, {
        mimeType: 'image/png',
        delayMs: 3_000,
      });

      const loadPromise = page.waitForEvent('load', { timeout: 20_000 });
      await page.getByRole('button', { name: 'Обновить', exact: true }).click();

      // Спуск обязан мгновенно стать недоступным ещё до отправки SKIP_WAITING и перезагрузки.
      await expect(shutterBtn).toBeDisabled({ timeout: 2_000 });
      const pngStatsBeforeReload = await getCanvasToBlobStats(page, 'image/png');
      expect(pngStatsBeforeReload.startedCount).toBe(0);

      await loadPromise;

      if (fixture.usingSyntheticBuildB) {
        await expect.poll(() => getBuildMetaTag(page)).toBe('build-b');
      }

      const snapAfterReload = await getIdbSnapshot(page);
      expect(snapAfterReload.draftIds).toEqual([]);
      expect(snapAfterReload.photos).toHaveLength(0);

      // После перехода на B камера снова работает и сохраняет снимки.
      const shutterB = await openCameraReady(page);
      await shutterB.click();
      await expect
        .poll(
          async () => {
            const snap = await getIdbSnapshot(page);
            return { photos: snap.photos.length, drafts: snap.draftIds.length };
          },
          { timeout: 15_000 },
        )
        .toEqual({ photos: 1, drafts: 0 });
    } finally {
      await fixture.cleanup();
    }
  });

  test('1b. Спуск нажат первым (PNG задержан), затем «Обновить»: обновление блокируется без перезагрузки, снимок сохраняется и переживает переход на B', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const fixture = await createSwitchableBuildPair();
    try {
      const shutterBtn = await setupBuildAWithWaitingBuildB(page, fixture);
      await setNoReloadMarker(page, 'stay-during-png');

      await configureCanvasToBlob(page, {
        mimeType: 'image/png',
        gated: true,
        delayMs: 250,
      });

      await shutterBtn.click();

      await expect
        .poll(async () => (await getCanvasToBlobStats(page, 'image/png')).pendingCount, {
          timeout: 5_000,
        })
        .toBeGreaterThanOrEqual(1);

      // Попытка обновиться во время кодирования PNG должна быть заблокирована без перезагрузки.
      await page.getByRole('button', { name: 'Обновить', exact: true }).click();
      await expect(
        page.getByText('Дождитесь завершения сохранения снимков перед обновлением'),
      ).toBeVisible();
      expect(await getNoReloadMarker(page)).toBe('stay-during-png');
      expect(await getSwSkipWaitingCount(page)).toBe(0);

      // Освобождаем кодирование PNG и ждём полного сохранения кадра в IndexedDB.
      await releaseCanvasToBlobGate(page, 'image/png', false);
      await expect
        .poll(
          async () => {
            const snap = await getIdbSnapshot(page);
            return { photos: snap.photos.length, drafts: snap.draftIds.length };
          },
          { timeout: 15_000 },
        )
        .toEqual({ photos: 1, drafts: 0 });

      const digestsBefore = await getPhotoSha256Map(page);
      const savedIds = Object.keys(digestsBefore);
      expect(savedIds).toHaveLength(1);
      const savedPhotoId = savedIds[0];

      // Теперь обновление безопасно выполняется и сохраняет именно этот снимок.
      await Promise.all([
        page.waitForEvent('load', { timeout: 20_000 }),
        page.getByRole('button', { name: 'Обновить', exact: true }).click(),
      ]);

      if (fixture.usingSyntheticBuildB) {
        await expect.poll(() => getBuildMetaTag(page)).toBe('build-b');
      }

      const digestsAfter = await getPhotoSha256Map(page);
      expect(digestsAfter[savedPhotoId]).toBeDefined();
      expect(digestsAfter[savedPhotoId].sha256).toBe(digestsBefore[savedPhotoId].sha256);
    } finally {
      await fixture.cleanup();
    }
  });

  test('1c. Открытый диалог низкой точности блокирует обновление без перезагрузки, затем подтверждённый кадр переживает обновление', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const fixture = await createSwitchableBuildPair();
    try {
      const shutterBtn = await setupBuildAWithWaitingBuildB(page, fixture);
      await setNoReloadMarker(page, 'stay-during-accuracy-dialog');

      await setSyntheticPosition(page, {
        lat: 55.685,
        lon: 37.535,
        accuracy: 85,
      });
      await expect(page.getByText('Низкая точность ±85 м')).toBeVisible();

      await shutterBtn.click();
      const confirmDialog = page.getByRole('dialog');
      await expect(confirmDialog).toBeVisible();
      await expect(confirmDialog.getByText('Низкая точность координат')).toBeVisible();

      // Попытка «Обновить» при открытом диалоге точности блокируется без перезагрузки
      // (используем dispatchEvent, т.к. modalBackdrop перекрывает клики мышью поверх баннера).
      await page
        .getByRole('button', { name: 'Обновить', exact: true })
        .dispatchEvent('click');
      await expect(
        page.getByText('Дождитесь завершения сохранения снимков перед обновлением'),
      ).toBeVisible();
      expect(await getNoReloadMarker(page)).toBe('stay-during-accuracy-dialog');
      await expect(confirmDialog).toBeVisible();

      // Подтверждаем снимок — он сохраняется.
      await confirmDialog.getByRole('button', { name: 'Продолжить с ±85 м' }).click();
      await expect(confirmDialog).toBeHidden();
      await expect
        .poll(
          async () => {
            const snap = await getIdbSnapshot(page);
            return { photos: snap.photos.length, drafts: snap.draftIds.length };
          },
          { timeout: 15_000 },
        )
        .toEqual({ photos: 1, drafts: 0 });

      const digestsBefore = await getPhotoSha256Map(page);
      const savedId = Object.keys(digestsBefore)[0];

      // После сохранения кадра обновление успешно переводит приложение на B.
      await Promise.all([
        page.waitForEvent('load', { timeout: 20_000 }),
        page.getByRole('button', { name: 'Обновить', exact: true }).click(),
      ]);

      if (fixture.usingSyntheticBuildB) {
        await expect.poll(() => getBuildMetaTag(page)).toBe('build-b');
      }

      const digestsAfter = await getPhotoSha256Map(page);
      expect(digestsAfter[savedId]).toBeDefined();
      expect(digestsAfter[savedId].sha256).toBe(digestsBefore[savedId].sha256);
    } finally {
      await fixture.cleanup();
    }
  });

  test('1d. Таймаут без controllerchange не перезагружает окно, сообщает причину и возвращает спуск', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const fixture = await createSwitchableBuildPair();
    try {
      const shutterBtn = await setupBuildAWithWaitingBuildB(page, fixture);
      await setNoReloadMarker(page, 'must-not-reload-on-timeout');

      // Поглощаем SKIP_WAITING — controllerchange никогда не придёт.
      await configureSwPostMessage(page, 'swallow');

      await page.getByRole('button', { name: 'Обновить', exact: true }).click();
      await expect(shutterBtn).toBeDisabled({ timeout: 2_000 });

      await expect
        .poll(() => getSwSkipWaitingCount(page), { timeout: 5_000 })
        .toBe(1);

      // Ждём таймаут (~5 с): баннер показывает сообщение о таймауте, перезагрузки НЕ было.
      await expect(
        page.getByText(/Не удалось завершить обновление вовремя/),
      ).toBeVisible({ timeout: 12_000 });
      expect(await getNoReloadMarker(page)).toBe('must-not-reload-on-timeout');

      // Спуск снова разблокирован, пользователь сразу делает и сохраняет снимок.
      await expect(shutterBtn).toBeEnabled();
      await shutterBtn.click();
      await expect
        .poll(
          async () => {
            const snap = await getIdbSnapshot(page);
            return { photos: snap.photos.length, drafts: snap.draftIds.length };
          },
          { timeout: 15_000 },
        )
        .toEqual({ photos: 1, drafts: 0 });
    } finally {
      await fixture.cleanup();
    }
  });
});

// ============================================================================
// Группа 2 — Дефект 2: Лишнее фото в пакете экспорта (Галерея и Настройки)
// ============================================================================
test.describe('Регрессия 2: исключение лишнего фото в пакете экспорта', () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName === 'webkit', WEBKIT_CAMERA_SKIP_REASON);
  });

  test('Галерея и Настройки: детерминированный гейт чтения images, снятие выбора, замена при том же количестве, сброс выбора и поштучный fallback', async ({
    page,
  }) => {
    test.setTimeout(90_000);

    await installSyntheticDevice(page, {
      width: 1280,
      height: 720,
      initialFrameIndex: 1,
      initialPosition: { lat: 55.681, lon: 37.531, accuracy: 12 },
      shareBehavior: 'resolve',
    });
    await installRegressionControls(page);

    await page.goto('/', { waitUntil: 'load' });
    const shutterBtn = await openCameraReady(page);

    // Снимаем 3 разных кадра (photo1, photo2, photo3)
    for (let i = 1; i <= 3; i += 1) {
      await setSyntheticFrame(page, i);
      await setSyntheticPosition(page, {
        lat: 55.68 + i * 0.001,
        lon: 37.53 + i * 0.001,
        accuracy: 10 + i,
      });
      await expect(page.getByText(`Точность ±${10 + i} м`)).toBeVisible();
      await expect(shutterBtn).toBeEnabled();
      await shutterBtn.click();
      await expect
        .poll(
          async () => {
            const snap = await getIdbSnapshot(page);
            return { photos: snap.photos.length, drafts: snap.draftIds.length };
          },
          { timeout: 15_000 },
        )
        .toEqual({ photos: i, drafts: 0 });
    }

    const snap = await getIdbSnapshot(page);
    expect(snap.photos).toHaveLength(3);
    const [photo1, photo2, photo3] = snap.photos;

    const bottomNav = page.getByRole('navigation', { name: 'Основная навигация' });

    // ===== Часть A: Галерея =====
    await bottomNav.getByRole('button', { name: 'Галерея' }).click();
    await expect(page.getByRole('heading', { name: 'Галерея' })).toBeVisible();
    await page.getByRole('button', { name: 'Выбрать', exact: true }).click();

    const selectCard = (fileName: string) =>
      page.getByRole('button', { name: `Выбрать снимок ${fileName}`, exact: true });
    const deselectCard = (fileName: string) =>
      page.getByRole('button', { name: `Снять выбор снимок ${fileName}`, exact: true });
    const shareBatchBtn = page.getByRole('button', {
      name: 'Поделиться / Сохранить',
      exact: true,
    });

    // 1–3. Выбираем photo1 и photo2, включаем гейт чтения images, жмём «Подготовить пакет (2)»,
    // снимаем photo1 во время чтения и отпускаем гейт — устаревший пакет не появляется!
    await selectCard(photo1.fileName).click();
    await selectCard(photo2.fileName).click();

    await setImagesGetGate(page, true);
    await page.getByRole('button', { name: 'Подготовить пакет (2)' }).click();
    await expect.poll(() => getImagesGetPendingCount(page)).toBeGreaterThanOrEqual(1);

    await deselectCard(photo1.fileName).click();
    await releaseImagesGetGate(page, false);

    // Кнопка отправки устаревшего пакета из 2 файлов НЕ должна появиться.
    await expect(shareBatchBtn).toHaveCount(0);

    // 4. Готовим пакет для текущего выбора (только photo2) и проверяем navigator.share.
    await page.getByRole('button', { name: 'Подготовить пакет (1)' }).click();
    await expect(shareBatchBtn).toBeVisible();
    await shareBatchBtn.click();

    await expect.poll(async () => (await getSyntheticShareCalls(page)).length).toBe(1);
    const callsAfterGallery1 = await getSyntheticShareCalls(page);
    expect(callsAfterGallery1[0].fileCount).toBe(1);
    expect(callsAfterGallery1[0].fileNames).toEqual([photo2.fileName]);

    // 5. Замена выбора при том же количестве: [photo1, photo2] -> [photo1, photo3]
    await selectCard(photo1.fileName).click();
    await setImagesGetGate(page, true);
    await page.getByRole('button', { name: 'Подготовить пакет (2)' }).click();
    await expect.poll(() => getImagesGetPendingCount(page)).toBeGreaterThanOrEqual(1);

    await deselectCard(photo2.fileName).click();
    await selectCard(photo3.fileName).click();
    await releaseImagesGetGate(page, false);

    // Старый результат [photo1, photo2] отклонён, несмотря на то же число файлов (2)!
    await expect(shareBatchBtn).toHaveCount(0);

    await page.getByRole('button', { name: 'Подготовить пакет (2)' }).click();
    await expect(shareBatchBtn).toBeVisible();
    await shareBatchBtn.click();

    await expect.poll(async () => (await getSyntheticShareCalls(page)).length).toBe(2);
    const callsAfterSwap = await getSyntheticShareCalls(page);
    expect(callsAfterSwap[1].fileCount).toBe(2);
    expect([...callsAfterSwap[1].fileNames].sort()).toEqual(
      [photo1.fileName, photo3.fileName].sort(),
    );
    expect(callsAfterSwap[1].fileNames).not.toContain(photo2.fileName);

    // 6. Снятие всего выбора во время подготовки -> после завершения чтения кнопка не появляется.
    await setImagesGetGate(page, true);
    await page.getByRole('button', { name: 'Подготовить пакет (2)' }).click();
    await expect.poll(() => getImagesGetPendingCount(page)).toBeGreaterThanOrEqual(1);

    await deselectCard(photo1.fileName).click();
    await deselectCard(photo3.fileName).click();
    await releaseImagesGetGate(page, false);

    await expect(shareBatchBtn).toHaveCount(0);

    // 7. Поштучный fallback (navigator.canShare => false): снятие выбора во время чтения
    // не рендерит устаревший поштучный список для снятого снимка.
    await setSyntheticShareBehavior(page, 'unsupported');
    await selectCard(photo1.fileName).click();
    await selectCard(photo2.fileName).click();

    await setImagesGetGate(page, true);
    await page.getByRole('button', { name: 'Подготовить пакет (2)' }).click();
    await expect.poll(() => getImagesGetPendingCount(page)).toBeGreaterThanOrEqual(1);

    await deselectCard(photo1.fileName).click();
    await releaseImagesGetGate(page, false);

    await expect(page.getByText('Поштучное сохранение выбранных файлов:')).toHaveCount(0);

    // Теперь готовим [photo2, photo3] при unsupported — поштучный список содержит строго их.
    await selectCard(photo3.fileName).click();
    await page.getByRole('button', { name: 'Подготовить пакет (2)' }).click();
    await expect(page.getByText('Поштучное сохранение выбранных файлов:')).toBeVisible();
    const fallbackContainer = page
      .getByText('Поштучное сохранение выбранных файлов:')
      .locator('..');
    await expect(fallbackContainer).toContainText(photo2.fileName);
    await expect(fallbackContainer).toContainText(photo3.fileName);
    await expect(fallbackContainer).not.toContainText(photo1.fileName);

    // Возвращаем режим resolve перед проверкой экрана Настроек.
    await setSyntheticShareBehavior(page, 'resolve');

    // ===== Часть B: Настройки =====
    await bottomNav.getByRole('button', { name: 'Настройки' }).click();
    await expect(page.getByRole('heading', { name: 'Настройки' })).toBeVisible();

    const exportList = page.getByRole('list', { name: 'Список снимков для выгрузки' });
    const settingsCheckbox = (fileName: string) =>
      exportList.getByRole('checkbox', { name: new RegExp(escapeRegExp(fileName)) });

    await settingsCheckbox(photo1.fileName).check();
    await settingsCheckbox(photo2.fileName).check();

    await setImagesGetGate(page, true);
    await page.getByRole('button', { name: 'Подготовить пакет (2)' }).click();
    await expect.poll(() => getImagesGetPendingCount(page)).toBeGreaterThanOrEqual(1);

    await settingsCheckbox(photo1.fileName).uncheck();
    await releaseImagesGetGate(page, false);

    await expect(shareBatchBtn).toHaveCount(0);

    await page.getByRole('button', { name: 'Подготовить пакет (1)' }).click();
    await expect(shareBatchBtn).toBeVisible();
    await shareBatchBtn.click();

    await expect.poll(async () => (await getSyntheticShareCalls(page)).length).toBe(3);
    const callsAfterSettings = await getSyntheticShareCalls(page);
    expect(callsAfterSettings[2].fileCount).toBe(1);
    expect(callsAfterSettings[2].fileNames).toEqual([photo2.fileName]);
  });
});

// ============================================================================
// Группа 3 — Дефект 3: Передача координат после отключения адреса
// ============================================================================
test.describe('Регрессия 3: ноль запросов Geoapify после отзыва согласия', () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName === 'webkit', WEBKIT_CAMERA_SKIP_REASON);
  });

  test('3A. QuotaExceededError при записи отключения в settings + перезагрузка -> 0 запросов, затем повторное явное включение работает', async ({
    page,
    context,
  }) => {
    test.setTimeout(60_000);
    const geoapifyCalls: string[] = [];

    await context.route('https://api.geoapify.com/v1/geocode/reverse*', async (route) => {
      geoapifyCalls.push(route.request().url());
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [
            {
              city: 'Москва',
              street: 'ул. Проверочная',
              housenumber: '7',
              formatted: 'Москва, ул. Проверочная, 7',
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
    await installRegressionControls(page);

    await page.goto('/', { waitUntil: 'load' });
    const addressSwitch = page.getByRole('switch', { name: 'Определять адрес' });
    await expect(addressSwitch).toBeVisible();

    if (!(await addressSwitch.isEnabled())) {
      await expect(addressSwitch).toBeDisabled();
      await expect(addressSwitch).not.toBeChecked();
      expect(geoapifyCalls).toEqual([]);
      test.info().annotations.push({
        type: 'note',
        description:
          'Сборка без VITE_GEOAPIFY_API_KEY: проверено принудительное отключение и 0 запросов; полный сценарий отзыва выполняется на сборке с ключом.',
      });
      return;
    }

    // 1. Включаем «Определять адрес» и дожидаемся записи в IndexedDB settings
    //    (используем click(), т.к. включение подтверждается асинхронно после коммита транзакции IDB).
    await addressSwitch.click();
    await expect(addressSwitch).toBeChecked();
    await expect
      .poll(async () => (await readIdbSettings(page))?.addressEnabled)
      .toBe(true);

    // 2. Включаем сбой QuotaExceededError ТОЛЬКО на записи в objectStore('settings').
    await setSettingsPutQuotaError(page, true);

    // 3. Отключаем «Определять адрес»: тумблер обязан выключиться сразу + предупреждение alert.
    await addressSwitch.click();
    await expect(addressSwitch).not.toBeChecked();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByRole('alert')).toContainText(/Не удалось сохранить отключение адреса/);

    // Подтверждаем, что сбой действительно помешал обновить запись в IndexedDB.
    expect((await readIdbSettings(page))?.addressEnabled).toBe(true);

    // 4. Перезагружаем страницу: переключатель обязан остаться ВЫКЛЮЧЕННЫМ.
    await page.reload({ waitUntil: 'load' });
    const switchAfterReload = page.getByRole('switch', { name: 'Определять адрес' });
    await expect(switchAfterReload).toBeVisible();
    await expect(switchAfterReload).not.toBeChecked();

    // 5. Открываем камеру, снимаем кадр с валидным GPS -> 0 запросов к Geoapify!
    const shutterBtn = await openCameraReady(page);
    await shutterBtn.click();
    await expect
      .poll(
        async () => {
          const snap = await getIdbSnapshot(page);
          return { photos: snap.photos.length, drafts: snap.draftIds.length };
        },
        { timeout: 15_000 },
      )
      .toEqual({ photos: 1, drafts: 0 });

    expect(geoapifyCalls).toEqual([]);
    const snap1 = await getIdbSnapshot(page);
    expect(snap1.photos[0].addressStatus).toBe('disabled');
    expect(snap1.photos[0].addressText).toBeNull();

    // 6. Явно включаем адрес заново в Настройках и проверяем штатное определение адреса.
    const bottomNav = page.getByRole('navigation', { name: 'Основная навигация' });
    await bottomNav.getByRole('button', { name: 'Настройки' }).click();
    const settingsAddressCheckbox = page.getByRole('checkbox', {
      name: 'Определять адрес',
    });
    await expect(settingsAddressCheckbox).not.toBeChecked();
    await settingsAddressCheckbox.click();
    await expect(settingsAddressCheckbox).toBeChecked();
    await expect
      .poll(async () => (await readIdbSettings(page))?.addressEnabled)
      .toBe(true);

    await bottomNav.getByRole('button', { name: 'Камера' }).click();
    const shutterBtn2 = await openCameraReady(page);
    await setSyntheticPosition(page, { lat: 55.691, lon: 37.541, accuracy: 11 });
    await expect(page.getByText('Точность ±11 м')).toBeVisible();
    await shutterBtn2.click();

    await expect
      .poll(
        async () => {
          const snap = await getIdbSnapshot(page);
          return { photos: snap.photos.length, drafts: snap.draftIds.length };
        },
        { timeout: 15_000 },
      )
      .toEqual({ photos: 2, drafts: 0 });

    expect(geoapifyCalls).toHaveLength(1);
    const snap2 = await getIdbSnapshot(page);
    expect(snap2.photos[1].addressStatus).toBe('resolved');
    expect(snap2.photos[1].addressText).toContain('Москва');
  });

  test('3B. Отзыв согласия из другого окна без BroadcastChannel -> 0 запросов к Geoapify', async ({
    page,
    context,
  }) => {
    test.setTimeout(60_000);
    const geoapifyCalls: string[] = [];

    await context.route('https://api.geoapify.com/v1/geocode/reverse*', async (route) => {
      geoapifyCalls.push(route.request().url());
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [
            {
              city: 'Москва',
              street: 'ул. Запретная',
              housenumber: '1',
              formatted: 'Москва, ул. Запретная, 1',
              datasource: {
                sourcename: 'openstreetmap',
                attribution: '© OpenStreetMap contributors',
              },
            },
          ],
        }),
      });
    });

    await disableBroadcastChannel(page);
    await installSyntheticDevice(page, {
      initialPosition: { lat: 55.68342, lon: 37.53018, accuracy: 12 },
    });

    await page.goto('/', { waitUntil: 'load' });
    const addressSwitch = page.getByRole('switch', { name: 'Определять адрес' });
    await expect(addressSwitch).toBeVisible();

    if (!(await addressSwitch.isEnabled())) {
      await expect(addressSwitch).toBeDisabled();
      expect(geoapifyCalls).toEqual([]);
      test.info().annotations.push({
        type: 'note',
        description:
          'Сборка без VITE_GEOAPIFY_API_KEY: проверено отключение и 0 запросов; полный сценарий между окнами выполняется на сборке с ключом.',
      });
      return;
    }

    await addressSwitch.click();
    await expect(addressSwitch).toBeChecked();
    await expect
      .poll(async () => (await readIdbSettings(page))?.addressEnabled)
      .toBe(true);

    const shutterBtn = await openCameraReady(page);

    const page2 = await context.newPage();
    try {
      await disableBroadcastChannel(page2);
      await installSyntheticDevice(page2);
      await page2.goto('/', { waitUntil: 'load' });

      await page2
        .getByRole('navigation', { name: 'Основная навигация' })
        .getByRole('button', { name: 'Настройки' })
        .click();

      const settingsCheckbox2 = page2.getByRole('checkbox', {
        name: 'Определять адрес',
      });
      await expect(settingsCheckbox2).toBeChecked();
      await settingsCheckbox2.click();
      await expect(settingsCheckbox2).not.toBeChecked();
      await expect
        .poll(async () => (await readIdbSettings(page2))?.addressEnabled)
        .toBe(false);

      // Возвращаемся в окно 1 (без BroadcastChannel) и делаем снимок — 0 запросов!
      await shutterBtn.click();
      await expect
        .poll(
          async () => {
            const snap = await getIdbSnapshot(page);
            return { photos: snap.photos.length, drafts: snap.draftIds.length };
          },
          { timeout: 15_000 },
        )
        .toEqual({ photos: 1, drafts: 0 });

      expect(geoapifyCalls).toEqual([]);
      const snap = await getIdbSnapshot(page);
      expect(snap.photos[0].addressStatus).toBe('disabled');
      expect(snap.photos[0].addressText).toBeNull();
    } finally {
      if (!page2.isClosed()) {
        await page2.close();
      }
    }
  });
});

// ============================================================================
// Группа 4 — Дефект 4: Пропущенные нажатия спуска при задержке JPEG 900 мс
// ============================================================================
test.describe('Регрессия 4: согласованность спуска при задержке кодирования JPEG 900 мс', () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName === 'webkit', WEBKIT_CAMERA_SKIP_REASON);
  });

  test('кнопка спуска блокируется на время 900 мс рендера JPEG, второй кадр фиксируется точно без подмены', async ({
    page,
  }) => {
    test.setTimeout(60_000);

    const pos1 = { lat: 55.681, lon: 37.531, accuracy: 11 };
    const pos2 = { lat: 55.712, lon: 37.589, accuracy: 19 };

    await installSyntheticDevice(page, {
      width: 1280,
      height: 720,
      initialFrameIndex: 1,
      initialPosition: pos1,
    });
    await installRegressionControls(page);

    await page.goto('/', { waitUntil: 'load' });
    const shutterBtn = await openCameraReady(page);
    await expect(page.getByText('Точность ±11 м')).toBeVisible();

    // Детерминированная задержка 900 мс + управляемый гейт только для полноразмерного image/jpeg.
    await configureCanvasToBlob(page, {
      mimeType: 'image/jpeg',
      delayMs: 900,
      gated: true,
      minSidePx: 500,
    });

    await setSyntheticFrame(page, 1);
    await shutterBtn.click();

    // Ждём фактического входа в рендер полноразмерного JPEG.
    await expect
      .poll(async () => (await getCanvasToBlobStats(page, 'image/jpeg')).pendingCount, {
        timeout: 10_000,
      })
      .toBe(1);

    // Во время 900 мс рендера JPEG кнопка спуска обязана быть disabled.
    await expect(shutterBtn).toBeDisabled();

    // Переключаем поток и координаты на Кадр #2 + Позицию 2 прямо во время рендера #1.
    await setSyntheticFrame(page, 2);
    await setSyntheticPosition(page, pos2);
    await expect(page.getByText('Точность ±19 м')).toBeVisible();

    // Пока рендер #1 не завершился, спуск остаётся заблокирован и второго скрытого захвата нет.
    await expect(shutterBtn).toBeDisabled();
    const midSnap = await getIdbSnapshot(page);
    expect(midSnap.photos).toHaveLength(0);
    expect(midSnap.draftIds).toHaveLength(1);

    // Отпускаем гейт (900 мс минимальная задержка всё равно отрабатывает) и снимаем гейт для #2.
    await releaseCanvasToBlobGate(page, 'image/jpeg', false);

    // Ждём разблокировки спуска и делаем 2-й кадр (Frame #2 + Position 2).
    await expect(shutterBtn).toBeEnabled({ timeout: 10_000 });
    await shutterBtn.click();

    await expect
      .poll(
        async () => {
          const snap = await getIdbSnapshot(page);
          return { photos: snap.photos.length, drafts: snap.draftIds.length };
        },
        { timeout: 15_000 },
      )
      .toEqual({ photos: 2, drafts: 0 });

    const finalSnap = await getIdbSnapshot(page);
    const [photo1, photo2] = finalSnap.photos;

    // Точное соответствие координат без подмены!
    expect(photo1.position?.latitude).toBeCloseTo(pos1.lat, 5);
    expect(photo1.position?.longitude).toBeCloseTo(pos1.lon, 5);
    expect(photo1.position?.accuracy).toBe(pos1.accuracy);

    expect(photo2.position?.latitude).toBeCloseTo(pos2.lat, 5);
    expect(photo2.position?.longitude).toBeCloseTo(pos2.lon, 5);
    expect(photo2.position?.accuracy).toBe(pos2.accuracy);

    // Точное соответствие цветов пикселей декодированных JPEG!
    const analysis1 = await analyzeJpegInBrowser(page, { photoId: photo1.id });
    const analysis2 = await analyzeJpegInBrowser(page, { photoId: photo2.id });
    expect(
      isRgbClose(analysis1.probeRgb, getExpectedFrameColor(1), 48),
      `Фото #1 должно иметь цвет кадра 1, получено ${analysis1.probeRgb.join(',')}`,
    ).toBe(true);
    expect(
      isRgbClose(analysis2.probeRgb, getExpectedFrameColor(2), 48),
      `Фото #2 должно иметь цвет кадра 2, получено ${analysis2.probeRgb.join(',')}`,
    ).toBe(true);
  });
});

// ============================================================================
// Группа 5 — Дефект 5: Отказ Web Locks (SecurityError на geoproof:draft:*)
// ============================================================================
test.describe('Регрессия 5: отказ Web Locks (SecurityError на geoproof:draft:*)', () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName === 'webkit', WEBKIT_CAMERA_SKIP_REASON);
  });

  test('нет необработанных исключений, кадр доступен в памяти для экспорта, повтора записи и подтверждённого отказа', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => {
      pageErrors.push(`${err.name}: ${err.message}`);
    });

    await installSyntheticDevice(page, {
      width: 1280,
      height: 720,
      initialFrameIndex: 1,
      initialPosition: { lat: 55.681, lon: 37.531, accuracy: 12 },
      shareBehavior: 'resolve',
    });
    await installRegressionControls(page);

    await page.goto('/', { waitUntil: 'load' });
    const shutterBtn = await openCameraReady(page);

    // 1. Включаем SecurityError только на geoproof:draft:* (geoproof:client работает).
    await setDraftLockSecurityError(page, true);
    await shutterBtn.click();

    await expect
      .poll(() => getDraftLockRejectedCount(page), { timeout: 5_000 })
      .toBeGreaterThanOrEqual(1);

    // Модал сбоя появляется, интерфейс не зависает на «Сохраняем… (1/3)».
    const failureDialog = page.getByRole('alertdialog');
    await expect(failureDialog).toBeVisible();
    await expect(
      failureDialog.getByText('Снимок не сохранён. Не закрывайте приложение'),
    ).toBeVisible();
    await expect(page.getByText('Сохраняем… (1/3)')).toHaveCount(0);

    const exportBtn = failureDialog.getByRole('button', { name: 'Экспортировать' });
    const retryBtn = failureDialog.getByRole('button', { name: 'Повторить запись' });
    const discardBtn = failureDialog.getByRole('button', {
      name: 'Не сохранять этот кадр',
    });
    await expect(exportBtn).toBeEnabled();
    await expect(retryBtn).toBeEnabled();
    await expect(discardBtn).toBeEnabled();

    // 2. Экспортируем JPEG прямо из памяти.
    await exportBtn.click();
    await expect.poll(async () => (await getSyntheticShareCalls(page)).length).toBe(1);
    const shareCalls = await getSyntheticShareCalls(page);
    expect(shareCalls[0].keys).toEqual(['files']);
    expect(shareCalls[0].fileCount).toBe(1);
    expect(shareCalls[0].fileNames[0]).toMatch(/\.jpg$/i);

    // 3. Снимаем сбой и нажимаем «Повторить запись» — фото #1 сохраняется без дубликатов.
    await setDraftLockSecurityError(page, false);
    await retryBtn.click();
    await expect(failureDialog).toBeHidden({ timeout: 15_000 });

    await expect
      .poll(
        async () => {
          const snap = await getIdbSnapshot(page);
          return {
            photos: snap.photos.length,
            images: snap.imageIds.length,
            thumbs: snap.thumbnailIds.length,
            drafts: snap.draftIds.length,
          };
        },
        { timeout: 15_000 },
      )
      .toEqual({ photos: 1, images: 1, thumbs: 1, drafts: 0 });

    // 4. Повторяем SecurityError -> подтверждённый отказ от кадра -> очередь свободна.
    await setDraftLockSecurityError(page, true);
    await setSyntheticFrame(page, 2);
    await expect(shutterBtn).toBeEnabled();
    await shutterBtn.click();

    await expect(failureDialog).toBeVisible();
    await discardBtn.click();
    await expect(
      failureDialog.getByText('Удалить несохранённый кадр?'),
    ).toBeVisible();
    await failureDialog
      .getByRole('button', { name: 'Удалить и не сохранять' })
      .click();
    await expect(failureDialog).toBeHidden();

    const snapAfterDiscard = await getIdbSnapshot(page);
    expect(snapAfterDiscard.photos).toHaveLength(1);
    expect(snapAfterDiscard.draftIds).toHaveLength(0);

    // 5. Снимаем сбой -> следующий спуск сразу сохраняет фото #2.
    await setDraftLockSecurityError(page, false);
    await setSyntheticFrame(page, 3);
    await expect(shutterBtn).toBeEnabled();
    await shutterBtn.click();

    await expect
      .poll(
        async () => {
          const snap = await getIdbSnapshot(page);
          return { photos: snap.photos.length, drafts: snap.draftIds.length };
        },
        { timeout: 15_000 },
      )
      .toEqual({ photos: 2, drafts: 0 });

    expect(pageErrors).toEqual([]);
  });
});

// ============================================================================
// Группа 6 — Дефект 6: Мобильная компоновка и видимость в границах экрана
// ============================================================================
test.describe('Регрессия 6: мобильная компоновка, видимость в границах экрана и цели >= 48 px', () => {
  test('6a. Первый экран (онбординг): «Открыть камеру» видна без прокрутки в 390×844, 844×390 и 320×568', async ({
    page,
  }) => {
    await installSyntheticDevice(page);

    const viewports = [
      { width: 390, height: 844 },
      { width: 844, height: 390 },
      { width: 320, height: 568 },
    ];

    await page.setViewportSize(viewports[0]);
    await page.goto('/', { waitUntil: 'load' });

    const openCameraBtn = page.getByRole('button', { name: 'Открыть камеру' });
    const intro = page.getByRole('main', { name: 'Первый вход в GeoProof' });
    const logo = intro.locator('img[src="/favicon.svg"]');
    await logo.evaluate((image) => (image as unknown as { decode(): Promise<void> }).decode());
    for (const vp of viewports) {
      await page.setViewportSize(vp);
      await expectBoxInsideViewport(logo, vp, 'Логотип GeoProof');
      await expectBoxInsideViewport(
        openCameraBtn,
        vp,
        `Онбординг «Открыть камеру» (${vp.width}×${vp.height})`,
        48,
      );
    }
    const guide = intro.getByText('Установите на главный экран');
    const steps = intro.getByText(/В Safari нажмите/);
    await expect(steps).toBeHidden();
    await guide.click();
    await expect(steps).toBeVisible();
    await guide.click();
    await expect(steps).toBeHidden();
  });

  test('Миниатюра после съёмки не сдвигает спуск и настройки за край экрана', async ({
    page, browserName,
  }) => {
    test.skip(browserName === 'webkit', WEBKIT_CAMERA_SKIP_REASON);
    await installSyntheticDevice(page, { width: 1080, height: 1920 });
    await page.setViewportSize({ width: 393, height: 700 });
    await page.goto('/');
    const shutter = await openCameraReady(page);
    const controls = page.getByRole('navigation', { name: 'Управление камерой' });
    const settings = controls.getByRole('button', { name: 'Настройки' });
    const thumb = controls.getByRole('img', { name: 'Последний снимок' });
    await shutter.click();
    await expect(thumb).toBeVisible();
    await thumb.evaluate((image) => (image as unknown as { decode(): Promise<void> }).decode());

    for (const vp of [
      { width: 393, height: 700 },
      { width: 320, height: 568 },
      { width: 844, height: 390 },
    ]) {
      await page.setViewportSize(vp);
      for (const button of await controls.getByRole('button').all()) {
        await expectBoxInsideViewport(button, vp, 'Кнопка после сохранения кадра', 48);
      }
      const box = await shutter.boundingBox();
      if (vp.height > vp.width && box) {
        expect(Math.abs(box.x + box.width / 2 - vp.width / 2)).toBeLessThan(1);
      }
      await settings.click({ trial: true });
    }
  });

  test('Просмотр снимка поверх навигации на узком экране с отдельным слоем прокрутки', async ({
    page, browserName,
  }) => {
    test.skip(browserName === 'webkit', WEBKIT_CAMERA_SKIP_REASON);
    await installSyntheticDevice(page, { width: 1080, height: 1920 });
    await page.setViewportSize({ width: 393, height: 852 });
    await page.goto('/');
    const shutter = await openCameraReady(page);
    await shutter.click();
    await page.getByRole('button', { name: 'Открыть последний снимок' }).click();
    const viewer = page.getByRole('dialog');
    await expect(viewer.getByRole('img')).toBeVisible();
    // Воспроизводим отдельный контекст наложения прокручиваемой области в Safari.
    await page.locator('main').evaluate((main) => {
      (main as unknown as { style: { isolation: string } }).style.isolation = 'isolate';
    });
    const remove = viewer.getByRole('button', { name: 'Удалить', exact: true });
    const share = viewer.getByRole('button', { name: 'Поделиться / Сохранить' });
    for (const vp of [
      { width: 393, height: 852 },
      { width: 320, height: 568 },
      { width: 844, height: 390 },
    ]) {
      await page.setViewportSize(vp);
      for (const button of [remove, share, viewer.getByRole('button', { name: 'Скачать' })]) {
        await expectBoxInsideViewport(button, vp, 'Действие с фото', 48);
        await button.click({ trial: true, timeout: 2000 });
      }
      await remove.click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Отмена' }).click();
      await expect(viewer).toBeVisible();
    }
    await viewer.getByRole('button', { name: 'Закрыть' }).click();
    await expect(page.getByRole('navigation', { name: 'Основная навигация' })).toBeVisible();
  });

  test('6b. Камера после прокрутки, повороты, верхний баннер обновления и полноэкранный просмотр в ландшафте', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name === 'webkit', WEBKIT_CAMERA_SKIP_REASON);
    test.setTimeout(90_000);

    const fixture = await createSwitchableBuildPair();
    try {
      await installSyntheticDevice(page, {
        width: 1280,
        height: 720,
        initialFrameIndex: 1,
        initialPosition: { lat: 55.681, lon: 37.531, accuracy: 12 },
      });

      const portrait = { width: 390, height: 844 };
      const landscape = { width: 844, height: 390 };
      const narrow = { width: 320, height: 568 };

      await page.setViewportSize(portrait);
      await page.goto(fixture.server.url, { waitUntil: 'load' });

      // Прокручиваем контейнер онбординга вниз перед переходом в камеру.
      await page.evaluate(() => {
        const env = globalThis as unknown as {
          scrollTo: (x: number, y: number) => void;
          document: {
            querySelector: (
              sel: string,
            ) => { scrollTop: number; scrollHeight: number } | null;
          };
        };
        const onboarding = env.document.querySelector('main[aria-label="Первый вход в GeoProof"]');
        if (onboarding) {
          onboarding.scrollTop = onboarding.scrollHeight;
        }
        env.scrollTo(0, 500);
      });

      await page.getByRole('button', { name: 'Открыть камеру' }).click();
      const shutterBtn = await openCameraReady(page);

      const assertCameraBounds = async (
        vp: { width: number; height: number },
        contextLabel: string,
      ) => {
        await page.setViewportSize(vp);
        await expect(shutterBtn).toBeVisible();

        const docMetrics = await page.evaluate(() => {
          const env = globalThis as unknown as {
            scrollY: number;
            document: { documentElement: { scrollHeight: number } };
          };
          return {
            scrollHeight: env.document.documentElement.scrollHeight,
            scrollY: env.scrollY,
          };
        });
        expect(
          docMetrics.scrollHeight,
          `${contextLabel}: высота документа (${docMetrics.scrollHeight}) <= viewport (${vp.height})`,
        ).toBeLessThanOrEqual(vp.height + 1);
        expect(docMetrics.scrollY, `${contextLabel}: scrollY === 0`).toBe(0);

        const statusBadge = page.getByText(/Точность ±\d+ м/).locator('..');
        await expectBoxInsideViewport(
          statusBadge,
          vp,
          `${contextLabel}: бейдж точности`,
        );
        await expectBoxInsideViewport(
          page.locator('video'),
          vp,
          `${contextLabel}: <video>`,
        );
        await expectBoxInsideViewport(
          shutterBtn,
          vp,
          `${contextLabel}: кнопка спуска`,
          48,
        );
        await expectBoxInsideViewport(
          page.getByRole('button', { name: 'Снять без геоданных' }),
          vp,
          `${contextLabel}: съёмка без геоданных`,
          48,
        );

        const cameraControls = page
          .getByRole('navigation', { name: 'Управление камерой' })
          .getByRole('button');
        const controlCount = await cameraControls.count();
        expect(controlCount).toBeGreaterThanOrEqual(3);
        for (let i = 0; i < controlCount; i += 1) {
          await expectBoxInsideViewport(
            cameraControls.nth(i),
            vp,
            `${contextLabel}: кнопка панели камеры #${i}`,
            48,
          );
        }

        const navButtons = page
          .getByRole('navigation', { name: 'Основная навигация' })
          .getByRole('button');
        expect(await navButtons.count()).toBe(3);
        for (let i = 0; i < 3; i += 1) {
          await expectBoxInsideViewport(
            navButtons.nth(i),
            vp,
            `${contextLabel}: кнопка навигации #${i}`,
            48,
          );
        }
      };

      // 1. Повороты 390×844 -> 844×390 -> 320×568
      await assertCameraBounds(portrait, 'Портрет 390×844');
      await assertCameraBounds(landscape, 'Ландшафт 844×390');
      await assertCameraBounds(narrow, 'Узкий экран 320×568');

      // 2. Верхний баннер обновления поверх камеры (портрет и ландшафт)
      const swActive = await waitForServiceWorkerActivated(page);
      expect(swActive).toBe(true);
      await openCameraReady(page);

      fixture.server.setActiveDir(fixture.distB);
      await triggerSwUpdateCheck(page);
      await expect(page.getByText('Доступна новая версия GeoProof')).toBeVisible({
        timeout: 15_000,
      });

      await assertCameraBounds(portrait, 'Портрет 390×844 с баннером обновления');
      await assertCameraBounds(landscape, 'Ландшафт 844×390 с баннером обновления');

      await page.getByRole('button', { name: 'Позже', exact: true }).click();
      await expect(page.getByText('Доступна новая версия GeoProof')).toBeHidden();
      await assertCameraBounds(portrait, 'Портрет 390×844 после закрытия баннера');

      // 3. Снимаем фото и проверяем полноэкранный просмотр Галереи в ландшафте 844×390
      await shutterBtn.click();
      await expect
        .poll(
          async () => {
            const snap = await getIdbSnapshot(page);
            return { photos: snap.photos.length, drafts: snap.draftIds.length };
          },
          { timeout: 15_000 },
        )
        .toEqual({ photos: 1, drafts: 0 });

      await page.setViewportSize(landscape);
      await page
        .getByRole('navigation', { name: 'Основная навигация' })
        .getByRole('button', { name: 'Галерея' })
        .click();

      const thumbCard = page.locator('button[aria-label^="Открыть снимок "]').first();
      await expect(thumbCard).toBeVisible();
      await thumbCard.click();

      const viewer = page.getByRole('dialog');
      await expect(viewer).toBeVisible();
      const viewerImg = viewer.locator('img').first();
      await expect(viewerImg).toBeVisible();

      await expectBoxInsideViewport(
        viewerImg,
        landscape,
        'Просмотрщик в ландшафте 844×390: изображение',
      );
      await expectBoxInsideViewport(
        viewer.getByRole('button', { name: 'Поделиться / Сохранить' }),
        landscape,
        'Просмотрщик в ландшафте 844×390: Поделиться / Сохранить',
        48,
      );
      await expectBoxInsideViewport(
        viewer.getByRole('button', { name: 'Скачать' }),
        landscape,
        'Просмотрщик в ландшафте 844×390: Скачать',
        48,
      );
      await expectBoxInsideViewport(
        viewer.getByRole('button', { name: 'Удалить' }),
        landscape,
        'Просмотрщик в ландшафте 844×390: Удалить',
        48,
      );
    } finally {
      await fixture.cleanup();
    }
  });
});

// ============================================================================
// Группа 7 — Дефект 7: Точный статус офлайн-оболочки
// ============================================================================
test.describe('Регрессия 7: точный статус готовности офлайн-оболочки', () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName === 'webkit', WEBKIT_SW_SKIP_REASON);
  });

  test('первая установка, повторный запуск онлайн, холодный запуск офлайн со съёмкой/скачиванием и ошибка регистрации SW (HTTP 500)', async ({
    page,
    context,
    browser,
  }) => {
    test.setTimeout(90_000);
    const defaultDist = process.env.E2E_DIST_A
      ? path.resolve(process.env.E2E_DIST_A)
      : path.resolve(process.cwd(), 'dist');
    const server = await startLocalStaticServer(defaultDist);

    try {
      await installSyntheticDevice(page, {
        width: 1280,
        height: 720,
        initialFrameIndex: 1,
        initialPosition: { lat: 55.681, lon: 37.531, accuracy: 12 },
      });

      const bottomNav = page.getByRole('navigation', { name: 'Основная навигация' });

      // 1. Первая загрузка: ждём активации SW -> Настройки показывают «Готово к автономному запуску».
      await page.goto(server.url, { waitUntil: 'load' });
      await page.evaluate(async () => {
        const nav = (globalThis as unknown as {
          navigator: { serviceWorker?: { ready: Promise<unknown> } };
        }).navigator;
        await nav.serviceWorker?.ready;
      });

      await bottomNav.getByRole('button', { name: 'Настройки' }).click();
      await expect(page.getByText('Готово к автономному запуску')).toBeVisible({
        timeout: 15_000,
      });

      // 2. Повторная загрузка онлайн с активным контроллером -> статус сохраняется!
      const swActive = await waitForServiceWorkerActivated(page);
      expect(swActive).toBe(true);
      await bottomNav.getByRole('button', { name: 'Настройки' }).click();
      await expect(page.getByText('Готово к автономному запуску')).toBeVisible({
        timeout: 10_000,
      });

      // 3. Холодный запуск офлайн -> статус по-прежнему «Готово к автономному запуску»,
      //    плюс успешная съёмка и скачивание JPEG без сети!
      await context.setOffline(true);
      try {
        await page.reload({ waitUntil: 'load' });
        await bottomNav.getByRole('button', { name: 'Настройки' }).click();
        await expect(page.getByText('Готово к автономному запуску')).toBeVisible({
          timeout: 10_000,
        });
        await expect(page.getByText('Нет сети (офлайн)')).toBeVisible();

        await bottomNav.getByRole('button', { name: 'Камера' }).click();
        const shutterBtn = await openCameraReady(page);
        await shutterBtn.click();

        await expect
          .poll(
            async () => {
              const snap = await getIdbSnapshot(page);
              return { photos: snap.photos.length, drafts: snap.draftIds.length };
            },
            { timeout: 15_000 },
          )
          .toEqual({ photos: 1, drafts: 0 });

        await bottomNav.getByRole('button', { name: 'Галерея' }).click();
        const card = page.locator('button[aria-label^="Открыть снимок "]').first();
        await expect(card).toBeVisible();
        await card.click();

        const viewer = page.getByRole('dialog');
        await expect(viewer).toBeVisible();
        const [download] = await Promise.all([
          page.waitForEvent('download'),
          viewer.getByRole('button', { name: 'Скачать' }).click(),
        ]);
        const downloadedPath = await download.path();
        expect(downloadedPath).toBeTruthy();
        const bytes = await readFile(downloadedPath as string);
        expect(bytes[0]).toBe(0xff);
        expect(bytes[1]).toBe(0xd8);
      } finally {
        await context.setOffline(false);
      }
    } finally {
      await server.close();
    }

    // 4. Ошибка регистрации SW (HTTP 500 на /sw.js) в чистом контексте.
    const failingServer = await startLocalStaticServer(defaultDist, {
      failSwWith500: true,
    });
    const errorContext = await browser.newContext();
    try {
      const errorPage = await errorContext.newPage();
      await installSyntheticDevice(errorPage);
      await errorPage.goto(failingServer.url, { waitUntil: 'load' });
      await errorPage
        .getByRole('navigation', { name: 'Основная навигация' })
        .getByRole('button', { name: 'Настройки' })
        .click();

      await expect(
        errorPage.getByText(
          'Ошибка регистрации сервис-воркера — автономный запуск недоступен',
        ),
      ).toBeVisible({ timeout: 15_000 });
      await expect(
        errorPage.getByText('Ожидает активации сервис-воркера'),
      ).toHaveCount(0);
    } finally {
      await errorContext.close();
      await failingServer.close();
    }
  });
});

// ============================================================================
// Группа 8 — Round-2 Дефект 1: Двойной отказ IDB + localStorage при отзыве согласия
// ============================================================================
test.describe('Регрессия 8: двойной отказ IDB + localStorage при отзыве согласия и возврат из фона', () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName === 'webkit', WEBKIT_CAMERA_SKIP_REASON);
  });

  test('отзыв при двойном QuotaExceededError переживает visibilitychange, авто-исцеляется после восстановления записи, переживает перезагрузку и разрешает новое явное включение', async ({
    page,
    context,
  }) => {
    test.setTimeout(90_000);
    const geoapifyCalls: string[] = [];

    await context.route('https://api.geoapify.com/v1/geocode/reverse*', async (route) => {
      geoapifyCalls.push(route.request().url());
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [
            {
              city: 'Москва',
              street: 'ул. Проверочная',
              housenumber: '8',
              formatted: 'Москва, ул. Проверочная, 8',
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
      width: 1280,
      height: 720,
      initialFrameIndex: 1,
      initialPosition: { lat: 55.68342, lon: 37.53018, accuracy: 12 },
    });
    await installRegressionControls(page);

    await page.goto('/', { waitUntil: 'load' });
    const addressSwitch = page.getByRole('switch', { name: 'Определять адрес' });
    await expect(addressSwitch).toBeVisible();

    if (!(await addressSwitch.isEnabled())) {
      await expect(addressSwitch).toBeDisabled();
      await expect(addressSwitch).not.toBeChecked();
      expect(geoapifyCalls).toEqual([]);
      test.info().annotations.push({
        type: 'note',
        description:
          'Сборка без VITE_GEOAPIFY_API_KEY: проверено принудительное отключение и 0 запросов; полный сценарий двойного отказа выполняется на сборке с ключом.',
      });
      return;
    }

    const bottomNav = page.getByRole('navigation', { name: 'Основная навигация' });

    // 1. Включаем «Определять адрес» и дожидаемся записи в IndexedDB.
    await addressSwitch.click();
    await expect(addressSwitch).toBeChecked();
    await expect
      .poll(async () => (await readIdbSettings(page))?.addressEnabled)
      .toBe(true);

    // 2. Включаем QuotaExceededError ОДНОВРЕМЕННО на settings.put и localStorage.setItem(consent).
    await setSettingsPutQuotaError(page, true);
    await setConsentLocalStorageQuotaError(page, true);

    // 3. Отключаем «Определять адрес» -> тумблер выключен, видно предупреждение о риске при закрытии/перезагрузке.
    await addressSwitch.click();
    await expect(addressSwitch).not.toBeChecked();
    const onboardingAlert = page.getByRole('alert');
    await expect(onboardingAlert).toBeVisible();
    await expect(onboardingAlert).toContainText('При закрытии или перезагрузке');
    expect((await readIdbSettings(page))?.addressEnabled).toBe(true);

    // ===== Случай A: обе записи ВСЁ ЕЩЁ падают =====
    await simulateVisibilityReturn(page);
    await expect
      .poll(async () => (await readIdbSettings(page))?.addressEnabled)
      .toBe(true);
    await expect(addressSwitch).not.toBeChecked();
    await expect(onboardingAlert).toBeVisible();
    await expect(onboardingAlert).toContainText('При закрытии или перезагрузке');

    // Открываем камеру и делаем снимок с валидным GPS -> 0 запросов Geoapify и addressStatus === 'disabled'.
    const shutterBtnA = await openCameraReady(page);
    await shutterBtnA.click();
    await expect
      .poll(
        async () => {
          const snap = await getIdbSnapshot(page);
          return { photos: snap.photos.length, drafts: snap.draftIds.length };
        },
        { timeout: 15_000 },
      )
      .toEqual({ photos: 1, drafts: 0 });

    expect(geoapifyCalls).toEqual([]);
    const snapA = await getIdbSnapshot(page);
    expect(snapA.photos[0].addressStatus).toBe('disabled');
    expect(snapA.photos[0].addressText).toBeNull();

    // ===== Случай B: обе записи ВОССТАНОВЛЕНЫ =====
    await setSettingsPutQuotaError(page, false);
    await setConsentLocalStorageQuotaError(page, false);

    await bottomNav.getByRole('button', { name: 'Настройки' }).click();
    const settingsCheckbox = page.getByRole('checkbox', { name: 'Определять адрес' });
    await expect(settingsCheckbox).toBeVisible();
    await expect(settingsCheckbox).not.toBeChecked();

    await simulateVisibilityReturn(page);

    // Запрет авто-исцеляется в IndexedDB, переключатель остаётся выключенным, предупреждение исчезает.
    await expect
      .poll(async () => (await readIdbSettings(page))?.addressEnabled, {
        timeout: 10_000,
      })
      .toBe(false);
    await expect(settingsCheckbox).not.toBeChecked();
    await expect(page.getByText(/При закрытии или перезагрузке/)).toHaveCount(0);

    await bottomNav.getByRole('button', { name: 'Камера' }).click();
    const shutterBtnB = await openCameraReady(page);
    await setSyntheticFrame(page, 2);
    await setSyntheticPosition(page, { lat: 55.688, lon: 37.538, accuracy: 11 });
    await expect(page.getByText('Точность ±11 м')).toBeVisible();
    await shutterBtnB.click();

    await expect
      .poll(
        async () => {
          const snap = await getIdbSnapshot(page);
          return { photos: snap.photos.length, drafts: snap.draftIds.length };
        },
        { timeout: 15_000 },
      )
      .toEqual({ photos: 2, drafts: 0 });

    expect(geoapifyCalls).toEqual([]);
    const snapB = await getIdbSnapshot(page);
    expect(snapB.photos[1].addressStatus).toBe('disabled');
    expect(snapB.photos[1].addressText).toBeNull();

    // ===== Случай C: перезагрузка после авто-исцеления =====
    await page.reload({ waitUntil: 'load' });
    await bottomNav.getByRole('button', { name: 'Настройки' }).click();
    const settingsCheckboxC = page.getByRole('checkbox', { name: 'Определять адрес' });
    await expect(settingsCheckboxC).toBeVisible();
    await expect(settingsCheckboxC).not.toBeChecked();
    await expect(page.getByText(/При закрытии или перезагрузке/)).toHaveCount(0);

    await bottomNav.getByRole('button', { name: 'Камера' }).click();
    const shutterBtnC = await openCameraReady(page);
    await setSyntheticFrame(page, 3);
    await setSyntheticPosition(page, { lat: 55.691, lon: 37.541, accuracy: 13 });
    await expect(page.getByText('Точность ±13 м')).toBeVisible();
    await shutterBtnC.click();

    await expect
      .poll(
        async () => {
          const snap = await getIdbSnapshot(page);
          return { photos: snap.photos.length, drafts: snap.draftIds.length };
        },
        { timeout: 15_000 },
      )
      .toEqual({ photos: 3, drafts: 0 });

    expect(geoapifyCalls).toEqual([]);
    const snapC = await getIdbSnapshot(page);
    expect(snapC.photos[2].addressStatus).toBe('disabled');

    // ===== Случай D: новое явное включение =====
    await bottomNav.getByRole('button', { name: 'Настройки' }).click();
    const settingsCheckboxD = page.getByRole('checkbox', { name: 'Определять адрес' });
    await expect(settingsCheckboxD).not.toBeChecked();
    await settingsCheckboxD.click();
    await expect(settingsCheckboxD).toBeChecked();
    await expect
      .poll(async () => (await readIdbSettings(page))?.addressEnabled)
      .toBe(true);

    await bottomNav.getByRole('button', { name: 'Камера' }).click();
    const shutterBtnD = await openCameraReady(page);
    await setSyntheticFrame(page, 4);
    await setSyntheticPosition(page, { lat: 55.695, lon: 37.545, accuracy: 10 });
    await expect(page.getByText('Точность ±10 м')).toBeVisible();
    await shutterBtnD.click();

    await expect
      .poll(
        async () => {
          const snap = await getIdbSnapshot(page);
          return { photos: snap.photos.length, drafts: snap.draftIds.length };
        },
        { timeout: 15_000 },
      )
      .toEqual({ photos: 4, drafts: 0 });

    expect(geoapifyCalls).toHaveLength(1);
    const snapD = await getIdbSnapshot(page);
    expect(snapD.photos[3].addressStatus).toBe('resolved');
    expect(snapD.photos[3].addressText).toContain('Москва');
  });
});

// ============================================================================
// Группа 9 — Round-2 Дефект 2: Отказ Web Locks для ВСЕХ имён с предохранителем 100
// ============================================================================
test.describe('Регрессия 9: отказ Web Locks для всех имён (предохранитель 100), нет цикла и «✓ Сохраняем…», безопасность 2 окон', () => {
  test('9A. Отказ всех имён Web Locks при съёмке: нет цикла geoproof:busy, UI отзывчив, нет «Сохраняем…», экспорт из памяти и повтор записи без дубликатов', async ({
    page,
    browserName,
  }) => {
    test.skip(browserName === 'webkit', WEBKIT_CAMERA_SKIP_REASON);
    test.setTimeout(60_000);

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => {
      pageErrors.push(`${err.name}: ${err.message}`);
    });

    await installSyntheticDevice(page, {
      width: 1280,
      height: 720,
      initialFrameIndex: 1,
      initialPosition: { lat: 55.681, lon: 37.531, accuracy: 12 },
      shareBehavior: 'resolve',
    });
    await installRegressionControls(page);

    await page.goto('/', { waitUntil: 'load' });
    const shutterBtn = await openCameraReady(page);

    // Все имена Web Locks отклоняются с SecurityError (предохранитель на 100 отказов на имя).
    await installAllWebLocksSecurityError(page, 100);
    await shutterBtn.click();

    const failureDialog = page.getByRole('alertdialog');
    await expect(failureDialog).toBeVisible({ timeout: 10_000 });
    await expect(
      failureDialog.getByText('Снимок не сохранён. Не закрывайте приложение'),
    ).toBeVisible();

    // Проверяем, что цикл событий и UI НЕ заблокированы микрозадачами.
    const timerElapsedMs = await page.evaluate(async () => {
      const start = performance.now();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 50);
      });
      return performance.now() - start;
    });
    expect(timerElapsedMs).toBeLessThan(1_500);

    // Проверяем точное число попыток Web Locks по именам: никакого цикла повторов!
    const lockCounts = await getWebLocksAttemptCounts(page);
    const busyAttempts = lockCounts['geoproof:busy'] ?? 0;
    expect(busyAttempts).toBeGreaterThanOrEqual(1);
    expect(busyAttempts).toBeLessThanOrEqual(2);

    const draftLockEntries = Object.entries(lockCounts).filter(([name]) =>
      name.startsWith('geoproof:draft:'),
    );
    expect(draftLockEntries).toHaveLength(1);
    expect(draftLockEntries[0][1]).toBe(1);

    // В верхней панели статуса НЕ отображается противоречивое «Сохраняем…» / «✓ Сохраняем…».
    await expect(page.getByText(/Сохраняем…/)).toHaveCount(0);

    // Экспорт JPEG из памяти работает.
    await failureDialog.getByRole('button', { name: 'Экспортировать' }).click();
    await expect.poll(async () => (await getSyntheticShareCalls(page)).length).toBe(1);
    const shareCalls = await getSyntheticShareCalls(page);
    expect(shareCalls[0].keys).toEqual(['files']);
    expect(shareCalls[0].fileCount).toBe(1);
    expect(shareCalls[0].fileNames[0]).toMatch(/\.jpg$/i);

    // Снимаем отказ Web Locks -> «Повторить запись» сохраняет 1 фото без дубликатов.
    await disableAllWebLocksSecurityError(page);
    await failureDialog.getByRole('button', { name: 'Повторить запись' }).click();
    await expect(failureDialog).toBeHidden({ timeout: 15_000 });

    await expect
      .poll(
        async () => {
          const snap = await getIdbSnapshot(page);
          return {
            photos: snap.photos.length,
            images: snap.imageIds.length,
            thumbs: snap.thumbnailIds.length,
            drafts: snap.draftIds.length,
          };
        },
        { timeout: 15_000 },
      )
      .toEqual({ photos: 1, images: 1, thumbs: 1, drafts: 0 });

    // Следующий снимок принимается и сохраняется штатно.
    await setSyntheticFrame(page, 2);
    await expect(shutterBtn).toBeEnabled();
    await shutterBtn.click();

    await expect
      .poll(
        async () => {
          const snap = await getIdbSnapshot(page);
          return {
            photos: snap.photos.length,
            images: snap.imageIds.length,
            thumbs: snap.thumbnailIds.length,
            drafts: snap.draftIds.length,
          };
        },
        { timeout: 15_000 },
      )
      .toEqual({ photos: 2, images: 2, thumbs: 2, drafts: 0 });

    expect(pageErrors).toEqual([]);
  });

  test('9B. Обновление PWA в двух окнах при отказе Web Locks для всех имён: без перезагрузки, понятная причина, нет цикла geoproof:client и спуск разблокируется', async ({
    page,
    context,
    browserName,
  }) => {
    test.skip(browserName === 'webkit', WEBKIT_SW_SKIP_REASON);
    test.setTimeout(60_000);

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => {
      pageErrors.push(`page1:${err.name}: ${err.message}`);
    });

    const fixture = await createSwitchableBuildPair();
    const page2 = await context.newPage();
    page2.on('pageerror', (err) => {
      pageErrors.push(`page2:${err.name}: ${err.message}`);
    });

    try {
      const shutterBtn = await setupBuildAWithWaitingBuildB(page, fixture);
      await setNoReloadMarker(page, 'win1-stay-on-locks-error');

      await installSyntheticDevice(page2, {
        width: 1280,
        height: 720,
        initialFrameIndex: 2,
        initialPosition: { lat: 55.682, lon: 37.532, accuracy: 12 },
      });
      await installRegressionControls(page2);
      await page2.goto(fixture.server.url, { waitUntil: 'load' });
      await setNoReloadMarker(page2, 'win2-stay-on-locks-error');

      // Включаем отказ всех имён Web Locks перед нажатием «Обновить».
      await installAllWebLocksSecurityError(page, 100);
      await page.getByRole('button', { name: 'Обновить', exact: true }).click();

      // Причина отказа явно указывает на недоступность блокировок браузера.
      await expect(page.getByText(/блокировки браузера/i)).toBeVisible({
        timeout: 10_000,
      });

      // Ни одно из двух окон не перезагрузилось, SKIP_WAITING не отправлялся.
      expect(await getNoReloadMarker(page)).toBe('win1-stay-on-locks-error');
      expect(await getNoReloadMarker(page2)).toBe('win2-stay-on-locks-error');
      expect(await getSwSkipWaitingCount(page)).toBe(0);

      // Нет цикла запросов geoproof:client.
      const lockCounts = await getWebLocksAttemptCounts(page);
      const clientAttempts = lockCounts['geoproof:client'] ?? 0;
      expect(clientAttempts).toBeGreaterThanOrEqual(1);
      expect(clientAttempts).toBeLessThanOrEqual(2);

      // Спуск разблокируется, пользователь может продолжить съёмку.
      await expect(shutterBtn).toBeEnabled({ timeout: 5_000 });
      await disableAllWebLocksSecurityError(page);
      await shutterBtn.click();

      await expect
        .poll(
          async () => {
            const snap = await getIdbSnapshot(page);
            return { photos: snap.photos.length, drafts: snap.draftIds.length };
          },
          { timeout: 15_000 },
        )
        .toEqual({ photos: 1, drafts: 0 });

      expect(pageErrors).toEqual([]);
    } finally {
      if (!page2.isClosed()) {
        await page2.close();
      }
      await fixture.cleanup();
    }
  });
});

// ============================================================================
// Группа 10 — Round-2 Дефект 3: Неполный офлайн-кеш, восстановление онлайн и холодный офлайн-запуск
// ============================================================================
test.describe('Регрессия 10: проверка полноты офлайн-кеша (JS/HTML/CSS и чужая версия), восстановление онлайн и холодный запуск без сети', () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName === 'webkit', WEBKIT_SW_SKIP_REASON);
  });

  test('удаление JS, HTML, CSS и подмена версии в Cache Storage обнаруживаются, восстанавливаются онлайн без потери IndexedDB и выдерживают холодный офлайн-запуск после очистки HTTP-кеша', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const defaultDist = process.env.E2E_DIST_A
      ? path.resolve(process.env.E2E_DIST_A)
      : path.resolve(process.cwd(), 'dist');
    const server = await startLocalStaticServer(defaultDist);

    try {
      await installSyntheticDevice(page, {
        width: 1280,
        height: 720,
        initialFrameIndex: 1,
        initialPosition: { lat: 55.681, lon: 37.531, accuracy: 12 },
      });

      await page.goto(server.url, { waitUntil: 'load' });
      const swActive = await waitForServiceWorkerActivated(page);
      expect(swActive).toBe(true);

      // Снимаем 2 уникальных кадра онлайн и фиксируем их ID и SHA-256.
      const shutterBtn = await openCameraReady(page);
      for (let i = 1; i <= 2; i += 1) {
        await setSyntheticFrame(page, i);
        await setSyntheticPosition(page, {
          lat: 55.68 + i * 0.002,
          lon: 37.53 + i * 0.002,
          accuracy: 10 + i,
        });
        await expect(page.getByText(`Точность ±${10 + i} м`)).toBeVisible();
        await expect(shutterBtn).toBeEnabled();
        await shutterBtn.click();
        await expect
          .poll(
            async () => {
              const snap = await getIdbSnapshot(page);
              return { photos: snap.photos.length, drafts: snap.draftIds.length };
            },
            { timeout: 15_000 },
          )
          .toEqual({ photos: i, drafts: 0 });
      }

      const initialSnap = await getIdbSnapshot(page);
      expect(initialSnap.photos).toHaveLength(2);
      const initialDigests = await getPhotoSha256Map(page);
      expect(Object.keys(initialDigests)).toHaveLength(2);

      const bottomNav = page.getByRole('navigation', { name: 'Основная навигация' });
      const settingsSection = page.locator('section[aria-label="Настройки приложения"]');

      await bottomNav.getByRole('button', { name: 'Настройки' }).click();
      await expect(
        settingsSection.getByText('Готово к автономному запуску'),
      ).toBeVisible({ timeout: 15_000 });

      const deleteCacheEntriesByPattern = async (
        patternSource: string,
      ): Promise<number> => {
        return page.evaluate(async (source: string) => {
          interface BrowserCacheLike {
            keys: () => Promise<Array<{ url: string }>>;
            delete: (req: { url: string }) => Promise<boolean>;
          }
          const cachesApi = (globalThis as unknown as {
            caches: {
              keys: () => Promise<string[]>;
              open: (name: string) => Promise<BrowserCacheLike>;
            };
          }).caches;
          const regex = new RegExp(source, 'i');
          const cacheNames = await cachesApi.keys();
          let deletedCount = 0;
          for (const cacheName of cacheNames) {
            const cache = await cachesApi.open(cacheName);
            const requests = await cache.keys();
            for (const req of requests) {
              const pathname = new URL(req.url).pathname;
              if (regex.test(pathname)) {
                const removed = await cache.delete(req);
                if (removed) {
                  deletedCount += 1;
                }
              }
            }
          }
          return deletedCount;
        }, patternSource);
      };

      // ===== Часть A: удаляем ТОЛЬКО основной /assets/index-*.js =====
      const deletedJs = await deleteCacheEntriesByPattern('^/assets/index-.*\\.js$');
      expect(deletedJs).toBeGreaterThanOrEqual(1);

      // Инициируем перепроверку синтетическим событием controllerchange.
      await page.evaluate(() => {
        const sw = (globalThis as unknown as {
          navigator: {
            serviceWorker?: { dispatchEvent: (event: Event) => boolean };
          };
        }).navigator.serviceWorker;
        sw?.dispatchEvent(new Event('controllerchange'));
      });

      await expect(
        settingsSection.getByText(
          'Офлайн-кеш неполный — автономный запуск не гарантирован',
        ),
      ).toBeVisible({ timeout: 10_000 });
      const repairBtn = settingsSection.getByRole('button', {
        name: 'Восстановить офлайн-кеш',
      });
      await expect(repairBtn).toBeVisible();
      await expect(repairBtn).toBeEnabled();

      // Восстанавливаем кеш онлайн.
      await repairBtn.click();
      await expect(
        settingsSection.getByText('Готово к автономному запуску'),
      ).toBeVisible({ timeout: 15_000 });

      // Очищаем HTTP-кеш браузера через CDP, уходим офлайн и выполняем холодный reload.
      const cdp = await context.newCDPSession(page);
      try {
        await cdp.send('Network.clearBrowserCache');
      } finally {
        await cdp.detach();
      }

      await context.setOffline(true);
      try {
        await page.reload({ waitUntil: 'load' });

        const rootLength = await page.evaluate(() => {
          const doc = (globalThis as unknown as {
            document: {
              querySelector: (sel: string) => { innerHTML: string } | null;
            };
          }).document;
          return doc.querySelector('#root')?.innerHTML.trim().length ?? 0;
        });
        expect(rootLength).toBeGreaterThan(0);

        await bottomNav.getByRole('button', { name: 'Настройки' }).click();
        await expect(
          settingsSection.getByText('Готово к автономному запуску'),
        ).toBeVisible({ timeout: 10_000 });
        await expect(settingsSection.getByText('Нет сети (офлайн)')).toBeVisible();

        // Снимаем 3-й кадр офлайн.
        await bottomNav.getByRole('button', { name: 'Камера' }).click();
        const offlineShutter = await openCameraReady(page);
        await setSyntheticFrame(page, 3);
        await setSyntheticPosition(page, {
          lat: 55.693,
          lon: 37.543,
          accuracy: 14,
        });
        await expect(page.getByText('Точность ±14 м')).toBeVisible();
        await offlineShutter.click();

        await expect
          .poll(
            async () => {
              const snap = await getIdbSnapshot(page);
              return { photos: snap.photos.length, drafts: snap.draftIds.length };
            },
            { timeout: 15_000 },
          )
          .toEqual({ photos: 3, drafts: 0 });

        // В Галерее открываем исходный снимок и скачиваем валидный JPEG (ffd8).
        await bottomNav.getByRole('button', { name: 'Галерея' }).click();
        const originalCard = page.locator(
          `button[aria-label^="Открыть снимок ${initialSnap.photos[0].fileName}"]`,
        );
        await expect(originalCard).toBeVisible();
        await originalCard.click();

        const viewer = page.getByRole('dialog');
        await expect(viewer).toBeVisible();
        const [download] = await Promise.all([
          page.waitForEvent('download'),
          viewer.getByRole('button', { name: 'Скачать' }).click(),
        ]);
        const downloadedPath = await download.path();
        expect(downloadedPath).toBeTruthy();
        const bytes = await readFile(downloadedPath as string);
        expect(bytes[0]).toBe(0xff);
        expect(bytes[1]).toBe(0xd8);
        await viewer.getByRole('button', { name: 'Закрыть' }).click();
        await expect(viewer).toBeHidden();

        // Оба исходных снимка совпадают по ID и SHA-256 побайтово.
        const digestsAfterOffline = await getPhotoSha256Map(page);
        for (const origPhoto of initialSnap.photos) {
          expect(digestsAfterOffline[origPhoto.id]).toBeDefined();
          expect(digestsAfterOffline[origPhoto.id].sha256).toBe(
            initialDigests[origPhoto.id].sha256,
          );
          expect(digestsAfterOffline[origPhoto.id].size).toBe(
            initialDigests[origPhoto.id].size,
          );
        }
      } finally {
        await context.setOffline(false);
      }

      const digestsBeforePartB = await getPhotoSha256Map(page);
      expect(Object.keys(digestsBeforePartB)).toHaveLength(3);

      // ===== Часть B: удаление /index.html, удаление /assets/index-*.css и подмена версии =====
      await bottomNav.getByRole('button', { name: 'Настройки' }).click();
      await expect(
        settingsSection.getByText('Готово к автономному запуску'),
      ).toBeVisible({ timeout: 10_000 });
      await expect(settingsSection.getByText('В сети')).toBeVisible({
        timeout: 10_000,
      });

      // B1. Удаление /index.html
      const deletedHtml = await deleteCacheEntriesByPattern('^(/index\\.html|/)$');
      expect(deletedHtml).toBeGreaterThanOrEqual(1);
      await simulateVisibilityReturn(page);
      await expect(
        settingsSection.getByText(
          'Офлайн-кеш неполный — автономный запуск не гарантирован',
        ),
      ).toBeVisible({ timeout: 10_000 });
      await settingsSection
        .getByRole('button', { name: 'Восстановить офлайн-кеш' })
        .click();
      await expect(
        settingsSection.getByText('Готово к автономному запуску'),
      ).toBeVisible({ timeout: 15_000 });

      // B2. Удаление /assets/index-*.css
      const deletedCss = await deleteCacheEntriesByPattern(
        '^/assets/index-.*\\.css$',
      );
      expect(deletedCss).toBeGreaterThanOrEqual(1);
      await simulateVisibilityReturn(page);
      await expect(
        settingsSection.getByText(
          'Офлайн-кеш неполный — автономный запуск не гарантирован',
        ),
      ).toBeVisible({ timeout: 10_000 });
      await settingsSection
        .getByRole('button', { name: 'Восстановить офлайн-кеш' })
        .click();
      await expect(
        settingsSection.getByText('Готово к автономному запуску'),
      ).toBeVisible({ timeout: 15_000 });

      // B3. Подмена /index.html и /assets/index-*.js на чужую старую версию
      await page.evaluate(async () => {
        interface BrowserCacheLike {
          keys: () => Promise<Array<{ url: string }>>;
          delete: (req: { url: string }) => Promise<boolean>;
          put: (req: string, res: Response) => Promise<void>;
        }
        const env = globalThis as unknown as {
          location: { origin: string };
          caches: {
            keys: () => Promise<string[]>;
            open: (name: string) => Promise<BrowserCacheLike>;
          };
        };
        const cacheNames = await env.caches.keys();
        const precacheName =
          cacheNames.find((name) => name.includes('workbox-precache')) ??
          cacheNames[0];
        if (!precacheName) {
          throw new Error('No Cache Storage found for wrong-version test');
        }

        for (const name of cacheNames) {
          const cache = await env.caches.open(name);
          const requests = await cache.keys();
          for (const req of requests) {
            const pathname = new URL(req.url).pathname;
            if (
              pathname === '/index.html' ||
              pathname === '/' ||
              /^\/assets\/index-.*\.(js|css)$/i.test(pathname)
            ) {
              await cache.delete(req);
            }
          }
        }

        const targetCache = await env.caches.open(precacheName);
        const fakeHtml = [
          '<!doctype html>',
          '<html lang="ru">',
          '  <head>',
          '    <meta charset="UTF-8" />',
          '    <script type="module" crossorigin src="/assets/index-oldversion.js"></script>',
          '    <link rel="stylesheet" crossorigin href="/assets/index-oldversion.css" />',
          '  </head>',
          '  <body><div id="root"></div></body>',
          '</html>',
        ].join('\n');

        await targetCache.put(
          `${env.location.origin}/index.html?__WB_REVISION__=oldversion000001`,
          new Response(fakeHtml, {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          }),
        );
        await targetCache.put(
          `${env.location.origin}/assets/index-oldversion.js`,
          new Response('console.log("oldversion");', {
            status: 200,
            headers: { 'Content-Type': 'application/javascript; charset=utf-8' },
          }),
        );
        await targetCache.put(
          `${env.location.origin}/assets/index-oldversion.css`,
          new Response('body { margin: 0; }', {
            status: 200,
            headers: { 'Content-Type': 'text/css; charset=utf-8' },
          }),
        );
      });

      await simulateVisibilityReturn(page);
      await expect(
        settingsSection.getByText(
          'Офлайн-кеш неполный — автономный запуск не гарантирован',
        ),
      ).toBeVisible({ timeout: 10_000 });
      await settingsSection
        .getByRole('button', { name: 'Восстановить офлайн-кеш' })
        .click();
      await expect(
        settingsSection.getByText('Готово к автономному запуску'),
      ).toBeVisible({ timeout: 15_000 });

      // Все 3 фотографии и их SHA-256 в IndexedDB нетронуты!
      const finalSnap = await getIdbSnapshot(page);
      expect(finalSnap.photos).toHaveLength(3);
      expect(finalSnap.draftIds).toEqual([]);
      const finalDigests = await getPhotoSha256Map(page);
      expect(Object.keys(finalDigests)).toHaveLength(3);
      for (const [photoId, digest] of Object.entries(digestsBeforePartB)) {
        expect(finalDigests[photoId]).toBeDefined();
        expect(finalDigests[photoId].sha256).toBe(digest.sha256);
        expect(finalDigests[photoId].size).toBe(digest.size);
      }
    } finally {
      await server.close();
    }
  });
});
