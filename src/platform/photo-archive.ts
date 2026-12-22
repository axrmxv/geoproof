import { Zip, ZipPassThrough } from 'fflate';
import { formatUtcOffset } from '../capture/time';
import { CAPTURE_CONFIG } from '../config/constants';
import type { PhotoMetadata, PreparedExport } from '../types/geoproof';
import { isPreparedExportMatching, validateExportBatch } from './export';

export function splitExportBatches(photos: PhotoMetadata[]): PhotoMetadata[][] {
  const batches: PhotoMetadata[][] = [];
  let batch: PhotoMetadata[] = [];
  for (const photo of photos) {
    if (batch.length && !validateExportBatch([...batch, photo]).ok) batch = [];
    if (!batch.length) batches.push(batch);
    batch.push(photo);
  }
  return batches;
}

export function archiveMetadata(photo: PhotoMetadata, filename: string) {
  const pos = photo.omitLocation || photo.addressStatus === 'no-coords' ? null : photo.position;
  const { hours, minutes, seconds } = photo.timestamp;
  return {
    filename,
    date: photo.localDateKey,
    time: [hours, minutes, seconds].map((n) => String(n).padStart(2, '0')).join(':'),
    utc_offset: formatUtcOffset(photo.utcOffsetMinutes).slice(3),
    latitude: pos?.latitude ?? null,
    longitude: pos?.longitude ?? null,
    accuracy_m: pos?.accuracy ?? null,
    address: pos && photo.addressStatus === 'resolved' ? photo.address?.displayText ?? null : null,
    geo_enabled: !photo.omitLocation,
  };
}

// JPEG уже сжаты. Передаём данные блоками без повторного сжатия и перекодирования.
export async function makePhotoArchive(
  photos: PhotoMetadata[],
  batch: PreparedExport,
  includeMetadata: boolean,
  part: number,
  signal: AbortSignal,
): Promise<File> {
  if (!isPreparedExportMatching(batch, photos.map((photo) => photo.id)) ||
      batch.files.some((file) => !file.size) ||
      !validateExportBatch(batch.files.map((file) => ({ sizeBytes: file.size }))).ok) {
    throw new Error('Состав пакета изменился или превышен лимит.');
  }
  const chunks: Blob[] = [];
  const zip = new Zip((error, bytes) => {
    if (error) throw error;
    chunks.push(new Blob([bytes]));
  });
  const names = new Set<string>();
  const metadata = [];
  for (const [index, file] of batch.files.entries()) {
    if (signal.aborted) throw new DOMException('Отменено', 'AbortError');
    // Миллисекундная метка может совпасть у снимков из двух окон.
    const stem = file.name.replace(/\.jpe?g$/i, '').replace(/[^a-zA-Z0-9_-]/g, '_') || 'GeoProof';
    let name = stem + '.jpg';
    let n = 2;
    while (names.has(name)) name = stem + '_' + n++ + '.jpg';
    names.add(name);
    if (includeMetadata) metadata.push(archiveMetadata(photos[index], name));
    const entry = new ZipPassThrough(name);
    zip.add(entry);
    for (let start = 0; start < file.size; start += 512 * 1024) {
      const end = Math.min(file.size, start + 512 * 1024);
      const data = await file.slice(start, end).arrayBuffer();
      if (signal.aborted) throw new DOMException('Отменено', 'AbortError');
      entry.push(new Uint8Array(data), end === file.size);
    }
  }
  if (includeMetadata) {
    const json = new ZipPassThrough('metadata.json');
    zip.add(json);
    json.push(new TextEncoder().encode(JSON.stringify(metadata, null, 2)), true);
  }
  zip.end();
  const day = photos[0].localDateKey;
  return new File(chunks, `GeoProof_${day}_${part}.zip`, { type: 'application/zip' });
}

export function batchLimitLabel(): string {
  return `до ${CAPTURE_CONFIG.EXPORT_MAX_BATCH_FILES} фото и ${CAPTURE_CONFIG.EXPORT_MAX_BATCH_BYTES / 1024 ** 2} МБ`;
}
