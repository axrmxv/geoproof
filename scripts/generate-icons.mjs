import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';

const outDir = path.resolve(process.cwd(), 'public', 'icons');
fs.mkdirSync(outDir, { recursive: true });

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function blendPixel(png, x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= png.width || y >= png.height) return;
  const idx = (png.width * y + x) << 2;
  const srcA = clamp(a, 0, 1);
  const dstA = png.data[idx + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  png.data[idx] = Math.round((r * srcA + png.data[idx] * dstA * (1 - srcA)) / outA);
  png.data[idx + 1] = Math.round((g * srcA + png.data[idx + 1] * dstA * (1 - srcA)) / outA);
  png.data[idx + 2] = Math.round((b * srcA + png.data[idx + 2] * dstA * (1 - srcA)) / outA);
  png.data[idx + 3] = Math.round(outA * 255);
}

function sdRoundedBox(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  return (
    Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
    Math.min(Math.max(qx, qy), 0) -
    r
  );
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function isInsidePin(nx, ny) {
  // Normalized coords in [-1, 1] for icon artwork area
  // Top circle centered at (0, -0.14), radius 0.36
  const cx = 0;
  const cy = -0.14;
  const r = 0.36;
  const tipY = 0.50;
  const dCircle = Math.hypot(nx - cx, ny - cy) - r;
  if (dCircle <= 0) return true;
  if (ny > cy && ny <= tipY) {
    const t = (ny - cy) / (tipY - cy);
    // Smooth tapered cone down to tip
    const halfWidth = r * Math.pow(1 - t, 1.05);
    if (Math.abs(nx) <= halfWidth) return true;
  }
  return false;
}

function renderIcon(size, options) {
  const { maskable = false, apple = false } = options;
  const png = new PNG({ width: size, height: size });

  // Scale artwork down slightly for maskable safe zone (central 80%)
  const artScale = maskable ? 0.72 : 0.88;
  const bg = { r: 11, g: 16, b: 23 }; // #0b1017
  const card = { r: 19, g: 29, b: 43 }; // #131d2b
  const accent = { r: 34, g: 197, b: 94 }; // #22c55e
  const white = { r: 241, g: 245, b: 249 }; // #f1f5f9

  const aa = 1.5 / size;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = ((x + 0.5) / size) * 2 - 1; // [-1, 1]
      const v = ((y + 0.5) / size) * 2 - 1;

      // Base background
      if (maskable || apple) {
        blendPixel(png, x, y, bg.r, bg.g, bg.b, 1);
      } else {
        const dBg = sdRoundedBox(u, v, 0, 0, 0.96, 0.96, 0.38);
        const alpha = clamp(0.5 - dBg / (aa * 2), 0, 1);
        blendPixel(png, x, y, bg.r, bg.g, bg.b, alpha);
      }

      // Inner card with green border
      const cardHalf = maskable ? 0.66 : 0.82;
      const cardR = maskable ? 0.24 : 0.30;
      const dCard = sdRoundedBox(u, v, 0, 0, cardHalf, cardHalf, cardR);
      if (dCard < aa * 2) {
        const alpha = clamp(0.5 - dCard / (aa * 2), 0, 1);
        blendPixel(png, x, y, card.r, card.g, card.b, alpha);
      }
      const borderWidth = maskable ? 0.045 : 0.05;
      const dBorder = Math.abs(dCard) - borderWidth * 0.5;
      if (dBorder < aa * 2) {
        const alpha = clamp(0.5 - dBorder / (aa * 2), 0, 1);
        blendPixel(png, x, y, accent.r, accent.g, accent.b, alpha);
      }

      // Artwork coordinates scaled
      const nx = u / artScale;
      const ny = v / artScale;

      // Viewfinder corner brackets
      const bx = 0.56;
      const by = 0.54;
      const bl = 0.22;
      const bw = 0.065;
      const corners = [
        [[-bx, -by + bl], [-bx, -by], [-bx + bl, -by]],
        [[bx, -by + bl], [bx, -by], [bx - bl, -by]],
        [[-bx, by - bl], [-bx, by], [-bx + bl, by]],
        [[bx, by - bl], [bx, by], [bx - bl, by]],
      ];
      for (const [p1, p2, p3] of corners) {
        const d1 = sdSegment(nx, ny, p1[0], p1[1], p2[0], p2[1]) - bw * 0.5;
        const d2 = sdSegment(nx, ny, p2[0], p2[1], p3[0], p3[1]) - bw * 0.5;
        const d = Math.min(d1, d2);
        if (d < aa * 3) {
          const alpha = clamp(0.5 - d / (aa * 3), 0, 1);
          blendPixel(png, x, y, white.r, white.g, white.b, alpha);
        }
      }

      // Supersample pin for crisp edges
      let pinHits = 0;
      const step = 0.5 / (size * artScale);
      for (let sy = -1; sy <= 1; sy += 2) {
        for (let sx = -1; sx <= 1; sx += 2) {
          if (isInsidePin(nx + sx * step, ny + sy * step)) pinHits++;
        }
      }
      if (pinHits > 0) {
        const t = clamp((ny + 0.5) / 1.0, 0, 1);
        const r = Math.round(lerp(52, 22, t));
        const g = Math.round(lerp(211, 163, t));
        const b = Math.round(lerp(153, 74, t));
        blendPixel(png, x, y, r, g, b, pinHits / 4);
      }

      // Inner dark lens circle
      const dInner = Math.hypot(nx, ny + 0.14) - 0.18;
      if (dInner < aa * 3) {
        const alpha = clamp(0.5 - dInner / (aa * 3), 0, 1);
        blendPixel(png, x, y, bg.r, bg.g, bg.b, alpha);
      }

      // Center white shutter dot
      const dDot = Math.hypot(nx, ny + 0.14) - 0.075;
      if (dDot < aa * 3) {
        const alpha = clamp(0.5 - dDot / (aa * 3), 0, 1);
        blendPixel(png, x, y, white.r, white.g, white.b, alpha);
      }
    }
  }

  return PNG.sync.write(png);
}

const specs = [
  { name: 'icon-192.png', size: 192, options: {} },
  { name: 'icon-512.png', size: 512, options: {} },
  { name: 'icon-maskable-512.png', size: 512, options: { maskable: true } },
  { name: 'apple-touch-icon.png', size: 180, options: { apple: true } },
];

for (const spec of specs) {
  const buf = renderIcon(spec.size, spec.options);
  fs.writeFileSync(path.join(outDir, spec.name), buf);
  console.log(`Generated ${spec.name} (${buf.length} bytes)`);
}
