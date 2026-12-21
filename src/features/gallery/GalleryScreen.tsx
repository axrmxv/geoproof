import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type TouchEvent,
} from 'react';
import { formatCoordinates } from '../../capture/position';
import { formatLocalDateHeader } from '../../capture/time';
import { ATTRIBUTION, CAPTURE_CONFIG } from '../../config/constants';
import {
  exportSingleFallback,
  prepareExport,
  sharePreparedFiles,
  validateExportBatch,
} from '../../platform/export';
import type { GeoProofDB } from '../../storage/db';
import type {
  EnvironmentInfo,
  PhotoMetadata,
  PhotoPageCursor,
  PreparedExport,
} from '../../types/geoproof';
import styles from './GalleryScreen.module.css';

export interface GalleryScreenProps {
  db: GeoProofDB;
  env: EnvironmentInfo;
  dbUnavailable: boolean;
  initialSelectedPhotoId: string | null;
  galleryRevision: number;
  onClearInitialPhoto: () => void;
  onPhotoDeleted: (id: string) => Promise<void>;
  onOpenManualIosSave: (blob: Blob, fileName: string) => void;
  onNavigateToCamera: () => void;
}

type ZoomLevel = 1 | 2 | 3;

interface PhotoGroup {
  localDateKey: string;
  label: string;
  items: PhotoMetadata[];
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

function formatTimeShort(photo: PhotoMetadata): string {
  const hh = String(photo.timestamp.hours).padStart(2, '0');
  const mm = String(photo.timestamp.minutes).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function GalleryScreen({
  db,
  env,
  dbUnavailable,
  initialSelectedPhotoId,
  galleryRevision,
  onClearInitialPhoto,
  onPhotoDeleted,
  onOpenManualIosSave,
  onNavigateToCamera,
}: GalleryScreenProps) {
  const [photos, setPhotos] = useState<PhotoMetadata[]>([]);
  const [nextCursor, setNextCursor] = useState<PhotoPageCursor | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({});
  const thumbUrlsRef = useRef<Map<string, string>>(new Map());
  const loadGenRef = useRef(0);

  // Режим мультивыбора
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [preparedBatch, setPreparedBatch] = useState<PreparedExport | null>(null);
  const [isPreparingBatch, setIsPreparingBatch] = useState(false);
  const [batchMessage, setBatchMessage] = useState<string | null>(null);
  const [batchFallbackFiles, setBatchFallbackFiles] = useState<File[] | null>(null);

  // Полноэкранный просмотр
  const [activePhoto, setActivePhoto] = useState<PhotoMetadata | null>(null);
  const [viewerImageUrl, setViewerImageUrl] = useState<string | null>(null);
  const [viewerBlob, setViewerBlob] = useState<Blob | null>(null);
  const [viewerPrepared, setViewerPrepared] = useState<PreparedExport | null>(null);
  const [isViewerLoading, setIsViewerLoading] = useState(false);
  const [viewerError, setViewerError] = useState<string | null>(null);
  const [viewerMessage, setViewerMessage] = useState<string | null>(null);
  const [zoom, setZoom] = useState<ZoomLevel>(1);

  // Диалог подтверждения удаления
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  const viewerTriggerRef = useRef<HTMLElement | null>(null);
  const viewerCloseBtnRef = useRef<HTMLButtonElement | null>(null);
  const deleteTriggerRef = useRef<HTMLElement | null>(null);
  const deleteCancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  const viewerTitleId = useId();
  const deleteTitleId = useId();
  const deleteDescId = useId();

  const revokeAllThumbUrls = useCallback(() => {
    for (const url of thumbUrlsRef.current.values()) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Игнорируем ошибку освобождения уже отозванного URL.
      }
    }
    thumbUrlsRef.current.clear();
    setThumbUrls({});
  }, []);

