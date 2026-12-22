import { describe, expect, it } from 'vitest';
import { captureTimestamp } from '../../src/capture/time';
import { APP_NAME, ATTRIBUTION, CAPTURE_CONFIG } from '../../src/config/constants';
import {
  computeStampLayout,
  STAMP_FONT_FAMILY,
  truncateAddressToLines,
} from '../../src/imaging/stamp-layout';
import type { AddressInfo, GeoPositionSnapshot, StampInput } from '../../src/types/geoproof';

function createDeterministicMeasureText() {
  return (text: string, font: string): number => {
    const match = /(\d+(?:\.\d+)?)px/.exec(font);
    const fontSize = match ? Number(match[1]) : 16;
    return text.length * fontSize * 0.58;
  };
}

function createSampleTimestamp() {
  const date = new Date(2026, 11, 21, 9, 41, 8, 123);
  return {
    ...captureTimestamp(date),
    formattedStampTime: '21.12.2026  09:41:08  UTC+03:00',
  };
}

const samplePosition: GeoPositionSnapshot = {
  latitude: 55.68342,
  longitude: 37.53018,
  accuracy: 18,
  timestamp: 1_700_000_000_000,
  receivedAtEpochMs: 1_700_000_000_020,
};

const sampleAddress: AddressInfo = {
  displayText: 'Москва, ул. Строителей, 12',
  city: 'Москва',
  street: 'ул. Строителей',
  housenumber: '12',
  attributionText: ATTRIBUTION.BASE_STAMP_TEXT,
};

