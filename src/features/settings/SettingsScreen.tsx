import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { CAPTURE_CONFIG, DB_VERSION } from '../../config/constants';
import {
  buildSelectionKey,
  exportSingleFallback,
  isPreparedExportMatching,
  prepareExport,
  sharePreparedFiles,
  validateExportBatch,
} from '../../platform/export';
import {
  getStorageEstimate,
  requestPersistentStorage,
} from '../../platform/storage-info';
import type { GeoProofDB } from '../../storage/db';
import type {
  EnvironmentInfo,
  HistoryStats,
  PhotoMetadata,
  PreparedExport,
  StorageEstimateInfo,
  SwUpdateState,
} from '../../types/geoproof';
import { Icon } from '../../app/Icon';
import styles from './SettingsScreen.module.css';

export interface SettingsScreenProps {
  db: GeoProofDB;
  env: EnvironmentInfo;
  dbUnavailable: boolean;
  addressEnabled: boolean;
  onLock?: () => void;
  onChangePin?: () => void;
  previewEnabled?: boolean;
  onTogglePreview?: (enabled: boolean) => void;
  isDaDataReady: boolean;
  swState: SwUpdateState;
  galleryRevision: number;
  addressSaveError?: string | null;
  onRetrySaveAddress?: () => void;
  onToggleAddress: (enabled: boolean) => void;
  onPromptInstall: () => void;
  onRequestUpdate: () => void;
  onRepairOfflineCache?: () => void;
  onOpenManualIosSave: (blob: Blob, fileName: string) => void;
}

interface FallbackBatchItem {
  photoId: string;
  file: File;
}

interface FallbackBatchState {
  selectionKey: string;
  items: FallbackBatchItem[];
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 Б';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} Б`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb.toFixed(kb >= 100 ? 0 : 1)} КБ`;
  }
  const mb = kb / 1024;
  if (mb < 1024) {
    return `${mb.toFixed(mb >= 100 ? 0 : 1)} МБ`;
  }
  const gb = mb / 1024;
  return `${gb.toFixed(2)} ГБ`;
}