  const loadThumbnailsForItems = useCallback(
    async (items: PhotoMetadata[], generation: number) => {
      for (const item of items) {
        if (loadGenRef.current !== generation) {
          return;
        }
        if (thumbUrlsRef.current.has(item.id)) {
          continue;
        }
        try {
          const blob = await db.getThumbnailBlob(item.id);
          if (loadGenRef.current !== generation) {
            return;
          }
          if (!blob) {
            continue;
          }
          const objectUrl = URL.createObjectURL(blob);
          if (loadGenRef.current !== generation) {
            try {
              URL.revokeObjectURL(objectUrl);
            } catch {
              // Игнорируем ошибку освобождения URL.
            }
            return;
          }
          thumbUrlsRef.current.set(item.id, objectUrl);
          setThumbUrls((prev) => ({ ...prev, [item.id]: objectUrl }));
        } catch {
          // Пропускаем отдельную миниатюру, чтобы не ломать сетку.
        }
      }
    },
    [db],
  );

  useEffect(() => {
    const urlsMap = thumbUrlsRef.current;
    return () => {
      loadGenRef.current += 1;
      for (const url of urlsMap.values()) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Игнорируем ошибку освобождения URL.
        }
      }
      urlsMap.clear();
    };
  }, []);

  // Первичная загрузка и обновление списка при galleryRevision
  useEffect(() => {
    if (dbUnavailable) {
      loadGenRef.current += 1;
      revokeAllThumbUrls();
      setPhotos([]);
      setNextCursor(null);
      setHasMore(false);
      setIsLoading(false);
      setLoadError(null);
      return;
    }

    const generation = ++loadGenRef.current;
    revokeAllThumbUrls();
    setIsLoading(true);
    setLoadError(null);
    setPreparedBatch(null);
    setBatchFallbackFiles(null);

    void (async () => {
      try {
        const page = await db.getPhotosPage(CAPTURE_CONFIG.GALLERY_PAGE_SIZE, null);
        if (loadGenRef.current !== generation) {
          return;
        }
        setPhotos(page.items);
        setNextCursor(page.nextCursor);
        setHasMore(page.hasMore);
        setIsLoading(false);
        void loadThumbnailsForItems(page.items, generation);
      } catch {
        if (loadGenRef.current !== generation) {
          return;
        }
        setLoadError('Не удалось загрузить список снимков из локального хранилища.');
        setIsLoading(false);
      }
    })();
  }, [db, dbUnavailable, galleryRevision, loadThumbnailsForItems, revokeAllThumbUrls]);

  // Открытие снимка по initialSelectedPhotoId (например, нажатие миниатюры с экрана Камеры)
  useEffect(() => {
    if (!initialSelectedPhotoId || dbUnavailable) {
      return;
    }
    let cancelled = false;
    const foundInList = photos.find((item) => item.id === initialSelectedPhotoId);
    if (foundInList) {
      setActivePhoto(foundInList);
      onClearInitialPhoto();
      return;
    }

    void (async () => {
      try {
        const metadata = await db.getPhotoMetadata(initialSelectedPhotoId);
        if (!cancelled && metadata) {
          setActivePhoto(metadata);
        }
      } finally {
        if (!cancelled) {
          onClearInitialPhoto();
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [db, dbUnavailable, initialSelectedPhotoId, onClearInitialPhoto, photos]);

  // Загрузка единственного полноразмерного JPEG при открытии полноэкранного просмотра
  useEffect(() => {
    if (!activePhoto) {
      setViewerImageUrl(null);
      setViewerBlob(null);
      setViewerPrepared(null);
      setViewerError(null);
      setViewerMessage(null);
      setIsViewerLoading(false);
      setZoom(1);
      return;
    }

    let cancelled = false;
    let createdUrl: string | null = null;
    setIsViewerLoading(true);
    setViewerImageUrl(null);
    setViewerError(null);
    setViewerMessage(null);
    setViewerPrepared(null);
    setViewerBlob(null);
    setZoom(1);

    void (async () => {
      try {
        const blob = await db.getImageBlob(activePhoto.id);
        if (cancelled) {
          return;
        }
        if (!blob) {
          setViewerError('Файл изображения не найден в локальном хранилище.');
          setIsViewerLoading(false);
          return;
        }
        createdUrl = URL.createObjectURL(blob);
        const prepared = prepareExport([{ blob, fileName: activePhoto.fileName }]);
        setViewerImageUrl(createdUrl);
        setViewerBlob(blob);
        setViewerPrepared(prepared);
        setIsViewerLoading(false);
      } catch {
        if (!cancelled) {
          setViewerError('Не удалось открыть полноразмерный JPEG.');
          setIsViewerLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      if (createdUrl) {
        try {
          URL.revokeObjectURL(createdUrl);
        } catch {
          // Игнорируем ошибку освобождения URL.
        }
      }
    };
  }, [activePhoto, db]);

  const handleLoadMore = useCallback(async () => {
    if (!hasMore || !nextCursor || isLoadingMore || dbUnavailable) {
      return;
    }
    const generation = loadGenRef.current;
    setIsLoadingMore(true);
    try {
      const page = await db.getPhotosPage(CAPTURE_CONFIG.GALLERY_PAGE_SIZE, nextCursor);
      if (loadGenRef.current !== generation) {
        return;
      }
      setPhotos((prev) => {
        const existingIds = new Set(prev.map((p) => p.id));
        const uniqueNext = page.items.filter((p) => !existingIds.has(p.id));
        return [...prev, ...uniqueNext];
      });
      setNextCursor(page.nextCursor);
      setHasMore(page.hasMore);
      void loadThumbnailsForItems(page.items, generation);
    } catch {
      if (loadGenRef.current === generation) {
        setLoadError('Не удалось догрузить следующие снимки.');
      }
    } finally {
      if (loadGenRef.current === generation) {
        setIsLoadingMore(false);
      }
    }
  }, [db, dbUnavailable, hasMore, isLoadingMore, loadThumbnailsForItems, nextCursor]);

  const groups = useMemo<PhotoGroup[]>(() => {
    const map = new Map<string, PhotoMetadata[]>();
    for (const item of photos) {
      const existing = map.get(item.localDateKey);
      if (existing) {
        existing.push(item);
      } else {
        map.set(item.localDateKey, [item]);
      }
    }
    const result: PhotoGroup[] = [];
    for (const [localDateKey, items] of map.entries()) {
      result.push({
        localDateKey,
        label: formatLocalDateHeader(localDateKey),
        items,
      });
    }
    return result;
  }, [photos]);

  const selectedPhotos = useMemo(
    () => photos.filter((photo) => selectedIds.has(photo.id)),
    [photos, selectedIds],
  );

  const batchValidation = useMemo(
    () => validateExportBatch(selectedPhotos),
    [selectedPhotos],
  );

  const toggleSelectionMode = () => {
    setSelectionMode((prev) => {
      const next = !prev;
      if (!next) {
        setSelectedIds(new Set());
        setPreparedBatch(null);
        setBatchFallbackFiles(null);
        setBatchMessage(null);
      }
      return next;
    });
  };

  const togglePhotoSelection = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
    // При смене выбора обязательно сбрасываем подготовленный пакет и резервный список.
    setPreparedBatch(null);
    setBatchFallbackFiles(null);
    setBatchMessage(null);
  };

  const handlePrepareBatch = async () => {
    if (!batchValidation.ok || isPreparingBatch) {
      return;
    }
    setIsPreparingBatch(true);
    setBatchMessage(null);
    setBatchFallbackFiles(null);
    try {
      const entries: Array<{ blob: Blob; fileName: string }> = [];
      for (const photo of selectedPhotos) {
        const blob = await db.getImageBlob(photo.id);
        if (blob) {
          entries.push({ blob, fileName: photo.fileName });
        }
      }
      if (entries.length === 0) {
        setBatchMessage('Не удалось прочитать выбранные файлы для выгрузки.');
        setPreparedBatch(null);
        return;
      }
      const prepared = prepareExport(entries);
      setPreparedBatch(prepared);
      if (!prepared.canShareFiles && prepared.files.length > 1) {
        setBatchFallbackFiles(prepared.files);
        setBatchMessage(
          'Системная отправка нескольких файлов не поддерживается в этом браузере. Сохраните снимки по одному ниже.',
        );
      } else {
        setBatchMessage(
          `Пакет подготовлен (${prepared.files.length} файл., ${formatBytes(prepared.totalBytes)}). Нажмите «Поделиться / Сохранить».`,
        );
      }
    } catch {
      setBatchMessage('Ошибка подготовки выбранных файлов.');
      setPreparedBatch(null);
    } finally {
      setIsPreparingBatch(false);
    }
  };

  const handleShareBatch = () => {
    if (!preparedBatch) {
      return;
    }
    // Вызываем sharePreparedFiles напрямую из обработчика клика без предшествующего await.
    void sharePreparedFiles(preparedBatch, env).then((outcome) => {
      switch (outcome.status) {
        case 'shared':
          setBatchMessage(
            'Системное меню закрыто. Проверьте сохранение в целевом приложении; локальные копии остаются в GeoProof.',
          );
          break;
        case 'cancelled':
          setBatchMessage(null);
          break;
        case 'downloaded':
          setBatchMessage(
            'Загрузка файла запущена. Локальная копия остаётся в GeoProof.',
          );
          break;
        case 'manual-ios':
          onOpenManualIosSave(outcome.blob, outcome.fileName);
          break;
        case 'fallback-per-file':
          setBatchFallbackFiles(preparedBatch.files);
          setBatchMessage(outcome.reason);
          break;
        case 'error':
          setBatchMessage(outcome.message);
          break;
      }
    });
  };

  const handleSingleFallbackFromFile = (file: File) => {
    const outcome = exportSingleFallback(file, file.name, env);
    if (outcome.status === 'manual-ios') {
      onOpenManualIosSave(outcome.blob, outcome.fileName);
    } else if (outcome.status === 'downloaded') {
      setBatchMessage(
        `Загрузка файла ${file.name} запущена. Локальная копия остаётся в GeoProof.`,
      );
    } else if (outcome.status === 'error') {
      setBatchMessage(outcome.message);
    }
  };

  const activeIndex = useMemo(() => {
    if (!activePhoto) {
      return -1;
    }
    return photos.findIndex((item) => item.id === activePhoto.id);
  }, [activePhoto, photos]);

  const canGoPrev = activeIndex > 0;
  const canGoNext = activeIndex >= 0 && activeIndex < photos.length - 1;

  const openViewer = (photo: PhotoMetadata, triggerEl: HTMLElement | null) => {
    viewerTriggerRef.current = triggerEl;
    setActivePhoto(photo);
  };

  const closeViewer = useCallback(() => {
    setDeleteDialogOpen(false);
    setActivePhoto(null);
    const trigger = viewerTriggerRef.current;
    if (trigger && trigger.isConnected) {
      requestAnimationFrame(() => {
        if (trigger.isConnected) {
          trigger.focus();
        }
      });
    }
  }, []);

  const goPrev = useCallback(() => {
    if (activeIndex > 0) {
      setActivePhoto(photos[activeIndex - 1]);
    }
  }, [activeIndex, photos]);

  const goNext = useCallback(() => {
    if (activeIndex >= 0 && activeIndex < photos.length - 1) {
      setActivePhoto(photos[activeIndex + 1]);
    }
  }, [activeIndex, photos]);

  // Фокус при открытии полноэкранного просмотра и навигация с клавиатуры
  useEffect(() => {
    if (!activePhoto) {
      return;
    }
    if (!deleteDialogOpen) {
      viewerCloseBtnRef.current?.focus();
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (deleteDialogOpen) {
        if (event.key === 'Escape') {
          event.preventDefault();
          setDeleteDialogOpen(false);
          if (deleteTriggerRef.current && deleteTriggerRef.current.isConnected) {
            deleteTriggerRef.current.focus();
          }
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        closeViewer();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        goPrev();
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        goNext();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [activePhoto, closeViewer, deleteDialogOpen, goNext, goPrev]);

  useEffect(() => {
    if (deleteDialogOpen) {
      deleteCancelBtnRef.current?.focus();
    }
  }, [deleteDialogOpen]);

  const handleTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    if (zoom > 1 || event.touches.length !== 1) {
      touchStartRef.current = null;
      return;
    }
    const touch = event.touches[0];
    touchStartRef.current = { x: touch.clientX, y: touch.clientY };
  };

  const handleTouchEnd = (event: TouchEvent<HTMLDivElement>) => {
    if (!touchStartRef.current || zoom > 1 || event.changedTouches.length !== 1) {
      touchStartRef.current = null;
      return;
    }
    const touch = event.changedTouches[0];
    const dx = touch.clientX - touchStartRef.current.x;
    const dy = touch.clientY - touchStartRef.current.y;
    touchStartRef.current = null;

    if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      if (dx > 0) {
        goPrev();
      } else {
        goNext();
      }
    }
  };

  const handleToggleDoubleClickZoom = () => {
    setZoom((prev) => (prev === 1 ? 2 : 1));
  };

  const handleViewerShare = () => {
    if (!viewerPrepared) {
      return;
    }
    setViewerMessage(null);
    // Вызываем sharePreparedFiles напрямую по клику для сохранения user activation.
    void sharePreparedFiles(viewerPrepared, env).then((outcome) => {
      switch (outcome.status) {
        case 'shared':
          setViewerMessage(
            'Системное меню закрыто. Проверьте результат в выбранном приложении; снимок остаётся в GeoProof.',
          );
          break;
        case 'cancelled':
          setViewerMessage(null);
          break;
        case 'downloaded':
          setViewerMessage(
            'Загрузка JPEG запущена. Локальная копия остаётся в GeoProof.',
          );
          break;
        case 'manual-ios':
          onOpenManualIosSave(outcome.blob, outcome.fileName);
          break;
        case 'fallback-per-file':
          setViewerMessage(outcome.reason);
          break;
        case 'error':
          setViewerMessage(outcome.message);
          break;
      }
    });
  };

  const handleViewerDownload = () => {
    if (!viewerBlob || !activePhoto) {
      return;
    }
    const outcome = exportSingleFallback(viewerBlob, activePhoto.fileName, env);
    if (outcome.status === 'manual-ios') {
      onOpenManualIosSave(outcome.blob, outcome.fileName);
    } else if (outcome.status === 'downloaded') {
      setViewerMessage('Загрузка JPEG запущена. Локальная копия остаётся в GeoProof.');
    } else if (outcome.status === 'error') {
      setViewerMessage(outcome.message);
    }
  };

  const handleOpenDeleteDialog = (triggerEl: HTMLElement) => {
    deleteTriggerRef.current = triggerEl;
    setDeleteDialogOpen(true);
  };

  const handleCancelDelete = () => {
    setDeleteDialogOpen(false);
    const trigger = deleteTriggerRef.current;
    if (trigger && trigger.isConnected) {
      requestAnimationFrame(() => {
        if (trigger.isConnected) {
          trigger.focus();
        }
      });
    }
  };

  const handleConfirmDelete = async () => {
    if (!activePhoto || isDeleting) {
      return;
    }
    setIsDeleting(true);
    const deletedId = activePhoto.id;
    try {
      await db.deletePhoto(deletedId);
      await onPhotoDeleted(deletedId);

      const thumbUrl = thumbUrlsRef.current.get(deletedId);
      if (thumbUrl) {
        thumbUrlsRef.current.delete(deletedId);
        try {
          URL.revokeObjectURL(thumbUrl);
        } catch {
          // Игнорируем ошибку освобождения URL.
        }
        setThumbUrls((prev) => {
          const next = { ...prev };
          delete next[deletedId];
          return next;
        });
      }

      setSelectedIds((prev) => {
        if (!prev.has(deletedId)) {
          return prev;
        }
        const next = new Set(prev);
        next.delete(deletedId);
        return next;
      });
      setPreparedBatch(null);
      setBatchFallbackFiles(null);

      const remaining = photos.filter((item) => item.id !== deletedId);
      setPhotos(remaining);
      setDeleteDialogOpen(false);

      if (remaining.length === 0) {
        closeViewer();
      } else {
        const nextIdx = Math.min(Math.max(activeIndex, 0), remaining.length - 1);
        setActivePhoto(remaining[nextIdx]);
      }
    } catch {
      setViewerMessage('Не удалось удалить снимок из локального хранилища.');
      setDeleteDialogOpen(false);
    } finally {
      setIsDeleting(false);
    }
  };

  const batchLimitWarning = useMemo(() => {
    if (selectedPhotos.length === 0 || batchValidation.ok) {
      return null;
    }
    if (batchValidation.reason === 'too-many-files') {
      return `Выбрано ${batchValidation.count} снимков — максимум ${CAPTURE_CONFIG.EXPORT_MAX_BATCH_FILES} файлов в одном пакете. Уменьшите выбор или выгружайте снимки поштучно.`;
    }
    if (batchValidation.reason === 'too-large') {
      return `Суммарный объём ${formatBytes(batchValidation.totalBytes)} превышает лимит ${formatBytes(CAPTURE_CONFIG.EXPORT_MAX_BATCH_BYTES)} для одного пакета. Уменьшите выбор или выгружайте снимки поштучно.`;
    }
    return null;
  }, [batchValidation, selectedPhotos.length]);

  return (
    <section className={styles.screen} aria-label="Галерея снимков">
      <div className={styles.header}>
        <h1 className={styles.heading}>Галерея</h1>
        {!dbUnavailable && photos.length > 0 ? (
          <div className={styles.headerActions}>
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={toggleSelectionMode}
              aria-pressed={selectionMode}
            >
              {selectionMode ? 'Отмена выбора' : 'Выбрать'}
            </button>
          </div>
        ) : null}
      </div>

      {dbUnavailable ? (
        <div className={styles.bannerError} role="alert">
          История недоступна. Сохраняйте каждый снимок отдельно.
        </div>
      ) : null}

      {loadError ? (
        <div className={styles.bannerError} role="alert">
          {loadError}
        </div>
      ) : null}

      {selectionMode ? (
        <div className={styles.selectionBar} aria-live="polite">
          <div className={styles.selectionSummary}>
            <strong>Выбрано: {selectedPhotos.length}</strong>
            <span className={styles.selectionMeta}>
              Суммарно: {formatBytes(batchValidation.totalBytes)} (лимит:{' '}
              {CAPTURE_CONFIG.EXPORT_MAX_BATCH_FILES} файлов,{' '}
              {formatBytes(CAPTURE_CONFIG.EXPORT_MAX_BATCH_BYTES)})
            </span>
          </div>

          {batchLimitWarning ? (
            <div className={styles.bannerWarning} role="alert">
              {batchLimitWarning}
            </div>
          ) : null}

          <div className={styles.selectionActions}>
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

            {preparedBatch && (preparedBatch.canShareFiles || preparedBatch.files.length === 1) ? (
              <button
                type="button"
                className={styles.primaryBtn}
                onClick={handleShareBatch}
              >
                Поделиться / Сохранить
              </button>
            ) : null}
          </div>

          {batchMessage ? (
            <div className={styles.bannerInfo} role="status">
              {batchMessage}
            </div>
          ) : null}

          {batchFallbackFiles && batchFallbackFiles.length > 0 ? (
            <div className={styles.fallbackList}>
              <p className={styles.fallbackTitle}>Поштучное сохранение выбранных файлов:</p>
              {batchFallbackFiles.map((file) => (
                <div key={file.name} className={styles.fallbackItem}>
                  <span className={styles.fallbackName}>{file.name}</span>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    onClick={() => handleSingleFallbackFromFile(file)}
                  >
                    Сохранить
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {isLoading ? (
        <div className={styles.bannerInfo} role="status">
          Загрузка истории…
        </div>
      ) : null}

      {!isLoading && !dbUnavailable && photos.length === 0 ? (
        <div className={styles.emptyState}>
          <h2 className={styles.emptyTitle}>Сохранённых снимков пока нет</h2>
          <p className={styles.emptyText}>
            Сделайте фото на экране камеры — готовый JPEG со штампом времени и координат
            сохранится здесь на вашем устройстве.
          </p>
          <button
            type="button"
            className={styles.primaryBtn}
            onClick={onNavigateToCamera}
          >
            Открыть камеру
          </button>
        </div>
      ) : null}

      {groups.map((group) => (
        <div key={group.localDateKey} className={styles.dateGroup}>
          <h2 className={styles.dateHeading}>{group.label}</h2>
          <div className={styles.grid}>
            {group.items.map((photo) => {
              const isSelected = selectedIds.has(photo.id);
              const thumbUrl = thumbUrls[photo.id];
              return (
                <button
                  key={photo.id}
                  type="button"
                  className={`${styles.thumbCard} ${isSelected ? styles.thumbCardSelected : ''}`}
                  aria-label={
                    selectionMode
                      ? `${isSelected ? 'Снять выбор' : 'Выбрать'} снимок ${photo.fileName}`
                      : `Открыть снимок ${photo.fileName} от ${photo.timestamp.formattedStampTime}`
                  }
                  aria-pressed={selectionMode ? isSelected : undefined}
                  onClick={(event) => {
                    if (selectionMode) {
                      togglePhotoSelection(photo.id);
                    } else {
                      openViewer(photo, event.currentTarget);
                    }
                  }}
                >
                  {thumbUrl ? (
                    <img
                      src={thumbUrl}
                      alt={`Миниатюра ${photo.fileName}`}
                      className={styles.thumbImg}
                      loading="lazy"
                    />
                  ) : (
                    <span className={styles.thumbPlaceholder}>{photo.fileName}</span>
                  )}

                  {selectionMode ? (
                    <span
                      className={`${styles.selectBadge} ${isSelected ? styles.selectBadgeActive : ''}`}
                      aria-hidden="true"
                    >
                      {isSelected ? '✓' : ''}
                    </span>
                  ) : null}

                  <span className={styles.thumbOverlay}>
                    <span>{formatTimeShort(photo)}</span>
                    <span>{formatBytes(photo.sizeBytes)}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ))}

      {hasMore ? (
        <div className={styles.loadMoreRow}>
          <button
            type="button"
            className={styles.secondaryBtn}
            disabled={isLoadingMore}
            onClick={() => {
              void handleLoadMore();
            }}
          >
            {isLoadingMore ? 'Загрузка…' : 'Показать ещё'}
          </button>
        </div>
      ) : null}

      {activePhoto ? (
        <div
          className={styles.viewerBackdrop}
          role="dialog"
          aria-modal="true"
          aria-labelledby={viewerTitleId}
        >
          <div className={styles.viewerTopBar}>
            <button
              ref={viewerCloseBtnRef}
              type="button"
              className={styles.secondaryBtn}
              onClick={closeViewer}
            >
              Закрыть
            </button>

            <span id={viewerTitleId} className={styles.viewerCounter}>
              {activeIndex >= 0
                ? `${activeIndex + 1} из ${photos.length}`
                : activePhoto.fileName}
            </span>

            <div className={styles.zoomControls} role="group" aria-label="Масштаб изображения">
              {([1, 2, 3] as const).map((level) => (
                <button
                  key={level}
                  type="button"
                  className={`${styles.zoomBtn} ${zoom === level ? styles.zoomBtnActive : ''}`}
                  aria-pressed={zoom === level}
                  onClick={() => setZoom(level)}
                >
                  {level}×
                </button>
              ))}
            </div>
          </div>

          <div
            className={`${styles.viewerStage} ${zoom > 1 ? styles.viewerStageZoomed : ''}`}
            onTouchStart={handleTouchStart}
            onTouchEnd={handleTouchEnd}
            onDoubleClick={handleToggleDoubleClickZoom}
          >
            {isViewerLoading ? (
              <p className={styles.emptyText}>Загрузка изображения…</p>
            ) : viewerError ? (
              <div className={styles.bannerError} role="alert">
                {viewerError}
              </div>
            ) : viewerImageUrl ? (
              <img
                src={viewerImageUrl}
                alt={`Снимок ${activePhoto.fileName}`}
                className={`${styles.viewerImg} ${zoom > 1 ? styles.viewerImgZoomed : ''}`}
                style={zoom > 1 ? { width: `${zoom * 100}%` } : undefined}
              />
            ) : null}
          </div>

          <div className={styles.viewerNavRow}>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={!canGoPrev}
              onClick={goPrev}
            >
              Предыдущий
            </button>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={!canGoNext}
              onClick={goNext}
            >
              Следующий
            </button>
          </div>

          <div className={styles.viewerDetails}>
            <dl className={styles.detailList}>
              <dt className={styles.detailTerm}>Время съёмки</dt>
              <dd className={styles.detailValue}>
                {activePhoto.timestamp.formattedStampTime}
              </dd>

              <dt className={styles.detailTerm}>Файл</dt>
              <dd className={styles.detailValue}>
                {activePhoto.fileName} ({formatBytes(activePhoto.sizeBytes)},{' '}
                {activePhoto.width}×{activePhoto.height})
              </dd>

              <dt className={styles.detailTerm}>Координаты</dt>
              <dd className={styles.detailValue}>
                {activePhoto.position
                  ? formatCoordinates(activePhoto.position)
                  : 'Геопозиция недоступна'}
              </dd>

              {activePhoto.position !== null ? (
                <>
                  <dt className={styles.detailTerm}>Адрес</dt>
                  <dd className={styles.detailValue}>
                    {activePhoto.addressStatus === 'resolved' && activePhoto.address
                      ? `≈ ${activePhoto.address.displayText}`
                      : activePhoto.addressStatus === 'unavailable'
                        ? 'Адрес недоступен'
                        : 'Определение адреса было выключено'}
                  </dd>
                </>
              ) : null}
            </dl>

            {activePhoto.addressStatus === 'resolved' && activePhoto.address ? (
              <div className={styles.attributionRow}>
                <span>Источники данных адреса:</span>
                <a
                  href={ATTRIBUTION.OSM_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {ATTRIBUTION.OSM_TEXT}
                </a>
                <a
                  href={ATTRIBUTION.GEOAPIFY_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {ATTRIBUTION.GEOAPIFY_TEXT}
                </a>
              </div>
            ) : null}

            {viewerMessage ? (
              <div className={styles.bannerInfo} role="status">
                {viewerMessage}
              </div>
            ) : null}

            <div className={styles.viewerActions}>
              <button
                type="button"
                className={styles.primaryBtn}
                disabled={!viewerPrepared}
                onClick={handleViewerShare}
              >
                Поделиться / Сохранить
              </button>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={!viewerBlob}
                onClick={handleViewerDownload}
              >
                Скачать
              </button>
              <button
                type="button"
                className={styles.dangerBtn}
                onClick={(event) => handleOpenDeleteDialog(event.currentTarget)}
              >
                Удалить
              </button>
            </div>
          </div>

          {deleteDialogOpen ? (
            <div
              className={styles.confirmBackdrop}
              role="alertdialog"
              aria-modal="true"
              aria-labelledby={deleteTitleId}
              aria-describedby={deleteDescId}
            >
              <div className={styles.confirmDialog}>
                <h2 id={deleteTitleId} className={styles.confirmTitle}>
                  Удалить снимок из GeoProof?
                </h2>
                <p id={deleteDescId} className={styles.confirmText}>
                  Запись {activePhoto.fileName} будет удалена только из локального
                  хранилища GeoProof. Ранее выгруженные и сохранённые вами файлы не будут
                  затронуты.
                </p>
                <div className={styles.confirmButtons}>
                  <button
                    ref={deleteCancelBtnRef}
                    type="button"
                    className={styles.secondaryBtn}
                    disabled={isDeleting}
                    onClick={handleCancelDelete}
                  >
                    Отмена
                  </button>
                  <button
                    type="button"
                    className={styles.dangerBtn}
                    disabled={isDeleting}
                    onClick={() => {
                      void handleConfirmDelete();
                    }}
                  >
                    {isDeleting ? 'Удаление…' : 'Подтвердить удаление'}
                  </button>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