describe('stamp-layout module', () => {
  const measureText = createDeterministicMeasureText();

  describe('состояния штампа', () => {
    it('при намеренном отказе от геоданных рисует только время и подпись даже при наличии позиции', () => {
      const timestamp = createSampleTimestamp();
      const layout = computeStampLayout(1080, 1920, {
        timestamp, position: samplePosition, addressStatus: 'resolved',
        address: sampleAddress, omitLocation: true,
      }, measureText);
      expect(layout.lines.map(line => line.text)).toEqual([timestamp.formattedStampTime, APP_NAME]);
      expect(layout.boxY).toBe(0);
    });

    it('состояние 1: position === null пропускает адрес и атрибуцию при любом addressStatus', () => {
      const timestamp = createSampleTimestamp();
      const statuses = ['no-coords', 'disabled', 'unavailable', 'resolved'] as const;

      for (const addressStatus of statuses) {
        const input: StampInput = {
          timestamp,
          position: null,
          addressStatus,
          address: addressStatus === 'resolved' ? sampleAddress : null,
        };

        const layout = computeStampLayout(1080, 1920, input, measureText);
        const kinds = layout.lines.map((line) => line.kind);

        expect(kinds).toEqual(['timestamp', 'position', 'brand']);
        expect(layout.lines[0].text).toBe(timestamp.formattedStampTime);
        expect(layout.lines[1].text).toBe('Геопозиция недоступна');
        expect(layout.lines[2].text).toBe(APP_NAME);
      }
    });

    it('состояние 2: position есть, addressStatus === disabled — адрес и атрибуция пропущены', () => {
      const timestamp = createSampleTimestamp();
      const layout = computeStampLayout(
        1080,
        1920,
        {
          timestamp,
          position: samplePosition,
          addressStatus: 'disabled',
          address: null,
        },
        measureText,
      );

      expect(layout.lines.map((line) => line.kind)).toEqual([
        'timestamp',
        'position',
        'brand',
      ]);
      expect(layout.lines[1].text).toBe('Широта 55.683420  Долгота 37.530180  ±18 м');
    });

    it('состояние 3: position есть, addressStatus === unavailable — выводит «Адрес недоступен» без атрибуции', () => {
      const timestamp = createSampleTimestamp();
      const layout = computeStampLayout(
        1080,
        1920,
        {
          timestamp,
          position: samplePosition,
          addressStatus: 'unavailable',
          address: null,
        },
        measureText,
      );

      expect(layout.lines.map((line) => line.kind)).toEqual([
        'timestamp',
        'address',
        'position',
        'brand',
      ]);
      expect(layout.lines[1].text).toBe('Адрес недоступен');
      expect(layout.lines[2].text).toBe('Широта 55.683420  Долгота 37.530180  ±18 м');
      expect(layout.lines.some((line) => line.kind === 'attribution')).toBe(false);
    });

    it('состояние 4: position есть, addressStatus === resolved — выводит ≈ адрес, координаты и компактную атрибуцию', () => {
      const timestamp = createSampleTimestamp();
      const layout = computeStampLayout(
        1080,
        1920,
        {
          timestamp,
          position: samplePosition,
          addressStatus: 'resolved',
          address: sampleAddress,
        },
        measureText,
      );

      expect(layout.lines.map((line) => line.kind)).toEqual([
        'timestamp',
        'address',
        'position',
        'brand',
      ]);
      expect(layout.lines[1].text).toBe('≈ Москва, ул. Строителей, 12');
      expect(layout.lines[2].text).toBe('Широта 55.683420  Долгота 37.530180  ±18 м');
      expect(layout.lines[3].text).toBe(`${APP_NAME}  ·  ${ATTRIBUTION.BASE_STAMP_TEXT}`);
    });

    it('использует единый шрифт без засечек и одну строку для GeoProof и DaData', () => {
      const layout = computeStampLayout(720, 1280, {
        timestamp: createSampleTimestamp(), position: samplePosition,
        addressStatus: 'resolved', address: { ...sampleAddress, attributionText: 'DaData' },
      }, measureText);
      expect(layout.lines.map(line => line.kind)).toEqual(['timestamp', 'address', 'position', 'brand']);
      for (const line of layout.lines) {
        expect(line.font.endsWith(STAMP_FONT_FAMILY)).toBe(true);
        expect(line.font).not.toContain('Georgia');
      }
      expect(layout.lines[0].font).toMatch(/^600 /);
      expect(layout.lines[0].fontSize).toBeGreaterThan(layout.lines[1].fontSize);
      expect(layout.lines[1].font).toEqual(layout.lines[2].font);
      expect(layout.lines[3].text).toBe('GeoProof  ·  DaData');
    });
  });

  describe('ограничение высоты подложки на 4 целевых разрешениях', () => {
    const resolutions: ReadonlyArray<readonly [number, number]> = [
      [720, 1280],
      [1080, 1920],
      [1920, 1080],
      [2560, 1920],
    ];

    const longAddress: AddressInfo = {
      displayText:
        'Санкт-Петербург, набережная канала Грибоедова, 104, Адмиралтейский район, Северо-Западный федеральный округ, 190068, Россия',
      city: 'Санкт-Петербург',
      street: 'набережная канала Грибоедова',
      housenumber: '104',
      attributionText: `${ATTRIBUTION.BASE_STAMP_TEXT} · Data`,
    };

    it.each(resolutions)(
      'размещает штамп в верхних 28% кадра на разрешении %dx%d во всех режимах',
      (width, height) => {
        const timestamp = createSampleTimestamp();
        const inputs: StampInput[] = [
          { timestamp, position: null, addressStatus: 'no-coords', address: null, omitLocation: true },
          { timestamp, position: null, addressStatus: 'no-coords', address: null },
          { timestamp, position: samplePosition, addressStatus: 'disabled', address: null },
          { timestamp, position: samplePosition, addressStatus: 'unavailable', address: null },
          { timestamp, position: samplePosition, addressStatus: 'resolved', address: longAddress },
        ];

        const maxAllowedHeight = height * CAPTURE_CONFIG.STAMP_MAX_HEIGHT_RATIO;

        for (const input of inputs) {
          const layout = computeStampLayout(width, height, input, measureText);
          expect(layout.boxHeight).toBeLessThanOrEqual(maxAllowedHeight);
          expect(layout.boxY).toBe(0);
          expect(layout.lines.filter((line) => line.kind === 'address').length).toBeLessThanOrEqual(
            2,
          );
          for (const line of layout.lines) {
            expect(measureText(line.text, line.font)).toBeLessThanOrEqual(width - 2 * layout.paddingX);
            expect(line.y).toBeGreaterThanOrEqual(layout.boxY);
            expect(line.y + line.lineHeight).toBeLessThanOrEqual(layout.boxHeight);
          }
        }
      },
    );
  });

  describe('truncateAddressToLines', () => {
    const measureFixed = (text: string): number => text.length * 10;

    it('отбрасывает второстепенные части первыми, сохраняя город, улицу и номер дома', () => {
      const longAddr: AddressInfo = {
        displayText:
          'Екатеринбург, ул. Малышева, 42, Ленинский район, Свердловская область, 620014, Россия',
        city: 'Екатеринбург',
        street: 'ул. Малышева',
        housenumber: '42',
        attributionText: ATTRIBUTION.BASE_STAMP_TEXT,
      };

      const lines = truncateAddressToLines(longAddr, 360, measureFixed, 2);
      const joined = lines.join(' ');

      expect(lines.length).toBeLessThanOrEqual(2);
      expect(lines[0].startsWith('≈ ')).toBe(true);
      expect(joined).toContain('Екатеринбург');
      expect(joined).toContain('ул. Малышева');
      expect(joined).toContain('42');
      expect(joined).not.toContain('Свердловская область');
      expect(joined).not.toContain('Россия');
      for (const line of lines) {
        expect(measureFixed(line)).toBeLessThanOrEqual(360);
      }
    });

    it('не выдумывает номер дома, если housenumber отсутствует', () => {
      const noHouseAddr: AddressInfo = {
        displayText: 'Казань, проспект Ямашева',
        city: 'Казань',
        street: 'проспект Ямашева',
        attributionText: ATTRIBUTION.BASE_STAMP_TEXT,
      };

      const lines = truncateAddressToLines(noHouseAddr, 400, measureFixed, 2);
      expect(lines).toEqual(['≈ Казань, проспект Ямашева']);
      expect(/\d/.test(lines.join(' '))).toBe(false);
    });

    it('обрезает сверхдлинное слово без пробелов с многоточием и не оставляет «≈» одиноким', () => {
      const hugeWordAddr: AddressInfo = {
        displayText:
          'Оченьдлинноеназваниеулицыбезединогопробелакотороенепомещаетсявстроку',
        street:
          'Оченьдлинноеназваниеулицыбезединогопробелакотороенепомещаетсявстроку',
        attributionText: ATTRIBUTION.BASE_STAMP_TEXT,
      };

      const maxWidth = 220;
      const lines = truncateAddressToLines(hugeWordAddr, maxWidth, measureFixed, 2);

      expect(lines.length).toBeGreaterThan(0);
      expect(lines.length).toBeLessThanOrEqual(2);
      expect(lines[0]).not.toBe('≈');
      expect(lines[0].startsWith('≈ ')).toBe(true);
      expect(lines.some((line) => line.includes('…'))).toBe(true);
      for (const line of lines) {
        expect(measureFixed(line)).toBeLessThanOrEqual(maxWidth);
      }
    });

    it('сохраняет город, начало улицы и номер дома даже при очень длинном названии улицы', () => {
      const veryLongStreetAddr: AddressInfo = {
        displayText:
          'Москва, улица Двадцати Шести Бакинских Комиссаров имени Прославленного Юбилея Революции, 14к2',
        city: 'Москва',
        street:
          'улица Двадцати Шести Бакинских Комиссаров имени Прославленного Юбилея Революции',
        housenumber: '14к2',
        attributionText: ATTRIBUTION.BASE_STAMP_TEXT,
      };

      const maxWidth = 260;
      const lines = truncateAddressToLines(veryLongStreetAddr, maxWidth, measureFixed, 2);
      const joined = lines.join(' ');

      expect(lines.length).toBeLessThanOrEqual(2);
      expect(joined).toContain('Москва');
      expect(joined).toContain('14к2');
      expect(joined).toContain('…');
      for (const line of lines) {
        expect(measureFixed(line)).toBeLessThanOrEqual(maxWidth);
      }
    });
  });
});