export function SettingsScreen({
  db,
  env,
  dbUnavailable,
  addressEnabled,
  onLock, onChangePin, previewEnabled = false, onTogglePreview,
  isDaDataReady,
  swState,
  galleryRevision,
  addressSaveError,
  onRetrySaveAddress,
  onToggleAddress,
  onPromptInstall,
  onRequestUpdate,
  onRepairOfflineCache,
  onOpenManualIosSave,
}: SettingsScreenProps) {
  const addressSwitchId = useId();

  const [historyStats, setHistoryStats] = useState<HistoryStats | null>(null);
  const [storageEstimate, setStorageEstimate] = useState<StorageEstimateInfo | null>(null);
  const [isRequestingPersist, setIsRequestingPersist] = useState(false);
  const [persistFeedback, setPersistFeedback] = useState<string | null>(null);

  const [photos, setPhotos] = useState<PhotoMetadata[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [preparedBatch, setPreparedBatch] = useState<PreparedExport | null>(null);
  const [isPreparingBatch, setIsPreparingBatch] = useState(false);
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  const [fallbackBatch, setFallbackBatch] = useState<FallbackBatchState | null>(null);

  const prepVersionRef = useRef(0);
  const inFlightPrepKeyRef = useRef<string | null>(null);
  const selectedIdsKeyRef = useRef('');
  const unmountedRef = useRef(false);
  const photosRef = useRef<PhotoMetadata[]>(photos);
  photosRef.current = photos;
  const selectedIdsRef = useRef<Set<string>>(selectedIds);
  selectedIdsRef.current = selectedIds;

  const invalidateBatchPreparation = useCallback(
    (options?: { keepMessage?: boolean }) => {
      prepVersionRef.current += 1;
      inFlightPrepKeyRef.current = null;
      setIsPreparingBatch(false);
      setPreparedBatch(null);
      setFallbackBatch(null);
      if (!options?.keepMessage) {
        setExportMessage(null);
      }
    },
    [],
  );

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      prepVersionRef.current += 1;
      inFlightPrepKeyRef.current = null;
    };
  }, []);

  const refreshStorageInfo = useCallback(async () => {
    const estimate = await getStorageEstimate();
    setStorageEstimate(estimate);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const estimate = await getStorageEstimate();
      if (!cancelled) {
        setStorageEstimate(estimate);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [galleryRevision]);

  useEffect(() => {
    invalidateBatchPreparation();

    if (dbUnavailable) {
      photosRef.current = [];
      selectedIdsRef.current = new Set();
      selectedIdsKeyRef.current = '';
      setHistoryStats(null);
      setPhotos([]);
      setSelectedIds(new Set());
      return;
    }

    let cancelled = false;
    void (async () => {
      try {
        const [stats, allMeta] = await Promise.all([
          db.getHistoryStats(),
          db.getAllPhotoMetadata(),
        ]);
        if (cancelled || unmountedRef.current) {
          return;
        }
        const validIds = new Set(allMeta.map((m) => m.id));
        const nextSelected = new Set<string>();
        for (const id of selectedIdsRef.current) {
          if (validIds.has(id)) {
            nextSelected.add(id);
          }
        }
        photosRef.current = allMeta;
        selectedIdsRef.current = nextSelected;
        selectedIdsKeyRef.current = buildSelectionKey(
          allMeta.filter((m) => nextSelected.has(m.id)).map((m) => m.id),
        );
        invalidateBatchPreparation();
        setHistoryStats(stats);
        setPhotos(allMeta);
        setSelectedIds(nextSelected);
      } catch {
        if (!cancelled && !unmountedRef.current) {
          photosRef.current = [];
          selectedIdsRef.current = new Set();
          selectedIdsKeyRef.current = '';
          invalidateBatchPreparation();
          setHistoryStats(null);
          setPhotos([]);
          setSelectedIds(new Set());
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [db, dbUnavailable, galleryRevision, invalidateBatchPreparation]);

  const handleRequestPersist = async () => {
    if (isRequestingPersist) {
      return;
    }
    setIsRequestingPersist(true);
    setPersistFeedback(null);
    try {
      const result = await requestPersistentStorage();
      await refreshStorageInfo();
      if (result === true) {
        setPersistFeedback('Защита локального хранилища от автоматической очистки включена.');
      } else if (result === false) {
        setPersistFeedback(
          'Браузер пока не выдал защиту хранилища. Установка GeoProof на экран «Домой» обычно повышает шансы.',
        );
      } else {
        setPersistFeedback('Запрос защиты хранилища не поддерживается в этом браузере.');
      }
    } finally {
      setIsRequestingPersist(false);
    }
  };

  const selectedPhotos = useMemo(
    () => photos.filter((item) => selectedIds.has(item.id)),
    [photos, selectedIds],
  );

  const currentSelectedIds = useMemo(
    () => selectedPhotos.map((item) => item.id),
    [selectedPhotos],
  );

  const currentSelectionKey = useMemo(
    () => buildSelectionKey(currentSelectedIds),
    [currentSelectedIds],
  );

  selectedIdsKeyRef.current = currentSelectionKey;

  const hasValidPreparedBatch = useMemo(
    () => isPreparedExportMatching(preparedBatch, currentSelectedIds),
    [preparedBatch, currentSelectedIds],
  );

  const batchValidation = useMemo(
    () => validateExportBatch(selectedPhotos),
    [selectedPhotos],
  );

  const togglePhotoSelection = (id: string) => {
    const next = new Set(selectedIdsRef.current);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    selectedIdsRef.current = next;
    selectedIdsKeyRef.current = buildSelectionKey(
      photosRef.current.filter((item) => next.has(item.id)).map((item) => item.id),
    );
    setSelectedIds(next);
    invalidateBatchPreparation();
  };

  const clearSelection = () => {
    const emptySet = new Set<string>();
    selectedIdsRef.current = emptySet;
    selectedIdsKeyRef.current = '';
    setSelectedIds(emptySet);
    invalidateBatchPreparation();
  };

  const handlePrepareBatch = async () => {
    const targetPhotos = photosRef.current.filter((item) =>
      selectedIdsRef.current.has(item.id),
    );
    const targetIds = targetPhotos.map((item) => item.id);
    const targetKey = buildSelectionKey(targetIds);
    const validation = validateExportBatch(targetPhotos);

    if (!validation.ok) {
      return;
    }
    if (isPreparingBatch && inFlightPrepKeyRef.current === targetKey) {
      return;
    }

    const myVersion = ++prepVersionRef.current;
    inFlightPrepKeyRef.current = targetKey;
    setIsPreparingBatch(true);
    setPreparedBatch(null);
    setFallbackBatch(null);
    setExportMessage(null);

    const isStale = (): boolean =>
      unmountedRef.current ||
      prepVersionRef.current !== myVersion ||
      selectedIdsKeyRef.current !== targetKey;

    try {
      const entries: Array<{ id: string; blob: Blob; fileName: string }> = [];
      for (const item of targetPhotos) {
        if (isStale()) {
          return;
        }
        const blob = await db.getImageBlob(item.id);
        if (isStale()) {
          return;
        }
        if (!blob) {
          setExportMessage(
            'Один из выбранных снимков больше недоступен. Обновите выбор и повторите подготовку.',
          );
          setPreparedBatch(null);
          setFallbackBatch(null);
          return;
        }
        entries.push({ id: item.id, blob, fileName: item.fileName });
      }

      if (isStale()) {
        return;
      }

      const prepared = prepareExport(entries);
      if (!isPreparedExportMatching(prepared, targetIds) || isStale()) {
        return;
      }

      setPreparedBatch(prepared);
      if (!prepared.canShareFiles && prepared.files.length > 1) {
        setFallbackBatch({
          selectionKey: targetKey,
          items: prepared.files.map((file, index) => ({
            photoId: prepared.photoIds[index],
            file,
          })),
        });
        setExportMessage(
          'Отправка нескольких файлов сразу не поддерживается в этом браузере. Сохраните файлы по одному ниже.',
        );
      } else {
        setExportMessage(
          `Подготовлено файлов: ${prepared.files.length} (${formatBytes(prepared.totalBytes)}). Нажмите «Поделиться / Сохранить».`,
        );
      }
    } catch {
      if (isStale()) {
        return;
      }
      setExportMessage('Ошибка при подготовке пакета экспорта.');
      setPreparedBatch(null);
      setFallbackBatch(null);
    } finally {
      if (!unmountedRef.current && prepVersionRef.current === myVersion) {
        inFlightPrepKeyRef.current = null;
        setIsPreparingBatch(false);
      }
    }
  };

  const handleShareBatch = () => {
    const liveSelectedIds = photosRef.current
      .filter((item) => selectedIdsRef.current.has(item.id))
      .map((item) => item.id);

    if (!isPreparedExportMatching(preparedBatch, liveSelectedIds) || !preparedBatch) {
      invalidateBatchPreparation({ keepMessage: true });
      setExportMessage('Выбор снимков изменился. Подготовьте пакет заново.');
      return;
    }

    const prepared = preparedBatch;
    // Вызываем sharePreparedFiles напрямую из обработчика клика без предшествующего await.
    void sharePreparedFiles(prepared, env).then((outcome) => {
      if (unmountedRef.current) {
        return;
      }
      switch (outcome.status) {
        case 'shared':
          setExportMessage(
            'Системное меню закрыто. Проверьте результат в выбранном приложении; локальные копии остаются в GeoProof.',
          );
          break;
        case 'cancelled':
          if (selectedIdsKeyRef.current === prepared.selectionKey) {
            setExportMessage(null);
          }
          break;
        case 'downloaded':
          setExportMessage(
            'Загрузка файла запущена. Локальная копия остаётся в GeoProof.',
          );
          break;
        case 'manual-ios':
          onOpenManualIosSave(outcome.blob, outcome.fileName);
          break;
        case 'fallback-per-file':
          if (selectedIdsKeyRef.current !== prepared.selectionKey) {
            return;
          }
          setFallbackBatch({
            selectionKey: prepared.selectionKey,
            items: prepared.files.map((file, index) => ({
              photoId: prepared.photoIds[index],
              file,
            })),
          });
          setExportMessage(outcome.reason);
          break;
        case 'error':
          setExportMessage(outcome.message);
          break;
      }
    });
  };

  const handleSingleFallback = (entry: FallbackBatchItem) => {
    if (
      !fallbackBatch ||
      fallbackBatch.selectionKey !== selectedIdsKeyRef.current ||
      !selectedIdsRef.current.has(entry.photoId)
    ) {
      invalidateBatchPreparation({ keepMessage: true });
      setExportMessage('Выбор снимков изменился. Подготовьте пакет заново.');
      return;
    }
    const outcome = exportSingleFallback(entry.file, entry.file.name, env);
    if (outcome.status === 'manual-ios') {
      onOpenManualIosSave(outcome.blob, outcome.fileName);
    } else if (outcome.status === 'downloaded') {
      setExportMessage(
        `Загрузка ${entry.file.name} запущена. Локальная копия остаётся в GeoProof.`,
      );
    } else if (outcome.status === 'error') {
      setExportMessage(outcome.message);
    }
  };

  const batchLimitWarning = useMemo(() => {
    if (selectedPhotos.length === 0 || batchValidation.ok) {
      return null;
    }
    if (batchValidation.reason === 'too-many-files') {
      return `Выбрано ${batchValidation.count} снимков (лимит ${CAPTURE_CONFIG.EXPORT_MAX_BATCH_FILES} файлов за раз). Уменьшите выбор или сохраняйте снимки поштучно.`;
    }
    if (batchValidation.reason === 'too-large') {
      return `Выбранный объём ${formatBytes(batchValidation.totalBytes)} превышает лимит ${formatBytes(CAPTURE_CONFIG.EXPORT_MAX_BATCH_BYTES)}. Уменьшите выбор или выгрузите поштучно.`;
    }
    return null;
  }, [batchValidation, selectedPhotos.length]);

  const persistedStatusLabel = useMemo(() => {
    if (!storageEstimate) {
      return 'Проверяется…';
    }
    if (storageEstimate.persisted === true) {
      return 'Включена';
    }
    if (storageEstimate.persisted === false) {
      return 'Не включена';
    }
    return 'Недоступно в этом браузере';
  }, [storageEstimate]);

  const effectiveAddressChecked = isDaDataReady && addressEnabled;

  const offlineStatus =
    swState.offlineStatus ?? (swState.offlineReady ? 'ready' : 'pending');

  const offlineStatusLabel = useMemo(() => {
    switch (offlineStatus) {
      case 'ready':
        return 'Готово к автономному запуску';
      case 'incomplete':
        return 'Офлайн-кеш неполный — автономный запуск не гарантирован';
      case 'error':
        return 'Ошибка регистрации сервис-воркера — автономный запуск недоступен';
      case 'unsupported':
        return 'Сервис-воркер не поддерживается в этом браузере';
      case 'checking':
      case 'pending':
      default:
        return 'Ожидает активации сервис-воркера';
    }
  }, [offlineStatus]);

  return (
    <section className={styles.screen} aria-label="Настройки приложения">
      <h1 className={styles.heading}>Настройки</h1>

      {/* 1. Определение адреса */}
      <div className={styles.card}>
        <h2 className={styles.cardTitle}><Icon name="pin" size={19} />Определение адреса</h2>

        <label
          htmlFor={addressSwitchId}
          className={`${styles.toggleRow} ${!isDaDataReady ? styles.toggleRowDisabled : ''}`}
        >
          <span className={styles.toggleLabel}>Определять адрес</span>
          <span className={styles.checkboxWrap}>
            <input
              id={addressSwitchId}
              type="checkbox"
              data-switch=""
              checked={effectiveAddressChecked}
              disabled={!isDaDataReady}
              onChange={(event) => onToggleAddress(event.target.checked)}
            />
          </span>
        </label>

        {!isDaDataReady ? (
          <p className={styles.text} role="status">
            Сервис DaData недоступен. Координаты и точность работают без него.
          </p>
        ) : null}

        {addressSaveError ? (
          <div className={styles.errorBox} role="alert">
            <span>{addressSaveError}</span>
            {onRetrySaveAddress ? (
              <div className={styles.actionsRow}>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={onRetrySaveAddress}
                >
                  Повторить сохранение настройки
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {isDaDataReady && (
          <>
            <p className={styles.text}>
              После спуска сервер GeoProof передаст координаты в DaData для поиска ближайшего адреса в России.
              Фото останется на устройстве.
            </p>
            {effectiveAddressChecked && (
              <>
                <label className={styles.toggleRow}>
                  <span className={styles.toggleLabel}>Адрес до съёмки</span>
                  <input type="checkbox" role="switch" data-switch=""
                    checked={previewEnabled} onChange={e => onTogglePreview?.(e.target.checked)} />
                </label>
                <p className={styles.text}>
                  В этой сессии координаты поступят на сервер GeoProof и в DaData ещё до спуска
                  при открытии камеры и перемещении.
                </p>
              </>
            )}
          </>
        )}
        <div className={styles.linksRow}>
          <a href="https://dadata.ru/product/geolocate/" target="_blank" rel="noopener noreferrer">
            Обратный геокодер DaData
          </a>
        </div>
      </div>

      {onLock && onChangePin && (
        <div className={styles.card}>
          <h2 className={styles.cardTitle}><Icon name="lock" size={19} />Блокировка</h2>
          <p className={styles.text}>PIN-код для этого браузера. Блокировка через 5 минут в фоне. Файлы в хранилище не зашифрованы.</p>
          <div className={styles.actionsRow}>
            <button type="button" className={styles.secondaryBtn} onClick={onChangePin}>Изменить PIN</button>
            <button type="button" className={styles.secondaryBtn} onClick={onLock}>Заблокировать</button>
          </div>
        </div>
      )}

      {/* 2. Локальное хранилище и история */}
      <div className={styles.card}>
        <h2 className={styles.cardTitle}><Icon name="lock" size={19} />Локальное хранилище и история</h2>

        {dbUnavailable ? (
          <div className={styles.errorBox} role="alert">
            История недоступна. Сохраняйте каждый снимок отдельно.
          </div>
        ) : null}

        <dl className={styles.statsList}>
          <dt className={styles.statsTerm}>Снимков в истории</dt>
          <dd className={styles.statsValue}>
            {dbUnavailable
              ? 'Недоступно'
              : historyStats
                ? `${historyStats.count}`
                : 'Загрузка…'}
          </dd>

          <dt className={styles.statsTerm}>Размер истории GeoProof</dt>
          <dd className={styles.statsValue}>
            {dbUnavailable
              ? 'Недоступно'
              : historyStats
                ? formatBytes(historyStats.totalBytes)
                : 'Загрузка…'}
          </dd>

          <dt className={styles.statsTerm}>Занято сайтом, примерно</dt>
          <dd className={styles.statsValue}>
            {storageEstimate?.supported && storageEstimate.usageBytes !== null
              ? formatBytes(storageEstimate.usageBytes)
              : 'Оценка недоступна'}
          </dd>

          <dt className={styles.statsTerm}>Примерно свободно</dt>
          <dd className={styles.statsValue}>
            {storageEstimate?.supported && storageEstimate.availableBytes !== null
              ? formatBytes(storageEstimate.availableBytes)
              : 'Оценка недоступна'}
          </dd>

          <dt className={styles.statsTerm}>Защита хранилища</dt>
          <dd className={styles.statsValue}>{persistedStatusLabel}</dd>
        </dl>

        {storageEstimate?.persistSupported && storageEstimate.persisted !== true ? (
          <div className={styles.actionsRow}>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={isRequestingPersist}
              onClick={() => {
                void handleRequestPersist();
              }}
            >
              {isRequestingPersist
                ? 'Запрос…'
                : 'Запросить защиту хранилища'}
            </button>
          </div>
        ) : null}

        {persistFeedback ? (
          <div className={styles.infoBox} role="status">
            {persistFeedback}
          </div>
        ) : null}

        <div className={styles.warningBox}>
          Очистка данных сайта, удаление приложения или нехватка памяти на устройстве
          могут привести к потере локальной истории. Регулярно выгружайте важные снимки в
          системные «Фото» или внешнее хранилище.
        </div>
      </div>

      {/* 3. Выгрузка выбранных снимков */}
      <div className={styles.card}>
        <h2 className={styles.cardTitle}><Icon name="share" size={19} />Выгрузка выбранных снимков</h2>

        {dbUnavailable ? (
          <p className={styles.text}>Локальная база недоступна для пакетной выгрузки.</p>
        ) : photos.length === 0 ? (
          <p className={styles.text}>В истории пока нет снимков для выгрузки.</p>
        ) : (
          <>
            <p className={styles.text}>
              Выбрано: <strong>{selectedPhotos.length}</strong> (
              {formatBytes(batchValidation.totalBytes)}). Лимит одного пакета:{' '}
              {CAPTURE_CONFIG.EXPORT_MAX_BATCH_FILES} файлов и{' '}
              {formatBytes(CAPTURE_CONFIG.EXPORT_MAX_BATCH_BYTES)}.
            </p>

            {batchLimitWarning ? (
              <div className={styles.warningBox} role="alert">
                {batchLimitWarning}
              </div>
            ) : null}

            <ul className={styles.exportList} aria-label="Список снимков для выгрузки">
              {photos.map((photo) => {
                const checked = selectedIds.has(photo.id);
                return (
                  <li key={photo.id} className={styles.exportItem}>
                    <label className={styles.exportLabel}>
                      <span className={styles.checkboxWrap}>
                        <input
                          type="checkbox"
                          className={styles.checkboxInput}
                          checked={checked}
                          onChange={() => togglePhotoSelection(photo.id)}
                        />
                      </span>
                      <span className={styles.exportItemInfo}>
                        <span className={styles.exportItemName}>{photo.fileName}</span>
                        <span className={styles.exportItemMeta}>
                          {photo.timestamp.formattedStampTime} ·{' '}
                          {formatBytes(photo.sizeBytes)}
                        </span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>

            <div className={styles.actionsRow}>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={!batchValidation.ok || isPreparingBatch}
                onClick={() => {
                  void handlePrepareBatch();
                }}
              >
                {isPreparingBatch
                  ? 'Подготовка…'
                  : `Подготовить пакет (${selectedPhotos.length})`}
              </button>

              {hasValidPreparedBatch &&
              preparedBatch &&
              (preparedBatch.canShareFiles || preparedBatch.files.length === 1) ? (
                <button
                  type="button"
                  className={styles.primaryBtn}
                  onClick={handleShareBatch}
                >
                  Поделиться / Сохранить
                </button>
              ) : null}

              {selectedPhotos.length > 0 ? (
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={clearSelection}
                >
                  Снять выбор
                </button>
              ) : null}
            </div>

            {exportMessage ? (
              <div className={styles.infoBox} role="status">
                {exportMessage}
              </div>
            ) : null}

            {fallbackBatch &&
            fallbackBatch.selectionKey === currentSelectionKey &&
            fallbackBatch.items.length > 0 ? (
              <div className={styles.fallbackList}>
                <p className={styles.text}>Поштучное сохранение:</p>
                {fallbackBatch.items.map((entry) => (
                  <div key={entry.photoId} className={styles.fallbackRow}>
                    <span className={styles.exportItemName}>{entry.file.name}</span>
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      onClick={() => handleSingleFallback(entry)}
                    >
                      Сохранить
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
          </>
        )}
      </div>

      {/* 4. Установка приложения (скрывается в standalone) */}
      {!env.isStandalone ? (
        <div className={styles.card}>
          <h2 className={styles.cardTitle}><Icon name="add" size={19} />Установка приложения</h2>

          {env.isInAppBrowser ? (
            <div className={styles.warningBox} role="alert">
              Вы открыли GeoProof во встроенном браузере
              {env.inAppBrowserName ? ` (${env.inAppBrowserName})` : ''}. Откройте эту
              ссылку в обычном Chrome (Android) или Safari (iPhone) для полноценной работы
              камеры, локального хранилища и установки на экран «Домой».
            </div>
          ) : null}

          {swState.canPromptInstall ? (
            <div className={styles.actionsRow}>
              <button
                type="button"
                className={styles.primaryBtn}
                onClick={onPromptInstall}
              >
                Установить GeoProof
              </button>
            </div>
          ) : null}

          <div className={styles.guideBlock}>
            <h3 className={styles.guideTitle}>Chrome на Android</h3>
            <ol className={styles.guideSteps}>
              <li>Нажмите меню ⋮ в правом верхнем углу браузера.</li>
              <li>
                Выберите «Установить и создать ярлык» (Install and create shortcut) →
                «Установить» (Install).
              </li>
            </ol>
            <p className={styles.text}>
              Обратите внимание: отдельный пункт «Создать ярлык» (Create shortcut) может
              открывать обычную вкладку вместо установленного приложения.
            </p>
          </div>

          <div className={styles.guideBlock}>
            <h3 className={styles.guideTitle}>Safari на iPhone</h3>
            <ol className={styles.guideSteps}>
              <li>Нажмите кнопку «Поделиться» на нижней панели Safari.</li>
              <li>Выберите «На экран Домой» (Add to Home Screen).</li>
              <li>
                Включите переключатель «Открывать как веб-приложение» (если отображается) и
                нажмите «Добавить».
              </li>
            </ol>
            <p className={styles.text}>
              Важно для iPhone: история во вкладке Safari и история в приложении с иконки
              хранятся раздельно. Кроме того, Safari может автоматически очищать данные
              неактивной вкладки через 7 дней, поэтому рекомендуем открыть GeoProof с
              иконки до начала рабочей съёмки и выгрузить важные снимки заранее.
            </p>
          </div>
        </div>
      ) : null}

      {/* 5. Автономная работа и версия */}
      <div className={styles.card}>
        <h2 className={styles.cardTitle}><Icon name="info" size={19} />Автономная работа и версия</h2>

        <dl className={styles.statsList}>
          <dt className={styles.statsTerm}>Офлайн-оболочка</dt>
          <dd className={styles.statsValue}>{offlineStatusLabel}</dd>

          <dt className={styles.statsTerm}>Состояние сети</dt>
          <dd className={styles.statsValue}>
            {env.isOnline ? 'В сети' : 'Нет сети (офлайн)'}
          </dd>

          <dt className={styles.statsTerm}>Версия приложения</dt>
          <dd className={styles.statsValue}>
            {__APP_VERSION__} (сборка {__APP_BUILD__})
          </dd>

          <dt className={styles.statsTerm}>Схема локальной БД</dt>
          <dd className={styles.statsValue}>v{DB_VERSION}</dd>
        </dl>

        {offlineStatus === 'incomplete' ? (
          <>
            <div className={styles.warningBox} role="alert">
              {swState.offlineCacheWarning ??
                'Часть файлов оболочки отсутствует в офлайн-кеше. Сохранённые фотографии в GeoProof не затронуты — восстановите кеш при наличии сети.'}
            </div>
            <div className={styles.actionsRow}>
              <button
                type="button"
                className={styles.primaryBtn}
                disabled={!env.isOnline || Boolean(swState.isRepairingCache)}
                onClick={() => onRepairOfflineCache?.()}
              >
                {swState.isRepairingCache
                  ? 'Восстановление…'
                  : 'Восстановить офлайн-кеш'}
              </button>
            </div>
          </>
        ) : null}

        {offlineStatus === 'error' && swState.registerError ? (
          <div className={styles.errorBox} role="alert">
            {swState.registerError}
          </div>
        ) : null}

        {offlineStatus === 'ready' && swState.needRefresh ? (
          <div className={styles.infoBox} role="status">
            Доступна новая версия оболочки — текущая версия работает офлайн.
          </div>
        ) : null}

        {swState.needRefresh ? (
          <div className={styles.actionsRow}>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={swState.isUpdating}
              onClick={onRequestUpdate}
            >
              {swState.isUpdating ? 'Обновление…' : 'Обновить приложение'}
            </button>
          </div>
        ) : null}

        {swState.updateBlockedReason ? (
          <div className={styles.warningBox} role="status">
            {swState.updateBlockedReason}
          </div>
        ) : null}

        <p className={styles.disclaimer}>
          Время устройства и геопозиция сами по себе не гарантируют подлинность события.
        </p>
      </div>
    </section>
  );
}
