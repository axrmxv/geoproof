import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildAttributionText,
  parseGeoapifyResponse,
  reverseGeocodeGeoapify,
} from '../../src/platform/geoapify';

function createJsonResponse(
  body: unknown,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Geoapify reverse geocoding адаптер', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('успешно разбирает адрес с номером дома и проверяет строгие параметры запроса', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      createJsonResponse({
        results: [
          {
            city: 'Москва',
            street: 'ул. Строителей',
            housenumber: '12',
            formatted: 'ул. Строителей, 12, Москва, Россия',
            datasource: {
              sourcename: 'OpenStreetMap',
              attribution: '© OpenStreetMap contributors',
            },
          },
        ],
      }),
    );

    const result = await reverseGeocodeGeoapify({
      lat: 55.68342,
      lon: 37.53018,
      apiKey: 'public-test-key',
      fetchImpl: fetchMock,
      isOnline: () => true,
    });

    expect(result.status).toBe('resolved');
    expect(result.httpStatus).toBe(200);
    expect(result.address).toEqual({
      displayText: 'Москва, ул. Строителей, 12',
      city: 'Москва',
      street: 'ул. Строителей',
      housenumber: '12',
      formatted: 'ул. Строителей, 12, Москва, Россия',
      attributionText: '© OpenStreetMap contributors · Geoapify',
      datasourceName: 'OpenStreetMap',
      datasourceAttribution: '© OpenStreetMap contributors',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0];
    const parsedUrl = new URL(String(calledUrl));
    expect(parsedUrl.origin + parsedUrl.pathname).toBe(
      'https://api.geoapify.com/v1/geocode/reverse',
    );
    // Строго только разрешённые параметры, без времени, ID и прочих метаданных
    expect(Array.from(parsedUrl.searchParams.keys()).sort()).toEqual([
      'apiKey',
      'format',
      'lang',
      'lat',
      'limit',
      'lon',
    ]);
    expect(parsedUrl.searchParams.get('lat')).toBe('55.68342');
    expect(parsedUrl.searchParams.get('lon')).toBe('37.53018');
    expect(parsedUrl.searchParams.get('lang')).toBe('ru');
    expect(parsedUrl.searchParams.get('limit')).toBe('1');
    expect(parsedUrl.searchParams.get('format')).toBe('json');
    expect(parsedUrl.searchParams.get('apiKey')).toBe('public-test-key');

    expect(calledInit?.method).toBe('GET');
    expect(calledInit?.cache).toBe('no-store');
    expect(calledInit?.credentials).toBe('omit');
    expect(calledInit?.signal).toBeInstanceOf(AbortSignal);
  });

  it('разбирает адрес без номера дома и не выдумывает его', () => {
    const parsed = parseGeoapifyResponse({
      results: [
        {
          town: 'Истра',
          road: 'Лесная улица',
          formatted: 'Лесная улица, Истра',
          datasource: {
            sourcename: 'OpenStreetMap',
          },
        },
      ],
    });

    expect(parsed).not.toBeNull();
    expect(parsed?.displayText).toBe('Истра, Лесная улица');
    expect(parsed?.housenumber).toBeUndefined();
    expect(parsed?.attributionText).toBe('© OpenStreetMap contributors · Geoapify');
  });

  it('добавляет дополнительный datasource без дублирования OpenStreetMap и Geoapify', () => {
    expect(buildAttributionText('OpenStreetMap', '© OpenStreetMap contributors')).toBe(
      '© OpenStreetMap contributors · Geoapify',
    );
    expect(buildAttributionText('Geoapify')).toBe(
      '© OpenStreetMap contributors · Geoapify',
    );
    expect(buildAttributionText('OpenAddresses')).toBe(
      '© OpenStreetMap contributors · Geoapify · OpenAddresses',
    );
    expect(buildAttributionText(undefined, '© OpenStreetMap contributors, OpenAddresses')).toBe(
      '© OpenStreetMap contributors · Geoapify · OpenAddresses',
    );
  });

  it('возвращает no-key без сетевого вызова при пустом ключе', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const result = await reverseGeocodeGeoapify({
      lat: 55.75,
      lon: 37.61,
      apiKey: '   ',
      fetchImpl: fetchMock,
      isOnline: () => true,
    });

    expect(result).toEqual({
      status: 'unavailable',
      address: null,
      errorKind: 'no-key',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('возвращает offline без сетевого вызова при отсутствии сети', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const result = await reverseGeocodeGeoapify({
      lat: 55.75,
      lon: 37.61,
      apiKey: 'public-test-key',
      fetchImpl: fetchMock,
      isOnline: () => false,
    });

    expect(result).toEqual({
      status: 'unavailable',
      address: null,
      errorKind: 'offline',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('обрабатывает HTTP 429, 500 и прочие HTTP-ошибки', async () => {
    const res429 = await reverseGeocodeGeoapify({
      lat: 55.75,
      lon: 37.61,
      apiKey: 'key',
      isOnline: () => true,
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 429 })),
    });
    expect(res429).toEqual({
      status: 'unavailable',
      address: null,
      errorKind: 'http-429',
      httpStatus: 429,
    });

    const res500 = await reverseGeocodeGeoapify({
      lat: 55.75,
      lon: 37.61,
      apiKey: 'key',
      isOnline: () => true,
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 503 })),
    });
    expect(res500).toEqual({
      status: 'unavailable',
      address: null,
      errorKind: 'http-5xx',
      httpStatus: 503,
    });

    const res403 = await reverseGeocodeGeoapify({
      lat: 55.75,
      lon: 37.61,
      apiKey: 'key',
      isOnline: () => true,
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 403 })),
    });
    expect(res403).toEqual({
      status: 'unavailable',
      address: null,
      errorKind: 'http-error',
      httpStatus: 403,
    });
  });

  it('обрабатывает CORS/сетевую ошибку, пустой ответ и невалидный JSON', async () => {
    const networkErr = await reverseGeocodeGeoapify({
      lat: 55.75,
      lon: 37.61,
      apiKey: 'key',
      isOnline: () => true,
      fetchImpl: vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch')),
    });
    expect(networkErr).toEqual({
      status: 'unavailable',
      address: null,
      errorKind: 'network-cors',
    });

    const emptyRes = await reverseGeocodeGeoapify({
      lat: 55.75,
      lon: 37.61,
      apiKey: 'key',
      isOnline: () => true,
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(createJsonResponse({ results: [] })),
    });
    expect(emptyRes).toEqual({
      status: 'unavailable',
      address: null,
      errorKind: 'empty',
      httpStatus: 200,
    });

    const invalidJson = await reverseGeocodeGeoapify({
      lat: 55.75,
      lon: 37.61,
      apiKey: 'key',
      isOnline: () => true,
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(
        new Response('<html>not json</html>', { status: 200 }),
      ),
    });
    expect(invalidJson).toEqual({
      status: 'unavailable',
      address: null,
      errorKind: 'parse-error',
      httpStatus: 200,
    });
  });

  it('прерывает запрос по таймауту >2с на этапе fetch', async () => {
    vi.useFakeTimers();

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    );

    const promise = reverseGeocodeGeoapify({
      lat: 55.75,
      lon: 37.61,
      apiKey: 'key',
      timeoutMs: 2000,
      fetchImpl: fetchMock,
      isOnline: () => true,
    });

    await vi.advanceTimersByTimeAsync(2005);
    const result = await promise;

    expect(result).toEqual({
      status: 'unavailable',
      address: null,
      errorKind: 'timeout',
    });
  });

  it('прерывает запрос по таймауту, если зависло чтение response.json()', async () => {
    vi.useFakeTimers();

    const hangingResponse = {
      ok: true,
      status: 200,
      json: () => new Promise<unknown>(() => undefined),
    } as unknown as Response;

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(hangingResponse);

    const promise = reverseGeocodeGeoapify({
      lat: 55.75,
      lon: 37.61,
      apiKey: 'key',
      timeoutMs: 2000,
      fetchImpl: fetchMock,
      isOnline: () => true,
    });

    await vi.advanceTimersByTimeAsync(2005);
    const result = await promise;

    expect(result).toEqual({
      status: 'unavailable',
      address: null,
      errorKind: 'timeout',
    });
  });

  it('корректно отменяет запрос через внешний AbortSignal', async () => {
    const controller = new AbortController();

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    );

    const promise = reverseGeocodeGeoapify({
      lat: 55.75,
      lon: 37.61,
      apiKey: 'key',
      signal: controller.signal,
      fetchImpl: fetchMock,
      isOnline: () => true,
    });

    controller.abort();
    const result = await promise;

    expect(result).toEqual({
      status: 'unavailable',
      address: null,
      errorKind: 'aborted',
    });
  });
});
