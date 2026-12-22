import { formatCoordinates } from '../capture/position';
import { APP_NAME, CAPTURE_CONFIG } from '../config/constants';
import type { AddressInfo, StampInput } from '../types/geoproof';

export const STAMP_FONT_FAMILY =
  'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

const ADDRESS_PREFIX = '≈ ';
const ELLIPSIS = '…';
const NO_POSITION_LABEL = 'Геопозиция недоступна';
const ADDRESS_UNAVAILABLE_LABEL = 'Адрес недоступен';

export type StampLineKind =
  | 'timestamp'
  | 'address'
  | 'position'
  | 'attribution'
  | 'brand';

export interface StampLine {
  kind: StampLineKind;
  text: string;
  font: string;
  fontSize: number;
  lineHeight: number;
  x: number;
  y: number;
  color: string;
}

export interface StampLayout {
  width: number;
  height: number;
  boxX: number;
  boxY: number;
  boxWidth: number;
  boxHeight: number;
  paddingX: number;
  paddingY: number;
  lines: StampLine[];
}

interface WrapResult {
  lines: string[];
  truncated: boolean;
}

function stripAddressPrefix(value: string): string {
  return value.trim().replace(/^≈\s*/u, '').trim();
}

function makeFont(weight: number, fontSize: number): string {
  return `${weight} ${fontSize}px ${STAMP_FONT_FAMILY}`;
}

function truncateTextWithEllipsis(
  text: string,
  maxWidth: number,
  measure: (text: string) => number,
): string {
  const trimmed = text.trim();
  if (trimmed.length === 0 || measure(trimmed) <= maxWidth) {
    return trimmed;
  }

  if (measure(ELLIPSIS) > maxWidth) {
    return ELLIPSIS;
  }

  let low = 0;
  let high = trimmed.length;
  let best = ELLIPSIS;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = `${trimmed.slice(0, mid).trimEnd()}${ELLIPSIS}`;
    if (measure(candidate) <= maxWidth) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return best;
}

function wrapTextToLines(
  text: string,
  maxWidth: number,
  measure: (text: string) => number,
  maxLines: number,
): WrapResult {
  const normalized = text.trim().replace(/\s+/gu, ' ');
  if (normalized.length === 0 || maxLines <= 0) {
    return { lines: [], truncated: false };
  }

  if (measure(normalized) <= maxWidth) {
    return { lines: [normalized], truncated: false };
  }

  const rawWords = normalized.startsWith(ADDRESS_PREFIX)
    ? normalized.slice(ADDRESS_PREFIX.length).trim().split(' ')
    : normalized.split(' ');
  const words =
    normalized.startsWith(ADDRESS_PREFIX) && rawWords.length > 0 && rawWords[0].length > 0
      ? [`${ADDRESS_PREFIX}${rawWords[0]}`, ...rawWords.slice(1)]
      : rawWords;
  const lines: string[] = [];
  let currentLine = '';
  let truncated = false;

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (currentLine.length === 0) {
      if (measure(word) <= maxWidth) {
        currentLine = word;
      } else {
        currentLine = truncateTextWithEllipsis(word, maxWidth, measure);
        truncated = true;
        if (i + 1 < words.length) {
          if (lines.length + 1 < maxLines) {
            lines.push(currentLine);
            currentLine = '';
          } else {
            break;
          }
        }
      }
      continue;
    }

    const candidate = `${currentLine} ${word}`;
    if (measure(candidate) <= maxWidth) {
      currentLine = candidate;
      continue;
    }

    if (lines.length + 1 < maxLines) {
      lines.push(currentLine);
      if (measure(word) <= maxWidth) {
        currentLine = word;
      } else {
        currentLine = truncateTextWithEllipsis(word, maxWidth, measure);
        truncated = true;
        if (i + 1 < words.length) {
          if (lines.length + 1 < maxLines) {
            lines.push(currentLine);
            currentLine = '';
          } else {
            break;
          }
        }
      }
    } else {
      const remainder = `${currentLine} ${words.slice(i).join(' ')}`;
      currentLine = truncateTextWithEllipsis(remainder, maxWidth, measure);
      truncated = true;
      break;
    }
  }

  if (currentLine.length > 0 && lines.length < maxLines) {
    lines.push(currentLine);
  }

  return { lines, truncated };
}

