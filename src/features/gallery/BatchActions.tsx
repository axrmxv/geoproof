import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../app/Icon';
import {
  canShareFiles, exportSingleFallback, isPreparedExportMatching,
  prepareExport, sharePreparedFiles, validateExportBatch,
} from '../../platform/export';
import { batchLimitLabel, makePhotoArchive, splitExportBatches } from '../../platform/photo-archive';
import type { ExportOutcome, PhotoMetadata, PreparedExport } from '../../types/geoproof';
import type { GalleryScreenProps } from './GalleryScreen';
import styles from './BatchActions.module.css';

type Props = Pick<GalleryScreenProps, 'db' | 'env' | 'onOpenManualIosSave'> & {
  selected: PhotoMetadata[];
  onDelete: () => Promise<void>;
};

// При смене набора ID GalleryScreen размонтирует всю панель, включая открытый диалог.
export function BatchActions(props: Props) {
  const batches = useMemo(() => splitExportBatches(props.selected), [props.selected]);
  const [index, setIndex] = useState(0);
  return (
    <div className={styles.bar} role="group" aria-label="Действия с выбранными снимками">
      {batches.length > 1 && (
        <div className={styles.pager}>
          <button type="button" aria-label="Предыдущая часть" disabled={!index}
            onClick={() => setIndex(index - 1)}>‹</button>
          <div aria-live="polite">
            <strong>Часть {index + 1} из {batches.length} · {batches[index].length} фото</strong>
            <small>Экспорт по частям, {batchLimitLabel()}</small>
          </div>
          <button type="button" aria-label="Следующая часть" disabled={index === batches.length - 1}
            onClick={() => setIndex(index + 1)}>›</button>
        </div>
      )}
      <PartActions key={index} {...props} part={index + 1} photos={batches[index]} />
    </div>
  );
}

