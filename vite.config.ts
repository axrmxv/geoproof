import { defineConfig, loadEnv } from 'vite';
import { geocoderPlugin } from './deploy/geocoder-vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig(({ mode }) => ({
  plugins: [
    react(),
    geocoderPlugin(loadEnv(mode, process.cwd(), 'DADATA_API').DADATA_API?.trim()),
    VitePWA({
      registerType: 'prompt',
      injectRegister: false,
      manifestFilename: 'manifest.webmanifest',
      includeAssets: [],
      manifest: {
        id: '/',
        name: 'GeoProof',
        short_name: 'GeoProof',
        description: 'Локальная фотофиксация с отметкой времени и геопозиции на устройстве',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        lang: 'ru',
        background_color: '#090a0e',
        theme_color: '#090a0e',
        icons: [
          {
            src: '/icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/icons/icon-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,webmanifest}'],
        cleanupOutdatedCaches: true,
        skipWaiting: false,
        clientsClaim: false,
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [
          /^\/geocoder\//,
          /^\/assets\//,
          /\/[^/?]+\.[^/?]+(?:\?.*)?$/,
        ],
        runtimeCaching: [],
      },
      devOptions: {
        enabled: false,
      },
    }),
  ],
  define: {
    __APP_VERSION__: JSON.stringify(process.env.npm_package_version ?? '0.1.0'),
    __APP_BUILD__: JSON.stringify(process.env.VITE_APP_BUILD ?? 'dev'),
  },
  build: {
    target: 'es2022',
    sourcemap: false,
  },
}));
