import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from '../../app/Icon';
import { formatCoordinates } from '../../capture/position';
import { formatLocalDateHeader } from '../../capture/time';
import { ATTRIBUTION } from '../../config/constants';
import type { PhotoMetadata } from '../../types/geoproof';
import { usePhotoGestures } from './usePhotoGestures';
import styles from './GalleryScreen.module.css';

interface PhotoViewerProps {
  photo: PhotoMetadata;
  imageUrl: string | null;
  error: string | null;
  message: string | null;
  size: string;
  counter: string;
  manualSave: boolean;
  inactive: boolean;
  previous?: () => void;
  next?: () => void;
  onClose: () => void;
  onShare: () => void;
  onSave: () => void;
  onDelete: (trigger: HTMLElement) => void;
}

function LocationDetails({ photo }: { photo: PhotoMetadata }) {
  if (photo.omitLocation) return null;
  if (!photo.position) {
    return <><dt>Координаты</dt><dd>Геопозиция недоступна</dd></>;
  }
  const address = photo.addressStatus === 'resolved' && photo.address;
  return (
    <>
      <dt>Координаты</dt>
      <dd>{formatCoordinates(photo.position)}</dd>
      <dt>Адрес</dt>
      <dd>
        {address ? `≈ ${address.displayText}` : photo.addressStatus === 'unavailable'
          ? 'Адрес недоступен' : 'Определение адреса было выключено'}
      </dd>
      {address && (
        <>
          <dt>Источник</dt>
          <dd className={styles.sources}>
            {address.datasourceName === 'DaData' ? (
              <a href="https://dadata.ru/product/geolocate/" target="_blank" rel="noopener noreferrer">DaData</a>
            ) : (
              <>
                <a href={ATTRIBUTION.OSM_URL} target="_blank" rel="noopener noreferrer">{ATTRIBUTION.OSM_TEXT}</a>
                <a href={ATTRIBUTION.GEOAPIFY_URL} target="_blank" rel="noopener noreferrer">{ATTRIBUTION.GEOAPIFY_TEXT}</a>
              </>
            )}
          </dd>
        </>
      )}
    </>
  );
}

