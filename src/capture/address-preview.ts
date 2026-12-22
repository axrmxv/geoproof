import { useEffect, useRef, useState } from 'react';
import { reverseGeocodeDaData } from '../platform/dadata';
import type { AddressInfo, GeoPositionSnapshot } from '../types/geoproof';
import type { CapturePipeline } from './pipeline';
import { evaluatePosition } from './position';

const MIN_MOVE_METERS = 30;
const MIN_INTERVAL_MS = 5_000;

interface Preview {
  origin: GeoPositionSnapshot | null;
  status: 'idle' | 'loading' | 'resolved' | 'unavailable';
  address: AddressInfo | null;
}

const idle: Preview = { origin: null, status: 'idle', address: null };

export function isNearby(a: GeoPositionSnapshot, b: GeoPositionSnapshot): boolean {
  const rad = Math.PI / 180;
  const h = Math.sin((b.latitude - a.latitude) * rad / 2) ** 2 +
    Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) *
    Math.sin((b.longitude - a.longitude) * rad / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(Math.min(1, h))) < MIN_MOVE_METERS;
}

// Предпросмотр существует только в памяти активной камеры. Неподвижный
// телефон не повторяет запрос при каждом обновлении GPS, даже при ошибке.
export function useAddressPreview(
  enabled: boolean, position: GeoPositionSnapshot | null, pipeline: CapturePipeline,
): Preview {
  const [preview, setPreview] = useState<Preview>(idle);
  const lastRequest = useRef(-Infinity);
  const latest = useRef<GeoPositionSnapshot | null>(null);
  const current = enabled ? position : null;
  const target = current && preview.origin && isNearby(preview.origin, current)
    ? preview.origin : current;

  useEffect(() => { latest.current = current; }, [current]);

  useEffect(() => {
    if (!target) {
      setPreview(idle);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setPreview({ origin: target, address: null, status: 'loading' });
    const load = async () => {
      const allowed = await pipeline.verifyConsentBeforeGeocode();
      const fix = latest.current;
      if (signal.aborted) return;
      if (!allowed || document.hidden || !fix || !isNearby(target, fix) ||
          !evaluatePosition(fix, Date.now()).position || !navigator.onLine) {
        setPreview({ origin: target, address: null, status: 'unavailable' });
        return;
      }
      lastRequest.current = performance.now();
      const result = await reverseGeocodeDaData({
        lat: target.latitude, lon: target.longitude, signal,
      });
      if (!signal.aborted && !document.hidden) {
        setPreview({ origin: target, status: result.status, address: result.address });
      }
    };
    const delay = Math.max(0, lastRequest.current + MIN_INTERVAL_MS - performance.now());
    const timer = setTimeout(() => void load(), delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [target, pipeline]);

  return target && preview.origin === target ? preview : idle;
}