/**
 * Размещает адрес с префиксом '≈ ' максимум в maxLines строк (по умолчанию 2).
 * Сохраняет приоритет city, street, housenumber, отбрасывает второстепенные части первыми,
 * никогда не выдумывает номер дома и обрезает сверхдлинные слова с '…'.
 */
export function truncateAddressToLines(
  address: AddressInfo,
  maxWidth: number,
  measure: (text: string) => number,
  maxLines: number = 2,
): string[] {
  if (maxLines <= 0) {
    return [];
  }

  const displayText = stripAddressPrefix(address.displayText);
  const formatted = address.formatted ? stripAddressPrefix(address.formatted) : '';
  const city = address.city ? stripAddressPrefix(address.city) : '';
  const street = address.street ? stripAddressPrefix(address.street) : '';
  const housenumber = address.housenumber ? address.housenumber.trim() : '';

  const streetAndHouse =
    street && housenumber
      ? `${street}, ${housenumber}`
      : street || housenumber;
  const core = [city, streetAndHouse].filter(Boolean).join(', ');

  const primary = displayText || core || formatted;
  if (!primary) {
    return [];
  }

  const tried = new Set<string>();
  const tryFitUntruncated = (candidateBody: string): string[] | null => {
    const cleanBody = stripAddressPrefix(candidateBody);
    if (!cleanBody || tried.has(cleanBody)) {
      return null;
    }
    tried.add(cleanBody);
    const wrapped = wrapTextToLines(`${ADDRESS_PREFIX}${cleanBody}`, maxWidth, measure, maxLines);
    return wrapped.truncated ? null : wrapped.lines;
  };

  // 1. Полное короткое представление адреса
  const fullFit = tryFitUntruncated(primary);
  if (fullFit) {
    return fullFit;
  }

  // 2. Приоритетное ядро: населённый пункт, улица, дом (отбрасываем второстепенные части первыми)
  if (core) {
    const coreFit = tryFitUntruncated(core);
    if (coreFit) {
      return coreFit;
    }
  }

  // 3. Последовательное отбрасывание второстепенных сегментов через запятую
  const segments = primary
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

  if (segments.length > 1) {
    for (let count = segments.length - 1; count >= 1; count -= 1) {
      const reduced = segments.slice(0, count).join(', ');
      // Если есть структурное ядро, не отбрасываем его составные части раньше шага обрезки улицы
      if (core && count < [city, street, housenumber].filter(Boolean).length) {
        break;
      }
      const reducedFit = tryFitUntruncated(reduced);
      if (reducedFit) {
        return reducedFit;
      }
    }
  }

  // 4. Если есть улица и известный номер дома, но даже ядро длиннее maxLines:
  // пытаемся сохранить населённый пункт, начало улицы с '…' и номер дома
  if (street && housenumber) {
    const prefix = city ? `${ADDRESS_PREFIX}${city}, ` : ADDRESS_PREFIX;
    const suffix = `, ${housenumber}`;
    const minimalCheck = wrapTextToLines(`${prefix}${ELLIPSIS}${suffix}`, maxWidth, measure, maxLines);
    if (!minimalCheck.truncated) {
      let low = 1;
      let high = street.length;
      let bestLines: string[] | null = null;

      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const streetPart = street.slice(0, mid).trimEnd();
        const candidate = `${prefix}${streetPart}${ELLIPSIS}${suffix}`;
        const wrapped = wrapTextToLines(candidate, maxWidth, measure, maxLines);
        if (!wrapped.truncated) {
          bestLines = wrapped.lines;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }

      if (bestLines && bestLines.length > 0) {
        return bestLines;
      }
    }
  }

  // 5. Fallback: перенос приоритетного ядра (или основного текста) в maxLines с обрезкой '…'
  const fallbackBody = core || primary;
  return wrapTextToLines(`${ADDRESS_PREFIX}${fallbackBody}`, maxWidth, measure, maxLines).lines;
}

interface BuiltCandidate {
  layout: StampLayout;
  fitsWidth: boolean;
  fitsHeight: boolean;
}

