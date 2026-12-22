import { cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  analyzeJpegInBrowser,
  getCspViolations,
  getIdbSnapshot,
  getPhotoSha256Map,
  installSyntheticDevice,
  seedInterruptedDraft,
  setSyntheticFrame,
  setSyntheticPosition,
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

interface SwitchableStaticServer {
  url: string;
  setActiveDir: (dir: string) => void;
  close: () => Promise<void>;
}

async function startSwitchableStaticServer(
  initialDir: string,
): Promise<SwitchableStaticServer> {
  let activeDir = initialDir;

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rawUrl = req.url ?? '/';
    const parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
    const pathname = decodeURIComponent(parsedUrl.pathname);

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
      // Файл не найден — применяем политику 404 для ассетов/файлов и SPA fallback для навигации.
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

  // Помечаем index.html сборки B мета-тегом, чтобы достоверно подтвердить смену оболочки
  const indexPath = path.join(targetDistB, 'index.html');
  const indexHtml = await readFile(indexPath, 'utf8');
  const updatedHtml = indexHtml.replace(
    '</head>',
    '    <meta name="geoproof-e2e-build" content="build-b" />\n  </head>',
  );
  await writeFile(indexPath, updatedHtml, 'utf8');

  // Обновляем ревизию index.html в sw.js и добавляем маркер версии B,
  // чтобы браузер установил новый Service Worker в состояние waiting (prompt-режим).
  const swPath = path.join(targetDistB, 'sw.js');
  const swJs = await readFile(swPath, 'utf8');
  const patchedSw =
    swJs.replace(
      /(\{url:"index\.html",revision:")[^"]+("\})/g,
      '$1buildb00000000000000000000000001$2',
    ) + '\n/* geoproof-e2e-build-b */\n';
  await writeFile(swPath, patchedSw, 'utf8');
}

test.describe('Сценарий 3: обновление сборки A → B на одном origin без потери истории', () => {
  test('отложенное обновление при двух вкладках, переход A → B, побайтная целостность JPEG, восстановление черновика и офлайн на B', async ({
    page,
    context,
  }) => {
    test.setTimeout(90_000);

    const customDistA = process.env.E2E_DIST_A;
    const customDistB = process.env.E2E_DIST_B;
    const defaultDist = path.resolve(process.cwd(), 'dist');

    let tempRoot: string | null = null;
    let distA: string;
    let distB: string;
    let usingSyntheticBuildB = false;

    if (customDistA && customDistB) {
      distA = path.resolve(customDistA);
      distB = path.resolve(customDistB);
    } else {
      tempRoot = await mkdtemp(path.join(tmpdir(), 'geoproof-e2e-update-'));
      distA = path.join(tempRoot, 'dist-a');
      distB = path.join(tempRoot, 'dist-b');
      await cp(defaultDist, distA, { recursive: true });
      await prepareBuildBDirectory(defaultDist, distB);
      usingSyntheticBuildB = true;
    }

    const server = await startSwitchableStaticServer(distA);
    const geocoderRequests: string[] = [];
    context.on('request', (req) => {
      if (req.url().includes('/geocoder/address')) {
        geocoderRequests.push(req.url());
      }
    });

    try {
      await installSyntheticDevice(page, {
        width: 1280,
        height: 720,
        initialFrameIndex: 1,
        initialPosition: { lat: 55.68, lon: 37.53, accuracy: 12 },
      });

      await page.goto(server.url, { waitUntil: 'load' });
      await page.getByRole('button', { name: 'Открыть камеру' }).click();

      const shutterBtn = page.getByRole('button', { name: 'Сделать снимок' });
      await expect(shutterBtn).toBeEnabled();
      await expect(page.getByText(/Точность ±\d+ м/)).toBeVisible();

      // 1. Создаём 4 уникальных снимка на сборке A
      const initialCount = 4;
      for (let i = 1; i <= initialCount; i += 1) {
        await setSyntheticFrame(page, i);
        await setSyntheticPosition(page, {
          lat: 55.68 + i * 0.002,
          lon: 37.53 + i * 0.002,
          accuracy: 10 + i,
        });
        await expect(page.getByText(`Точность ±${10 + i} м`)).toBeVisible();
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

      // Фиксируем ID и SHA-256 всех JPEG до обновления
      const digestsBefore = await getPhotoSha256Map(page);
      const idsBefore = Object.keys(digestsBefore).sort();
      expect(idsBefore).toHaveLength(initialCount);

      // 2. Активируем Service Worker сборки A
      const swActive = await waitForServiceWorkerActivated(page);
      expect(swActive).toBe(true);

      // 3. Открываем второе окно на том же origin (удерживает shared Web Lock geoproof:client)
      const page2 = await context.newPage();
      try {
        await installSyntheticDevice(page2);
        await page2.goto(server.url, { waitUntil: 'load' });
        await expect(
          page2.getByRole('navigation', { name: 'Основная навигация' }),
        ).toBeVisible();

        // 4. Переключаем сервер на сборку B и запрашиваем проверку обновления SW
        server.setActiveDir(distB);
        await triggerSwUpdateCheck(page);

        await expect(
          page.getByText('Доступна новая версия GeoProof'),
        ).toBeVisible({ timeout: 15_000 });

        // 5. Пытаемся обновиться при открытой второй вкладке — активация обязана быть отложена!
        await page.getByRole('button', { name: 'Обновить', exact: true }).click();
        await expect(
          page.getByText(
            'Закройте остальные вкладки GeoProof для безопасного обновления',
          ),
        ).toBeVisible({ timeout: 10_000 });

        if (usingSyntheticBuildB) {
          const isBuildBAlready = await page.evaluate(() => {
            const doc = (globalThis as unknown as {
              document: { querySelector: (s: string) => { getAttribute: (a: string) => string | null } | null };
            }).document;
            return (
              doc
                .querySelector('meta[name="geoproof-e2e-build"]')
                ?.getAttribute('content') === 'build-b'
            );
          });
          expect(isBuildBAlready).toBe(false);
        }

        // Закрываем второе окно, чтобы разрешить безопасный переход на сборку B
        await page2.close();
      } finally {
        if (!page2.isClosed()) {
          await page2.close();
        }
      }

      // 6. Добавляем 1 прерванный черновик перед активацией B (имитация падения после Tx A до Tx B)
      const draftId = 'e2e-upgrade-draft-1';
      await seedInterruptedDraft(page, {
        id: draftId,
        frameIndex: 8,
        addressMode: 'enabled',
        position: { lat: 55.7123, lon: 37.5912, accuracy: 13 },
      });

      // 7. Запускаем обновление на сборку B и дожидаемся перезагрузки инициатора
      await Promise.all([
        page.waitForEvent('load', { timeout: 20_000 }),
        page.getByRole('button', { name: 'Обновить', exact: true }).click(),
      ]);

      if (usingSyntheticBuildB) {
        await expect
          .poll(async () =>
            page.evaluate(() => {
              const doc = (globalThis as unknown as {
                document: { querySelector: (s: string) => { getAttribute: (a: string) => string | null } | null };
              }).document;
              return doc
                .querySelector('meta[name="geoproof-e2e-build"]')
                ?.getAttribute('content');
            }),
          )
          .toBe('build-b');
      }

      // 8. Дожидаемся автоматического восстановления черновика на сборке B без сети
      await expect
        .poll(
          async () => {
            const snap = await getIdbSnapshot(page);
            return {
              photos: snap.photos.length,
              images: snap.imageIds.length,
              thumbnails: snap.thumbnailIds.length,
              drafts: snap.draftIds.length,
            };
          },
          { timeout: 15_000 },
        )
        .toEqual({
          photos: initialCount + 1,
          images: initialCount + 1,
          thumbnails: initialCount + 1,
          drafts: 0,
        });

      const snapshotAfterB = await getIdbSnapshot(page);
      const recoveredPhoto = snapshotAfterB.photos.find((p) => p.id === draftId);
      expect(recoveredPhoto).toBeDefined();
      expect(recoveredPhoto?.recovered).toBe(true);
      expect(recoveredPhoto?.addressStatus).toBe('unavailable');

      // Побайтное совпадение SHA-256 всех ранее сохранённых JPEG из сборки A
      const digestsAfter = await getPhotoSha256Map(page);
      for (const id of idsBefore) {
        expect(digestsAfter[id]).toBeDefined();
        expect(digestsAfter[id].sha256).toBe(digestsBefore[id].sha256);
        expect(digestsAfter[id].size).toBe(digestsBefore[id].size);
      }

      const recoveredJpeg = await analyzeJpegInBrowser(page, { photoId: draftId });
      expect(recoveredJpeg.magicHex.startsWith('ffd8')).toBe(true);
      expect(recoveredJpeg.stampBandDarkRatio).toBeGreaterThan(0.35);
      expect(recoveredJpeg.stampBandBrightPixelCount).toBeGreaterThan(40);
      expect(geocoderRequests).toEqual([]);

      // 9. Холодный запуск офлайн на сборке B и проверка просмотра старого JPEG
      await context.setOffline(true);
      try {
        await page.reload({ waitUntil: 'load' });
        await page
          .getByRole('navigation', { name: 'Основная навигация' })
          .getByRole('button', { name: 'Галерея' })
          .click();

        const cards = page.locator('button[aria-label^="Открыть снимок "]');
        await expect(cards).toHaveCount(initialCount + 1);

        // Открываем старый кадр сборки A офлайн
        await cards.last().click();
        const viewer = page.getByRole('dialog');
        await expect(viewer).toBeVisible();
        await expect(viewer.getByRole('button', { name: 'Скачать' })).toBeEnabled();
        await viewer.getByRole('button', { name: 'Закрыть' }).click();
      } finally {
        await context.setOffline(false);
      }
    } finally {
      await server.close();
      if (tempRoot) {
        await rm(tempRoot, { recursive: true, force: true });
      }
    }
  });
});

test.describe('Сценарий 4: проверка контейнерной сборки Nginx (CSP, MIME, заголовки, 404 и SW)', () => {
  const containerUrl = process.env.E2E_CONTAINER_URL?.replace(/\/+$/, '');

  test('заголовки безопасности, MIME, кеширование, строгий 404 и отсутствие нарушений CSP до и после SW', async ({
    page,
    context,
    request,
  }) => {
    test.skip(
      !containerUrl,
      'Пропущено: задайте E2E_CONTAINER_URL для проверки контейнерной сборки Nginx.',
    );

    const baseUrl = containerUrl as string;

    const assertSecurityHeaders = (headers: Record<string, string>) => {
      expect(headers['x-content-type-options']).toBe('nosniff');
      expect(headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
      expect(headers['clear-site-data']).toBeUndefined();

      const permissions = headers['permissions-policy'] ?? '';
      expect(permissions).toContain('camera=(self)');
      expect(permissions).toContain('geolocation=(self)');
      expect(permissions).toContain('microphone=()');

      const csp = headers['content-security-policy'] ?? '';
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("style-src 'self'");
      expect(csp).toContain("img-src 'self' blob:");
      expect(csp).toContain("media-src 'self' blob:");
      expect(csp).toContain("worker-src 'self'");
      expect(csp).toContain("manifest-src 'self'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("base-uri 'self'");
      expect(csp).toContain("form-action 'none'");

      expect(csp).toContain("connect-src 'self';");
      expect(csp).not.toContain('suggestions.dadata.ru');
    };
    const mode = process.env.E2E_EXPECT_DADATA;
    if (mode === '0' || mode === '1') {
      const status = await request.get(`${baseUrl}/geocoder/status`);
      expect(await status.json()).toEqual({ enabled: mode === '1' });
      expect(status.headers()['cache-control']).toContain('no-store');
      const invalid = await request.post(`${baseUrl}/geocoder/address`, {
        headers: { 'Sec-Fetch-Site': 'same-origin', 'X-Geo-Lat': '91.0000000', 'X-Geo-Lon': '0.0000000' },
      });
      expect(invalid.status()).toBe(mode === '1' ? 400 : 503);
    }

    // 1. Главная страница
    const rootRes = await request.get(`${baseUrl}/`);
    expect(rootRes.status()).toBe(200);
    const rootHeaders = rootRes.headers();
    expect(rootHeaders['content-type']).toContain('text/html');
    expect(rootHeaders['cache-control']).toContain('no-cache');
    expect(rootHeaders['cache-control']).toContain('must-revalidate');
    assertSecurityHeaders(rootHeaders);

    const rootHtml = await rootRes.text();
    const assetMatch = rootHtml.match(/src="(\/assets\/[^"]+\.js)"/);
    expect(assetMatch).not.toBeNull();
    if (!assetMatch) {
      throw new Error('Could not find versioned /assets/*.js script in index.html');
    }

    // 2. Версионированный JS-ассет из /assets/
    const assetPath = assetMatch[1];
    const assetRes = await request.get(`${baseUrl}${assetPath}`);
    expect(assetRes.status()).toBe(200);
    const assetHeaders = assetRes.headers();
    expect(assetHeaders['content-type']).toMatch(/javascript/i);
    expect(assetHeaders['cache-control']).toContain('immutable');
    expect(assetHeaders['cache-control']).toContain('max-age=31536000');
    assertSecurityHeaders(assetHeaders);

    // 3. Манифест: application/manifest+json и no-cache
    const manifestRes = await request.get(`${baseUrl}/manifest.webmanifest`);
    expect(manifestRes.status()).toBe(200);
    const manifestHeaders = manifestRes.headers();
    expect(manifestHeaders['content-type']).toContain('application/manifest+json');
    expect(manifestHeaders['cache-control']).toContain('no-cache');
    expect(manifestHeaders['cache-control']).toContain('must-revalidate');
    assertSecurityHeaders(manifestHeaders);

    // 4. Service Worker: JS MIME и no-cache
    const swRes = await request.get(`${baseUrl}/sw.js`);
    expect(swRes.status()).toBe(200);
    const swHeaders = swRes.headers();
    expect(swHeaders['content-type']).toMatch(/javascript/i);
    expect(swHeaders['cache-control']).toContain('no-cache');
    expect(swHeaders['cache-control']).toContain('must-revalidate');
    assertSecurityHeaders(swHeaders);

    // 5. Отсутствующие JS-файлы (напрямую и с query-параметрами): строгий 404, НЕ HTML-оболочка
    for (const missingPath of ['/assets/nonexistent.js', '/assets/nonexistent.js?v=1']) {
      const missingRes = await request.get(`${baseUrl}${missingPath}`);
      expect(missingRes.status()).toBe(404);
      assertSecurityHeaders(missingRes.headers());
      const missingBody = await missingRes.text();
      expect(missingBody).not.toContain('id="root"');
      expect(missingBody).not.toContain('GeoProof');
    }

    // 6. Проверка в браузере с активированным Service Worker и контролем CSP
    await installSyntheticDevice(page, { trackCspViolations: true });
    await page.goto(baseUrl, { waitUntil: 'load' });
    await expect(page.getByRole('button', { name: 'Открыть камеру' })).toBeVisible();

    const swActive = await waitForServiceWorkerActivated(page);
    expect(swActive).toBe(true);

    // Проверяем, что управляемая SW вкладка НЕ подменяет отсутствующий JS HTML-оболочкой
    const swFetchResults = await page.evaluate(async () => {
      const paths = ['/assets/nonexistent.js', '/assets/nonexistent.js?v=1'];
      const results: Array<{ path: string; status: number; body: string }> = [];
      for (const p of paths) {
        const resp = await fetch(p);
        results.push({
          path: p,
          status: resp.status,
          body: await resp.text(),
        });
      }
      return results;
    });

    for (const item of swFetchResults) {
      expect(item.status).toBe(404);
      expect(item.body).not.toContain('id="root"');
      expect(item.body).not.toContain('GeoProof');
    }

    // Отдельная навигация на /assets/nonexistent.js?v=1 при активном SW (navigateFallbackDenylist)
    const navPage = await context.newPage();
    try {
      const navResponse = await navPage.goto(`${baseUrl}/assets/nonexistent.js?v=1`, {
        waitUntil: 'load',
      });
      expect(navResponse?.status()).toBe(404);
      const navText = await navPage.content();
      expect(navText).not.toContain('id="root"');
    } finally {
      await navPage.close();
    }

    // Нарушений CSP за весь сценарий быть не должно
    const cspViolations = await getCspViolations(page);
    expect(cspViolations).toEqual([]);
  });
});
