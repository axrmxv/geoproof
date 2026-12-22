import { CAPTURE_CONFIG } from '../config/constants';
import type { AddressInfo, GeocoderResult } from '../types/geoproof';

export async function isDaDataConfigured(): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await fetch('/geocoder/status', {
      cache: 'no-store', credentials: 'omit', signal: controller.signal,
    });
    return response.ok && (await response.json()).enabled === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function field(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
}

export function parseDaDataResponse(payload: unknown): AddressInfo | null {
  if (!isRecord(payload) || !Array.isArray(payload.suggestions)) return null;
  const first: unknown = payload.suggestions[0];
  if (!isRecord(first) || !isRecord(first.data)) return null;
  const d = first.data;
  const city = field(d.settlement_with_type) || field(d.settlement) ||
    field(d.city) || field(d.city_with_type) || field(d.region_with_type);
  const street = field(d.street_with_type) || field(d.street);
  const house = field(d.house);
  const block = field(d.block);
  const housenumber = house && [
    [field(d.house_type), house].filter(Boolean).join(' '),
    block && [field(d.block_type), block].filter(Boolean).join(' '),
  ].filter(Boolean).join(' ');
  const formatted = field(first.value);
  const displayText = [city, street, housenumber].filter(Boolean).join(', ') || formatted;
  if (!displayText || (!city && !street && !formatted)) return null;
  return {
    displayText, city: city || undefined, street: street || undefined,
    housenumber: housenumber || undefined, formatted: formatted || undefined,
    datasourceName: 'DaData', attributionText: 'DaData',
  };
}

export interface ReverseGeocodeParams {
  lat: number;
  lon: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  isOnline?: () => boolean;
}

export async function reverseGeocodeDaData(
  params: ReverseGeocodeParams,
): Promise<GeocoderResult> {
  if (params.signal?.aborted) {
    return { status: 'unavailable', address: null, errorKind: 'aborted' };
  }

  const online = params.isOnline
    ? params.isOnline()
    : typeof navigator !== 'undefined'
      ? navigator.onLine
      : true;

  if (!online) {
    return { status: 'unavailable', address: null, errorKind: 'offline' };
  }

  if (!Number.isFinite(params.lat) || !Number.isFinite(params.lon) ||
    Math.abs(params.lat) > 90 || Math.abs(params.lon) > 180) {
    return { status: 'unavailable', address: null, errorKind: 'empty' };
  }

  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return { status: 'unavailable', address: null, errorKind: 'network-cors' };
  }

  const timeoutMs = params.timeoutMs ?? CAPTURE_CONFIG.GEOCODER_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  let abortedByCaller = false;

  const onCallerAbort = (): void => {
    abortedByCaller = true;
    controller.abort();
  };

  if (params.signal) {
    params.signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const abortPromise = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => {
      reject(new DOMException('Запрос отменён', 'AbortError'));
    };
    if (controller.signal.aborted) {
      onAbort();
      return;
    }
    controller.signal.addEventListener('abort', onAbort, { once: true });
  });
  // Предотвращаем необработанный отказ, если fetch и чтение тела завершатся раньше отмены.
  abortPromise.catch(() => undefined);

  try {
    const response = await Promise.race([
      fetchFn('/geocoder/address', {
        method: 'POST',
        redirect: 'error',
        headers: {
          'X-Geo-Lat': params.lat.toFixed(7),
          'X-Geo-Lon': params.lon.toFixed(7),
        },
        cache: 'no-store',
        credentials: 'omit',
        signal: controller.signal,
      }),
      abortPromise,
    ]);

    if (!response.ok) {
      if (response.status === 429) {
        return {
          status: 'unavailable',
          address: null,
          errorKind: 'http-429',
          httpStatus: response.status,
        };
      }
      if (response.status >= 500) {
        return {
          status: 'unavailable',
          address: null,
          errorKind: 'http-5xx',
          httpStatus: response.status,
        };
      }
      return {
        status: 'unavailable',
        address: null,
        errorKind: 'http-error',
        httpStatus: response.status,
      };
    }

    let payload: unknown;
    try {
      payload = await Promise.race([response.json(), abortPromise]);
    } catch {
      if (timedOut) {
        return { status: 'unavailable', address: null, errorKind: 'timeout' };
      }
      if (abortedByCaller) {
        return { status: 'unavailable', address: null, errorKind: 'aborted' };
      }
      return {
        status: 'unavailable',
        address: null,
        errorKind: 'parse-error',
        httpStatus: response.status,
      };
    }

    const address = parseDaDataResponse(payload);
    if (!address) {
      return {
        status: 'unavailable',
        address: null,
        errorKind: 'empty',
        httpStatus: response.status,
      };
    }

    return {
      status: 'resolved',
      address,
      httpStatus: response.status,
    };
  } catch (err: unknown) {
    if (timedOut) {
      return { status: 'unavailable', address: null, errorKind: 'timeout' };
    }
    const errName =
      err instanceof Error
        ? err.name
        : isRecord(err) && typeof err.name === 'string'
          ? err.name
          : '';
    if (abortedByCaller || errName === 'AbortError') {
      return { status: 'unavailable', address: null, errorKind: 'aborted' };
    }
    return { status: 'unavailable', address: null, errorKind: 'network-cors' };
  } finally {
    clearTimeout(timeoutId);
    if (params.signal) {
      params.signal.removeEventListener('abort', onCallerAbort);
    }
  }
}
