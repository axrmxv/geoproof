import type { Connect, Plugin } from 'vite';

// Повторяем только локально контракт Nginx. Ключ не передаётся в define или import.meta.env.
export function geocoderPlugin(key?: string): Plugin {
  const handle: Connect.NextHandleFunction = async (req, res, next) => {
    if (!req.url?.startsWith('/geocoder/')) return next();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/geocoder/status') return res.end(JSON.stringify({ enabled: !!key }));

    const lat = req.headers['x-geo-lat'];
    const lon = req.headers['x-geo-lon'];
    if (!key || req.method !== 'POST' || req.url !== '/geocoder/address' ||
        req.headers['sec-fetch-site'] !== 'same-origin' ||
        typeof lat !== 'string' || typeof lon !== 'string' ||
        !/^-?\d{1,2}\.\d{7}$/.test(lat) || Math.abs(Number(lat)) > 90 ||
        !/^-?\d{1,3}\.\d{7}$/.test(lon) || Math.abs(Number(lon)) > 180) {
      res.writeHead(key ? 400 : 503).end();
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    res.on('close', () => controller.abort());
    try {
      const response = await fetch('https://suggestions.dadata.ru/suggestions/api/4_1/rs/geolocate/address', {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { Authorization: 'Token ' + key, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ lat: Number(lat), lon: Number(lon), count: 1, radius_meters: 50 }),
      });
      const body = response.ok ? await response.text() : '';
      res.writeHead(response.status).end(body);
    } catch {
      res.writeHead(502).end();
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    name: 'local-geocoder',
    apply: 'serve',
    configureServer(server) { server.middlewares.use(handle); },
    configurePreviewServer(server) { server.middlewares.use(handle); },
  };
}