function PartActions({
  db, env, photos, selected, part, onDelete, onOpenManualIosSave,
}: Props & { photos: PhotoMetadata[]; part: number }) {
  const [prepared, setPrepared] = useState<PreparedExport | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [retry, setRetry] = useState(0);
  const [modal, setModal] = useState<'save' | 'delete' | null>(null);
  const [busy, setBusy] = useState(false);
  const [metadata, setMetadata] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const mounted = useRef(true);
  const ids = photos.map((photo) => photo.id);
  const valid = isPreparedExportMatching(prepared, ids);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function prepare() {
      if (!validateExportBatch(photos).ok) {
        setError('Файл превышает лимит. Откройте снимок для поштучной выгрузки.');
        return;
      }
      try {
        const entries = [];
        for (const photo of photos) {
          const blob = await db.getImageBlob(photo.id);
          if (cancelled) return;
          if (!blob?.size) throw new Error('Файл недоступен');
          entries.push({ blob, fileName: photo.fileName, id: photo.id });
        }
        if (!validateExportBatch(entries.map(({ blob }) => ({ sizeBytes: blob.size }))).ok) {
          throw new Error('Превышен размер пакета');
        }
        setPrepared(prepareExport(entries));
      } catch {
        if (!cancelled) setError('Не удалось подготовить снимки.');
      }
    }
    // Не читаем целиком промежуточные наборы при быстром выборе нескольких карточек.
    const timer = setTimeout(() => void prepare(), 120);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [db, photos, retry]);

  useEffect(() => {
    if (!modal) return;
    const element = dialog.current!;
    if (element.showModal) element.showModal();
    else element.open = true;
    return () => element.close?.();
  }, [modal]);

  function present(outcome: ExportOutcome) {
    if (!mounted.current) return;
    setBusy(false);
    setModal(null);
    switch (outcome.status) {
      case 'shared': setNote('Системное меню закрыто. Проверьте сохранение в выбранном приложении.'); break;
      case 'downloaded': setNote('Скачивание запущено.'); break;
      case 'cancelled': setNote(''); break;
      case 'manual-ios': onOpenManualIosSave(outcome.blob, outcome.fileName); break;
      case 'error': setNote(outcome.message); break;
      case 'fallback-per-file': setNote(outcome.reason); setModal('save'); break;
    }
  }

  function share() {
    if (!valid || !prepared || busy) return;
    if (!prepared.canShareFiles) {
      setNote('Системная отправка недоступна. Скачайте ZIP или сохраните снимки по одному.');
      setModal('save');
      return;
    }
    setBusy(true);
    void sharePreparedFiles(prepared, env).then(present);
  }

  async function confirmDelete() {
    if (busy) return;
    setBusy(true);
    try {
      await onDelete();
    } catch {
      setModal(null);
      setNote('Не удалось удалить снимки. Повторите попытку.');
      setBusy(false);
    }
  }

  return (
    <>
      <div role="status" className={styles.status}>
        {error || note || (!valid ? 'Готовим снимки…' : '')}
        {error && validateExportBatch(photos).ok && (
          <button type="button" onClick={() => { setError(''); setRetry(retry + 1); }}>Повторить</button>
        )}
      </div>
      <div className={styles.actions}>
        <button type="button" disabled={!valid || busy} onClick={share}>
          <Icon name="share" />Поделиться
        </button>
        <button type="button" disabled={!valid || busy} onClick={() => { setNote(''); setModal('save'); }}>
          <Icon name="download" />Сохранить
        </button>
        <button type="button" className={styles.destructive} disabled={busy}
          onClick={() => setModal('delete')}>
          <Icon name="trash" />Удалить ({selected.length})
        </button>
      </div>
      {modal && (
        <dialog ref={dialog} className={styles.dialog}
          aria-label={modal === 'delete' ? 'Удаление выбранных снимков' : 'Сохранение снимков'}
          onCancel={(event) => {
            if (busy) event.preventDefault();
            else setModal(null);
          }}>
          <header>
            <strong>{modal === 'delete' ? 'Удалить снимки?' : 'Сохранение'}</strong>
            <button type="button" disabled={busy} onClick={() => setModal(null)}>Отмена</button>
          </header>
          {modal === 'delete' ? (
            <>
              <p>Из GeoProof будут удалены все выбранные снимки ({selected.length}), включая все части.
                Ранее выгруженные копии сохранятся.</p>
              <button type="button" className={styles.destructive} disabled={busy}
                onClick={() => void confirmDelete()}>Подтвердить удаление</button>
            </>
          ) : prepared && valid && (
            <>
              <p>{note || (photos.length === selected.length
                ? `Выбрано фото: ${photos.length}`
                : `Часть ${part} · ${photos.length} из ${selected.length} фото`)}</p>
              {prepared.canShareFiles && (
                <button type="button" disabled={busy} onClick={share}>Сохранить через системное меню</button>
              )}
              <label>
                Добавить metadata.json в ZIP
                <input type="checkbox" checked={metadata} data-switch="" role="switch"
                  onChange={(event) => setMetadata(event.target.checked)} />
              </label>
              <small>В JSON попадут дата, время и сохранённые координаты и адрес каждого снимка.</small>
              <ArchiveAction key={String(metadata)} photos={photos} batch={prepared} part={part}
                includeMetadata={metadata} env={env} present={present} />
              <div className={styles.individual}>
                <strong>Сохранить по одному</strong>
                {prepared.files.map((file, index) => (
                  <button type="button" key={ids[index]} disabled={busy}
                    onClick={() => present(exportSingleFallback(file, file.name, env))}>
                    <Icon name="download" size={18} />{file.name}
                  </button>
                ))}
              </div>
            </>
          )}
        </dialog>
      )}
    </>
  );
}

function ArchiveAction({
  photos, batch, includeMetadata, part, env, present,
}: Pick<Props, 'env'> & {
  photos: PhotoMetadata[];
  batch: PreparedExport;
  part: number;
  includeMetadata: boolean;
  present: (outcome: ExportOutcome) => void;
}) {
  const [archive, setArchive] = useState<File | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void makePhotoArchive(photos, batch, includeMetadata, part, controller.signal).then((file) => {
      if (!controller.signal.aborted) setArchive(file);
    }).catch(() => {
      if (!controller.signal.aborted) setError('Не удалось создать ZIP. Сохраните JPEG по одному.');
    });
    return () => controller.abort();
  }, [photos, batch, includeMetadata, part]);

  const standaloneIos = env.platform === 'ios' && env.isStandalone;
  if (error) return <p role="alert">{error}</p>;
  if (archive && standaloneIos && !canShareFiles([archive])) {
    return <p>Браузер не поддерживает передачу ZIP. Сохраните JPEG по одному.</p>;
  }
  function save() {
    if (!archive) return;
    if (standaloneIos) {
      void navigator.share({ files: [archive] }).then(
        () => present({ status: 'shared' }),
        (err) => present(err?.name === 'AbortError'
          ? { status: 'cancelled' }
          : { status: 'error', message: 'Не удалось передать ZIP.' }),
      );
    } else {
      present(exportSingleFallback(archive, archive.name, env));
    }
  }
  return (
    <button type="button" disabled={!archive} onClick={save}>
      <Icon name="download" size={20} />
      {archive ? (standaloneIos ? 'Передать ZIP' : 'Скачать ZIP') : 'Готовим ZIP…'}
    </button>
  );
}