function buildLayoutCandidate(
  width: number,
  height: number,
  input: StampInput,
  measureText: (text: string, font: string) => number,
  scaleFactor: number,
  maxAddressLines: number,
  maxBoxHeight: number,
): BuiltCandidate {
  const shortSide = Math.min(width, height);
  const paddingX = Math.max(8, Math.round(shortSide * 0.03 * scaleFactor));
  const paddingY = Math.max(6, Math.round(shortSide * 0.02 * scaleFactor));
  const maxTextWidth = Math.max(40, width - paddingX * 2);

  const timestampFontSize = Math.max(9, Math.round(shortSide * 0.04 * scaleFactor));
  const bodyFontSize = Math.max(8, Math.round(shortSide * 0.035 * scaleFactor));
  const metaFontSize = Math.max(7, Math.round(shortSide * 0.02 * scaleFactor));

  const timestampLineHeight = Math.max(timestampFontSize + 2, Math.round(timestampFontSize * 1.28));
  const bodyLineHeight = Math.max(bodyFontSize + 2, Math.round(bodyFontSize * 1.28));
  const metaLineHeight = Math.max(metaFontSize + 2, Math.round(metaFontSize * 1.25));
  const lineGap = Math.max(1, Math.round(shortSide * 0.005 * scaleFactor));

  const timestampFont = `bold ${timestampFontSize}px Georgia, serif`;
  const addressFont = makeFont(500, bodyFontSize);
  const positionFont = makeFont(500, bodyFontSize);
  const attributionFont = makeFont(400, metaFontSize);
  const brandFont = makeFont(600, metaFontSize);

  const rawLines: Array<{
    kind: StampLineKind;
    text: string;
    font: string;
    fontSize: number;
    lineHeight: number;
    color: string;
  }> = [];

  let fitsWidth = true;

  // 1. Время съёмки (всегда сверху)
  const timestampText = input.timestamp.formattedStampTime;
  if (measureText(timestampText, timestampFont) > maxTextWidth) {
    fitsWidth = false;
  }
  rawLines.push({
    kind: 'timestamp',
    text: timestampText,
    font: timestampFont,
    fontSize: timestampFontSize,
    lineHeight: timestampLineHeight,
    color: '#ffffff',
  });

  // 2. Матрица 4 состояний для строки адреса, геопозиции и источника
  const hasPosition = input.position !== null;
  let resolvedAddressRendered = false;

  if (hasPosition) {
    if (input.addressStatus === 'resolved' && input.address !== null) {
      const addressLines = truncateAddressToLines(
        input.address,
        maxTextWidth,
        (text) => measureText(text, addressFont),
        maxAddressLines,
      );

      if (addressLines.length > 0) {
        resolvedAddressRendered = true;
        for (const text of addressLines) {
          rawLines.push({
            kind: 'address',
            text,
            font: addressFont,
            fontSize: bodyFontSize,
            lineHeight: bodyLineHeight,
            color: 'rgba(255, 255, 255, 0.96)',
          });
        }
      } else {
        rawLines.push({
          kind: 'address',
          text: ADDRESS_UNAVAILABLE_LABEL,
          font: addressFont,
          fontSize: bodyFontSize,
          lineHeight: bodyLineHeight,
          color: 'rgba(255, 255, 255, 0.9)',
        });
      }
    } else if (
      input.addressStatus === 'unavailable' ||
      (input.addressStatus === 'resolved' && input.address === null)
    ) {
      rawLines.push({
        kind: 'address',
        text: ADDRESS_UNAVAILABLE_LABEL,
        font: addressFont,
        fontSize: bodyFontSize,
        lineHeight: bodyLineHeight,
        color: 'rgba(255, 255, 255, 0.9)',
      });
    }
    // addressStatus === 'disabled' | 'no-coords' -> строка адреса пропускается
  }
  // hasPosition === false -> строка адреса пропускается при любом addressStatus

  // 3. Координаты или «Геопозиция недоступна»
  const positionText =
    input.position !== null ? formatCoordinates(input.position) : NO_POSITION_LABEL;
  if (measureText(positionText, positionFont) > maxTextWidth) {
    fitsWidth = false;
  }
  rawLines.push({
    kind: 'position',
    text: positionText,
    font: positionFont,
    fontSize: bodyFontSize,
    lineHeight: bodyLineHeight,
    color: '#ffffff',
  });

  // 4. Компактная подпись источников — строго только при фактически полученном адресе
  if (
    hasPosition &&
    input.addressStatus === 'resolved' &&
    input.address !== null &&
    resolvedAddressRendered
  ) {
    const rawAttribution = input.address.attributionText.trim();
    if (rawAttribution.length > 0) {
      const fittedAttribution = truncateTextWithEllipsis(
        rawAttribution,
        maxTextWidth,
        (text) => measureText(text, attributionFont),
      );
      rawLines.push({
        kind: 'attribution',
        text: fittedAttribution,
        font: attributionFont,
        fontSize: metaFontSize,
        lineHeight: metaLineHeight,
        color: 'rgba(226, 232, 240, 0.84)',
      });
    }
  }

  // 5. Подпись бренда GeoProof (всегда внизу)
  rawLines.push({
    kind: 'brand',
    text: APP_NAME,
    font: brandFont,
    fontSize: metaFontSize,
    lineHeight: metaLineHeight,
    color: 'rgba(226, 232, 240, 0.88)',
  });

  const contentHeight =
    rawLines.reduce((sum, line) => sum + line.lineHeight, 0) +
    Math.max(0, rawLines.length - 1) * lineGap;
  const boxHeight = paddingY * 2 + contentHeight;
  const boxY = Math.max(0, height - boxHeight);

  const lines: StampLine[] = [];
  let cursorY = boxY + paddingY;
  for (const rawLine of rawLines) {
    lines.push({
      kind: rawLine.kind,
      text: rawLine.text,
      font: rawLine.font,
      fontSize: rawLine.fontSize,
      lineHeight: rawLine.lineHeight,
      x: paddingX,
      y: cursorY,
      color: rawLine.color,
    });
    cursorY += rawLine.lineHeight + lineGap;
  }

  return {
    layout: {
      width,
      height,
      boxX: 0,
      boxY,
      boxWidth: width,
      boxHeight,
      paddingX,
      paddingY,
      lines,
    },
    fitsWidth,
    fitsHeight: boxHeight <= maxBoxHeight,
  };
}

