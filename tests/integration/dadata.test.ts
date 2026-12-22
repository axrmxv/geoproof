import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseDaDataResponse,
  reverseGeocodeDaData,
} from '../../src/platform/dadata';

function createJsonResponse(
  body: unknown,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('DaData reverse geocoding адаптер', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('передаёт только координаты на свой домен и разбирает дом и корпус', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(createJsonResponse({
      suggestions: [{ data: { city: 'Москва', street_with_type: 'ул Мира', house_type: 'д',
        house: '13', block_type: 'к', block: '2', geo_lat: '42' } }],
    }));
    const result = await reverseGeocodeDaData({ lat: 55.8, lon: -37, fetchImpl });
    expect(result.address).toMatchObject({
      displayText: 'Москва, ул Мира, д 13 к 2', datasourceName: 'DaData', attributionText: 'DaData',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith('/geocoder/address', {
      method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
      headers: { 'X-Geo-Lat': '55.8000000', 'X-Geo-Lon': '-37.0000000' },
      signal: expect.any(AbortSignal),
    });
  });

  it('выбирает населённый пункт и не выдумывает номер дома', () => {
    const address = parseDaDataResponse({ suggestions: [
      { data: { city: 'Москва', settlement_with_type: 'п Северный', street: 'Лесная' } },
    ] });
    expect(address?.displayText).toBe('п Северный, Лесная');
    expect(address?.housenumber).toBeUndefined();
    expect(parseDaDataResponse({ suggestions: [{ data: {} }] })).toBeNull();
    expect(parseDaDataResponse({ suggestions: [null] })).toBeNull();
  });

  it('отклоняет недопустимые координаты до запроса', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    await reverseGeocodeDaData({ lat: 91, lon: 37, fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('возвращает offline без сетевого вызова при отсутствии сети', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const result = await reverseGeocodeDaData({
      lat: 55.75,
      lon: 37.61,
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
    const res429 = await reverseGeocodeDaData({
      lat: 55.75,
      lon: 37.61,
      isOnline: () => true,
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 429 })),
    });
    expect(res429).toEqual({
      status: 'unavailable',
      address: null,
      errorKind: 'http-429',
      httpStatus: 429,
    });

    const res500 = await reverseGeocodeDaData({
      lat: 55.75,
      lon: 37.61,
      isOnline: () => true,
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 503 })),
    });
    expect(res500).toEqual({
      status: 'unavailable',
      address: null,
      errorKind: 'http-5xx',
      httpStatus: 503,
    });

    const res403 = await reverseGeocodeDaData({
      lat: 55.75,
      lon: 37.61,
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
    const networkErr = await reverseGeocodeDaData({
      lat: 55.75,
      lon: 37.61,
      isOnline: () => true,
      fetchImpl: vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch')),
    });
    expect(networkErr).toEqual({
      status: 'unavailable',
      address: null,
      errorKind: 'network-cors',
    });

    const emptyRes = await reverseGeocodeDaData({
      lat: 55.75,
      lon: 37.61,
      isOnline: () => true,
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(createJsonResponse({ suggestions: [] })),
    });
    expect(emptyRes).toEqual({
      status: 'unavailable',
      address: null,
      errorKind: 'empty',
      httpStatus: 200,
    });

    const invalidJson = await reverseGeocodeDaData({
      lat: 55.75,
      lon: 37.61,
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

    const promise = reverseGeocodeDaData({
      lat: 55.75,
      lon: 37.61,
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

    const promise = reverseGeocodeDaData({
      lat: 55.75,
      lon: 37.61,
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

    const promise = reverseGeocodeDaData({
      lat: 55.75,
      lon: 37.61,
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