export function PhotoViewer({
  photo, imageUrl, error, message, size, counter, manualSave, inactive,
  previous, next, onClose, onShare, onSave, onDelete,
}: PhotoViewerProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const infoRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const detailsId = useId();
  const instructionsId = useId();
  const [info, setInfo] = useState(false);
  const [hidden, setHidden] = useState(false);

  function togglePanels() {
    setHidden((wasHidden) => !wasHidden);
    setInfo(false);
  }

  const { stage, view, zoom, pan, events } = usePhotoGestures(
    photo, togglePanels, () => previous?.(), () => next?.(),
  );

  useLayoutEffect(() => {
    if (inactive) return;
    if (hidden) stage.current?.focus();
    else if (!dialogRef.current?.contains(document.activeElement)
      || document.activeElement?.matches(':disabled')) closeRef.current?.focus();
  }, [inactive, hidden, photo.id, stage]);

  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    if (inactive || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Tab') {
      const nodes = event.currentTarget.querySelectorAll<HTMLElement>(
        'button:enabled, a[href], input:enabled, [tabindex="0"]',
      );
      const first = nodes[0], last = nodes[nodes.length - 1];
      if (event.target === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
      return;
    }
    if (event.key === 'Escape') {
      if (hidden) togglePanels();
      else if (info) {
        setInfo(false);
        infoRef.current?.focus();
      }
      else onClose();
    } else if (event.target instanceof HTMLInputElement) {
      return;
    } else if (event.key === 'ArrowLeft') {
      if (view.scale > 1) pan(48, 0);
      else previous?.();
    } else if (event.key === 'ArrowRight') {
      if (view.scale > 1) pan(-48, 0);
      else next?.();
    } else if (view.scale > 1 && event.key === 'ArrowUp') pan(0, 48);
    else if (view.scale > 1 && event.key === 'ArrowDown') pan(0, -48);
    else if (event.key === '+' || event.key === '=') zoom(view.scale + 0.5);
    else if (event.key === '-') zoom(view.scale - 0.5);
    else if (event.key === '0') zoom(1);
    else if (event.target === stage.current && (event.key === ' ' || event.key === 'Enter')) togglePanels();
    else return;
    event.preventDefault();
  }

  const clock = photo.timestamp.formattedStampTime.split(/\s+/)[1];
  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      inert={inactive}
      className={styles.viewerBackdrop}
      onKeyDown={handleKey}
    >
      <div className={hidden ? 'sr-only' : styles.viewerTopBar}>
        {!hidden && (
          <button ref={closeRef} type="button" onClick={onClose} aria-label="Закрыть">
            <Icon name="close" />
          </button>
        )}
        <div id={titleId} className={styles.viewerTitle} aria-live="polite">
          <strong>{formatLocalDateHeader(photo.localDateKey)}</strong>
          <span>{clock} · <span>{counter}</span></span>
        </div>
        {!hidden && (previous || next) && (
          <div className={styles.viewerArrows}>
            <button type="button" aria-label="Предыдущий" disabled={!previous} onClick={previous}>
              <Icon name="back" />
            </button>
            <button type="button" aria-label="Следующий" disabled={!next} onClick={next}>
              <Icon name="arrow" />
            </button>
          </div>
        )}
      </div>
      <p className="sr-only" id={instructionsId}>
        Касание или пробел скрывает и возвращает панели. Двойное касание меняет масштаб.
        Клавиши плюс и минус меняют масштаб, ноль сбрасывает. Стрелки перемещают
        увеличенное фото, при обычном масштабе листают снимки.
      </p>
      <div
        ref={stage}
        role="group"
        aria-label={hidden ? 'Показать панели' : 'Скрыть панели'}
        aria-describedby={instructionsId}
        tabIndex={0}
        className={styles.viewerStage}
        {...events}
      >
        {error ? <div className={styles.bannerError} role="alert">{error}</div>
          : imageUrl ? (
            <img
              src={imageUrl}
              alt={`Снимок ${photo.fileName}`}
              draggable={false}
              className={styles.viewerImg}
              style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
            />
          ) : <p className={styles.emptyText}>Загрузка изображения…</p>}
      </div>
      {!hidden && (
        <>
          {info && (
            <div className={styles.viewerDetails} id={detailsId}>
              <dl className={styles.detailList}>
                <dt>Время съёмки</dt>
                <dd>{photo.timestamp.formattedStampTime}</dd>
                <dt>Файл</dt>
                <dd>{photo.fileName} ({size}, {photo.width}×{photo.height})</dd>
                <LocationDetails photo={photo} />
              </dl>
              <label className={styles.zoomSlider}>
                Масштаб
                <input type="range" min="1" max="5" step="0.1" value={view.scale}
                  aria-label="Масштаб изображения"
                  onChange={(event) => zoom(event.target.valueAsNumber)} />
                {Math.round(view.scale * 100)}%
              </label>
            </div>
          )}
          {message && <div className={styles.viewerMessage} role="status">{message}</div>}
          <div className={styles.viewerActions}>
            <button type="button" aria-label="Поделиться / Сохранить" disabled={!imageUrl} onClick={onShare}>
              <Icon name="share" />Поделиться
            </button>
            <button type="button" disabled={!imageUrl} onClick={onSave}>
              <Icon name="download" />{manualSave ? 'Сохранить' : 'Скачать'}
            </button>
            <button ref={infoRef} type="button" aria-label="Информация" aria-expanded={info}
              aria-controls={info ? detailsId : undefined} onClick={() => setInfo(!info)}>
              <Icon name="info" />Инфо
            </button>
            <button type="button" className={styles.viewerDelete} onClick={event => onDelete(event.currentTarget)}>
              <Icon name="trash" />Удалить
            </button>
          </div>
        </>
      )}
    </div>
  );
}
