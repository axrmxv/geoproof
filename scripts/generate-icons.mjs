import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import { PNG } from 'pngjs';

const assets = new URL('../public/', import.meta.url);
const svg = await readFile(new URL('favicon.svg', assets), 'utf8');
await mkdir(new URL('icons/', assets), { recursive: true });

// iOS и Android сами обрезают фон. Для maskable помещаем знак в безопасный круг.
const variants = [
  ['icon-192.png', 192, 'any'],
  ['icon-512.png', 512, 'any'],
  ['apple-touch-icon.png', 180, 'apple'],
  ['icon-maskable-512.png', 512, 'maskable'],
];

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  for (const [file, size, mode] of variants) {
    const png = await page.evaluate(async ({ svg, size, mode }) => {
      const { DOMParser, Image, XMLSerializer, document } = globalThis;
      const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
      if (mode !== 'any') doc.getElementById('background').removeAttribute('rx');
      if (mode === 'maskable') {
        doc.getElementById('mark').setAttribute('transform', 'translate(40.96 40.96) scale(.84)');
      }
      const image = new Image();
      image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(doc));
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(image, 0, 0, size, size);
      return canvas.toDataURL('image/png').split(',')[1];
    }, { svg, size, mode });
    // Уменьшаем объём предварительного кеширования без потери качества.
    const pixels = PNG.sync.read(Buffer.from(png, 'base64'));
    await writeFile(new URL('icons/' + file, assets), PNG.sync.write(pixels, { deflateStrategy: 0 }));
  }
} finally {
  await browser.close();
}