/**
 * Рассчитывает адаптивную компоновку штампа в нижней части кадра с помощью measureText.
 * Гарантирует соблюдение матрицы 4 состояний и ограничение высоты подложки (≤ 28% высоты кадра).
 */
export function computeStampLayout(
  width: number,
  height: number,
  input: StampInput,
  measureText: (text: string, font: string) => number,
): StampLayout {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new RangeError(`Некорректные размеры кадра для штампа: ${width}×${height}`);
  }

  const maxBoxHeight = height * CAPTURE_CONFIG.STAMP_MAX_HEIGHT_RATIO;
  let lastCandidate = buildLayoutCandidate(
    width,
    height,
    input,
    measureText,
    1,
    2,
    maxBoxHeight,
  );
  if (lastCandidate.fitsHeight && lastCandidate.fitsWidth) {
    return lastCandidate.layout;
  }

  for (const maxAddressLines of [2, 1]) {
    let scaleFactor = maxAddressLines === 2 ? 0.9 : 1;
    const steps = maxAddressLines === 2 ? 11 : 12;
    for (let step = 0; step < steps; step += 1) {
      const candidate = buildLayoutCandidate(
        width,
        height,
        input,
        measureText,
        scaleFactor,
        maxAddressLines,
        maxBoxHeight,
      );
      lastCandidate = candidate;

      if (candidate.fitsHeight && candidate.fitsWidth) {
        return candidate.layout;
      }

      scaleFactor *= 0.9;
    }
  }

  // Экстремальный fallback для искусственно крошечных кадров: гарантируем boxHeight <= maxBoxHeight
  const fallback = lastCandidate.layout;
  if (fallback.boxHeight > maxBoxHeight) {
    const ratio = maxBoxHeight / fallback.boxHeight;
    const clampedBoxHeight = Math.floor(maxBoxHeight);
    const clampedBoxY = Math.max(0, height - clampedBoxHeight);
    const clampedPaddingY = Math.max(2, Math.floor(fallback.paddingY * ratio));
    const clampedLines = fallback.lines.map((line, index) => {
      const scaledFontSize = Math.max(6, Math.floor(line.fontSize * ratio));
      const scaledLineHeight = Math.max(
        scaledFontSize + 1,
        Math.floor(line.lineHeight * ratio),
      );
      const weight =
        line.kind === 'timestamp' || line.kind === 'brand'
          ? 600
          : line.kind === 'address' || line.kind === 'position'
            ? 500
            : 400;
      return {
        ...line,
        fontSize: scaledFontSize,
        lineHeight: scaledLineHeight,
        font: makeFont(weight, scaledFontSize),
        y: clampedBoxY + clampedPaddingY + index * scaledLineHeight,
      };
    });

    return {
      ...fallback,
      boxY: clampedBoxY,
      boxHeight: clampedBoxHeight,
      paddingY: clampedPaddingY,
      lines: clampedLines,
    };
  }

  return fallback;
}
