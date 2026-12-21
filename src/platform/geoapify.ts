import { ATTRIBUTION, CAPTURE_CONFIG } from '../config/constants';
import type { AddressInfo, GeocoderResult } from '../types/geoproof';

const GEOAPIFY_REVERSE_URL = 'https://api.geoapify.com/v1/geocode/reverse';
const KNOWN_ATTRIBUTION_PATTERN = /openstreetmap|\bosm\b|geoapify/i;

export function getGeoapifyApiKey(): string {
  const raw = import.meta.env.VITE_GEOAPIFY_API_KEY;
  return typeof raw === 'string' ? raw.trim() : '';
}

export function isGeoapifyConfigured(apiKey?: string): boolean {
  const key = (apiKey ?? getGeoapifyApiKey()).trim();
  return key.length > 0;
}

function cleanAttributionFragment(raw: string): string {
  const withoutTags = raw.replace(/<[^>]*>/g, ' ');
  const withoutUrls = withoutTags.replace(/https?:\/\/\S+/gi, ' ');
  const withoutKnown = withoutUrls
    .replace(/©?\s*OpenStreetMap\s*(contributors)?/gi, ' ')
    .replace(/Powered\s+by\s+Geoapify/gi, ' ')
    .replace(/Geoapify/gi, ' ')
    .replace(/\bOSM\b/gi, ' ');
  const normalized = withoutKnown
    .replace(/^[\s©·,|;/\\-]+|[\s©·,|;/\\-]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized || normalized.length < 2) {
    return '';
  }

  return normalized.length > 40 ? `${normalized.slice(0, 39).trimEnd()}…` : normalized;
}

export function buildAttributionText(
  datasourceName?: string,
  datasourceAttribution?: string,
): string {
  const base = ATTRIBUTION.BASE_STAMP_TEXT;

  const trimmedName = datasourceName?.trim();
  if (trimmedName) {
    if (!KNOWN_ATTRIBUTION_PATTERN.test(trimmedName)) {
      const compact =
        trimmedName.length > 40 ? `${trimmedName.slice(0, 39).trimEnd()}…` : trimmedName;
      return `${base} · ${compact}`;
    }
    return base;
  }

  const trimmedAttribution = datasourceAttribution?.trim();
  if (trimmedAttribution) {
    const extra = cleanAttributionFragment(trimmedAttribution);
    if (extra) {
      return `${base} · ${extra}`;
    }
  }

  return base;
}

function pickNonEmptyString(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function parseGeoapifyResponse(data: unknown): AddressInfo | null {
  if (!isRecord(data) || !Array.isArray(data.results) || data.results.length === 0) {
    return null;
  }

  const first: unknown = data.results[0];
  if (!isRecord(first)) {
    return null;
  }

  const city = pickNonEmptyString(
    first.city,
    first.town,
    first.village,
    first.municipality,
    first.hamlet,
    first.county,
  );
  const street = pickNonEmptyString(first.street, first.road);
  const housenumber = pickNonEmptyString(first.housenumber);
  const formatted = pickNonEmptyString(first.formatted);

  const datasource = isRecord(first.datasource) ? first.datasource : null;
  const datasourceName = datasource
    ? pickNonEmptyString(datasource.sourcename)
    : undefined;
  const datasourceAttribution = datasource
    ? pickNonEmptyString(datasource.attribution)
    : undefined;

  const parts: string[] = [];
  if (city) {
    parts.push(city);
  }
  if (street) {
    parts.push(street);
  }
  if (housenumber) {
    parts.push(housenumber);
  }

  const displayText = parts.length > 0 ? parts.join(', ') : (formatted ?? '');
  if (!displayText) {
    return null;
  }

  const info: AddressInfo = {
    displayText,
    attributionText: buildAttributionText(datasourceName, datasourceAttribution),
  };

  if (city) {
    info.city = city;
  }
  if (street) {
    info.street = street;
  }
  if (housenumber) {
    info.housenumber = housenumber;
  }
  if (formatted) {
    info.formatted = formatted;
  }
  if (datasourceName) {
    info.datasourceName = datasourceName;
  }
  if (datasourceAttribution) {
    info.datasourceAttribution = datasourceAttribution;
  }

  return info;
}

export interface ReverseGeocodeParams {
  lat: number;
  lon: number;
  apiKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  isOnline?: () => boolean;
}

export async function reverseGeocodeGeoapify(
  params: ReverseGeocodeParams,
): Promise<GeocoderResult> {
  const key = (params.apiKey ?? getGeoapifyApiKey()).trim();
  if (!key) {
    return { status: 'unavailable', address: null, errorKind: 'no-key' };
  }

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

  if (!Number.isFinite(params.lat) || !Number.isFinite(params.lon)) {
    return { status: 'unavailable', address: null, errorKind: 'empty' };
  }

  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return { status: 'unavailable', address: null, errorKind: 'network-cors' };
  }

  const url = new URL(GEOAPIFY_REVERSE_URL);
  url.searchParams.set('lat', String(params.lat));
  url.searchParams.set('lon', String(params.lon));
  url.searchParams.set('lang', 'ru');
  url.searchParams.set('limit', '1');
  url.searchParams.set('format', 'json');
  url.searchParams.set('apiKey', key);

  const timeoutMs = params.timeoutMs ?? CAPTURE_CONFIG.GEOAPIFY_TIMEOUT_MS;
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
      fetchFn(url.toString(), {
        method: 'GET',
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

    const address = parseGeoapifyResponse(payload);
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
