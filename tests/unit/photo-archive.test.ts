import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { captureTimestamp } from '../../src/capture/time';
import { prepareExport } from '../../src/platform/export';
import { archiveMetadata, makePhotoArchive, splitExportBatches } from '../../src/platform/photo-archive';
import type { PhotoMetadata } from '../../src/types/geoproof';

const timestamp = captureTimestamp(new Date(2026, 11, 22, 9, 41, 5, 38));
const photo: PhotoMetadata = {
  id: 'one',
  capturedAtEpochMs: timestamp.capturedAtEpochMs,
  timestamp,
  localDateKey: timestamp.localDateKey,
  utcOffsetMinutes: -210,
  fileName: timestamp.fileName,
  width: 720,
  height: 1280,
  sizeBytes: 512 * 1024 + 30,
  thumbnailSizeBytes: 100,
  position: { latitude: 0, longitude: -35.123456, accuracy: 10, timestamp: 0, receivedAtEpochMs: 1 },
  positionAgeMs: 0,
  addressStatus: 'resolved',
  address: { displayText: 'Москва', attributionText: 'DaData' },
  stampVersion: 2,
};
const without = { ...photo, id: 'two', omitLocation: true };
const original = new Uint8Array(photo.sizeBytes).fill(42);
const batch = prepareExport([
  { id: photo.id, fileName: photo.fileName, blob: new Blob([original]) },
  { id: without.id, fileName: without.fileName, blob: new Blob(['second']) },
]);

describe('Локальные архивы', () => {
  it.each([false, true])('сохраняет байты, уникальные имена и только разрешённые поля, JSON %s', async (metadata) => {
    const file = await makePhotoArchive([photo, without], batch, metadata, 1, new AbortController().signal);
    const files = unzipSync(new Uint8Array(await file.arrayBuffer()));
    const secondName = photo.fileName.replace('.jpg', '_2.jpg');
    expect(Object.keys(files)).toEqual([photo.fileName, secondName, ...(metadata ? ['metadata.json'] : [])]);
    expect(files[photo.fileName].length).toBe(original.length);
    expect(files[photo.fileName].every((byte) => byte === 42)).toBe(true);
    expect(strFromU8(files[secondName])).toBe('second');
    if (!metadata) return;
    expect(JSON.parse(strFromU8(files['metadata.json']))).toEqual([
      { filename: photo.fileName, date: '2026-12-22', time: '09:41:05', utc_offset: '-03:30',
        latitude: 0, longitude: -35.123456, accuracy_m: 10, address: 'Москва', geo_enabled: true },
      { filename: secondName, date: '2026-12-22', time: '09:41:05', utc_offset: '-03:30',
        latitude: null, longitude: null, accuracy_m: null, address: null, geo_enabled: false },
    ]);
  });

  it('проверяет набор ID и отменяет устаревшие архивы', async () => {
    const controller = new AbortController();
    const empty = prepareExport([{ id: photo.id, fileName: photo.fileName, blob: new Blob() }]);
    await expect(makePhotoArchive([photo], empty, true, 1, controller.signal)).rejects.toThrow();
    await expect(makePhotoArchive([without, photo], batch, true, 1, controller.signal)).rejects.toThrow();
    controller.abort();
    await expect(makePhotoArchive([photo, without], batch, true, 1, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
  });

  it('не включает адрес после отказа от геокодирования и не подставляет нули', () => {
    expect(archiveMetadata({ ...photo, addressStatus: 'disabled' }, photo.fileName).address).toBeNull();
    expect(archiveMetadata({ ...photo, position: null }, photo.fileName)).toMatchObject({
      latitude: null, longitude: null, accuracy_m: null, address: null,
    });
  });

  it('делит по сумме JPEG с включительной границей 40 МБ', () => {
    const item = { ...photo, sizeBytes: 20 * 1024 * 1024 };
    expect(splitExportBatches([item, item, photo])).toEqual([[item, item], [photo]]);
  });
});
