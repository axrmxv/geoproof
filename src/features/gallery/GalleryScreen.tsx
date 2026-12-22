import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { BatchActions } from './BatchActions';
import { PhotoViewer } from './PhotoViewer';
import { formatLocalDateHeader } from '../../capture/time';
import { CAPTURE_CONFIG } from '../../config/constants';
import {
  buildSelectionKey,
  exportSingleFallback,
  prepareExport,
  sharePreparedFiles,
} from '../../platform/export';
import type { GeoProofDB } from '../../storage/db';
import type {
  EnvironmentInfo,
  PhotoMetadata,
  PhotoPageCursor,
  PreparedExport,
} from '../../types/geoproof';
import { Icon } from '../../app/Icon';
import styles from './GalleryScreen.module.css';

export interface GalleryScreenProps {
  db: GeoProofDB;
  env: EnvironmentInfo;
  dbUnavailable: boolean;
  initialSelectedPhotoId: string | null;
  galleryRevision: number;
  onClearInitialPhoto: () => void;
  onPhotoDeleted: (id: string) => Promise<void>;
  onPhotosDeleted?: (ids: string[]) => Promise<void>;
  onOpenManualIosSave: (blob: Blob, fileName: string) => void;
  onNavigateToCamera: () => void;
}

interface PhotoGroup {
  localDateKey: string;
  label: string;
  items: PhotoMetadata[];
  day: PhotoMetadata[];
}

function photosByDate(photos: PhotoMetadata[]) {
  const map = new Map<string, PhotoMetadata[]>();
  for (const item of photos) {
    const existing = map.get(item.localDateKey);
    if (existing) existing.push(item);
    else map.set(item.localDateKey, [item]);
  }
  return map;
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
  onPhotosDeleted,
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
  const [allMetadata, setAllMetadata] = useState<PhotoMetadata[] | null>(null);
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pressOrigin = useRef({ x: 0, y: 0 });
  const heldId = useRef<string | null>(null);
  const unmountedRef = useRef(false);
  const photosRef = useRef<PhotoMetadata[]>(photos);
  photosRef.current = photos;

  // Полноэкранный просмотр
  const [activePhoto, setActivePhoto] = useState<PhotoMetadata | null>(null);
  const [viewerImageUrl, setViewerImageUrl] = useState<string | null>(null);
  const [viewerBlob, setViewerBlob] = useState<Blob | null>(null);
  const [viewerPrepared, setViewerPrepared] = useState<PreparedExport | null>(null);
  const [viewerError, setViewerError] = useState<string | null>(null);
  const [viewerMessage, setViewerMessage] = useState<string | null>(null);

  // Диалог подтверждения удаления
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  const viewerTriggerRef = useRef<HTMLElement | null>(null);
  const deleteTriggerRef = useRef<HTMLElement | null>(null);
  const deleteCancelBtnRef = useRef<HTMLButtonElement | null>(null);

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

  const resetSelection = useCallback(() => {
    setSelectionMode(false);
    setAllMetadata(null);
    setSelectedIds(new Set());
    if (pressTimer.current !== null) clearTimeout(pressTimer.current);
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    const urlsMap = thumbUrlsRef.current;
    return () => {
      unmountedRef.current = true;
      if (pressTimer.current !== null) clearTimeout(pressTimer.current);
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
    resetSelection();
    setIsLoadingMore(false);

    if (dbUnavailable) {
      loadGenRef.current += 1;
      revokeAllThumbUrls();
      photosRef.current = [];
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

    void (async () => {
      try {
        const page = await db.getPhotosPage(CAPTURE_CONFIG.GALLERY_PAGE_SIZE, null);
        if (loadGenRef.current !== generation || unmountedRef.current) {
          return;
        }
        photosRef.current = page.items;
        setPhotos(page.items);
        setNextCursor(page.nextCursor);
        setHasMore(page.hasMore);
        setIsLoading(false);
        void loadThumbnailsForItems(page.items, generation);
      } catch {
        if (loadGenRef.current !== generation || unmountedRef.current) {
          return;
        }
        setLoadError('Не удалось загрузить список снимков из локального хранилища.');
        setIsLoading(false);
      }
    })();
  }, [
    db,
    dbUnavailable,
    galleryRevision,
    resetSelection,
    loadThumbnailsForItems,
    revokeAllThumbUrls,
  ]);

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
      return;
    }

    let cancelled = false;
    let createdUrl: string | null = null;
    setViewerImageUrl(null);
    setViewerError(null);
    setViewerMessage(null);
    setViewerPrepared(null);
    setViewerBlob(null);

    void (async () => {
      try {
        const blob = await db.getImageBlob(activePhoto.id);
        if (cancelled) {
          return;
        }
        if (!blob) {
          setViewerError('Файл изображения не найден в локальном хранилище.');
          return;
        }
        createdUrl = URL.createObjectURL(blob);
        const prepared = prepareExport([
          { id: activePhoto.id, blob, fileName: activePhoto.fileName },
        ]);
        setViewerImageUrl(createdUrl);
        setViewerBlob(blob);
        setViewerPrepared(prepared);
      } catch {
        if (!cancelled) {
          setViewerError('Не удалось открыть полноразмерный JPEG.');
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
    const days = allMetadata && photosByDate(allMetadata);
    return Array.from(photosByDate(photos), ([localDateKey, items]) => ({
      localDateKey,
      label: formatLocalDateHeader(localDateKey),
      items,
      day: days ? days.get(localDateKey) ?? [] : items,
    }));
  }, [photos, allMetadata]);

  // При групповом выборе читаем только метаданные остальных страниц.
  useEffect(() => {
    if (!selectionMode || !hasMore || allMetadata) return;
    let cancelled = false;
    void db.getAllPhotoMetadata().then((items) => {
      if (!cancelled) setAllMetadata(items);
    }).catch(() => {
      if (!cancelled) setLoadError('Не удалось получить все снимки. Выберите их по одному.');
    });
    return () => { cancelled = true; };
  }, [db, selectionMode, hasMore, allMetadata]);

  const selectionSource = allMetadata ?? photos;
  const fullListReady = !hasMore || allMetadata !== null;
  const selectedPhotos = useMemo(
    () => selectionSource.filter((photo) => selectedIds.has(photo.id)),
    [selectionSource, selectedIds],
  );

  function toggleGroup(items: PhotoMetadata[]) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const remove = items.every(({ id }) => prev.has(id));
      for (const { id } of items) {
        if (remove) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }

  function cancelPress() {
    if (pressTimer.current !== null) clearTimeout(pressTimer.current);
    pressTimer.current = null;
  }

  async function deleteSelected() {
    const ids = selectedPhotos.map(({ id }) => id);
    await db.deletePhotos(ids);
    if (!unmountedRef.current) {
      resetSelection();
      for (const id of ids) {
        const url = thumbUrlsRef.current.get(id);
        if (url) URL.revokeObjectURL(url);
        thumbUrlsRef.current.delete(id);
      }
      setThumbUrls(Object.fromEntries(thumbUrlsRef.current));
      setPhotos((prev) => prev.filter(({ id }) => !selectedIds.has(id)));
    }
    if (onPhotosDeleted) await onPhotosDeleted(ids);
    else await Promise.all(ids.map((id) => onPhotoDeleted(id)));
  }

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

  useEffect(() => {
    if (deleteDialogOpen) deleteCancelBtnRef.current?.focus();
  }, [deleteDialogOpen]);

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

      const remaining = photosRef.current.filter((item) => item.id !== deletedId);
      photosRef.current = remaining;
      resetSelection();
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

  return (
    <section className={styles.screen} aria-label="Галерея снимков">
      <div className={styles.header}>
        {selectionMode ? (
          <div className={styles.selectionHeader}>
            <button type="button" onClick={resetSelection}>Отмена</button>
            <strong aria-live="polite">Выбрано: {selectedPhotos.length}</strong>
            <button type="button" disabled={!fullListReady} onClick={() => toggleGroup(selectionSource)}>
              {fullListReady && selectedPhotos.length === selectionSource.length ? 'Снять все' : 'Все'}
            </button>
          </div>
        ) : (
          <>
            <h1 className={styles.heading}>Галерея</h1>
            {!dbUnavailable && photos.length > 0 && (
              <div className={styles.headerActions}>
                <button type="button" className={styles.secondaryBtn} onClick={() => setSelectionMode(true)}>
                  Выбрать
                </button>
              </div>
            )}
          </>
        )}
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

      {isLoading ? (
        <div className={styles.bannerInfo} role="status">
          Загрузка истории…
        </div>
      ) : null}

      {!isLoading && !dbUnavailable && photos.length === 0 ? (
        <div className={styles.emptyState}>
          <span className={styles.emptyIcon}><Icon name="gallery" size={46} /></span>
          <h2 className={styles.emptyTitle}>Сохранённых снимков пока нет</h2>
          <p className={styles.emptyText}>
            Фотографии с отметкой времени и координатами появятся здесь после съёмки.
          </p>
          <button
            type="button"
            className={styles.primaryBtn}
            onClick={onNavigateToCamera}
          >
            <Icon name="camera" size={21} /> Открыть камеру
          </button>
        </div>
      ) : null}

      {groups.map((group) => {
        const { day } = group;
        const daySelected = fullListReady && day.length > 0 && day.every(({ id }) => selectedIds.has(id));
        return (
          <div key={group.localDateKey} className={styles.dateGroup}>
            <div className={styles.dateHeading}>
              <h2>{group.label}</h2>
              {selectionMode && (
                <button type="button" disabled={!fullListReady || !day.length}
                  aria-label={`${daySelected ? 'Снять выбор за' : 'Выбрать за'} ${group.label}`}
                  onClick={() => toggleGroup(day)}>
                  {daySelected ? 'Снять выбор' : 'Выбрать день'}
                </button>
              )}
            </div>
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
                    onContextMenu={(event) => event.preventDefault()}
                    onPointerDown={(event) => {
                      cancelPress();
                      heldId.current = null;
                      if (selectionMode || !event.isPrimary || event.button !== 0) return;
                      pressOrigin.current = { x: event.clientX, y: event.clientY };
                      pressTimer.current = setTimeout(() => {
                        heldId.current = photo.id;
                        setSelectionMode(true);
                        setSelectedIds(new Set([photo.id]));
                      }, 500);
                    }}
                    onPointerMove={(event) => {
                      const { x, y } = pressOrigin.current;
                      if (Math.hypot(event.clientX - x, event.clientY - y) > 10) cancelPress();
                    }}
                    onPointerCancel={cancelPress}
                    onPointerLeave={cancelPress}
                    onPointerUp={cancelPress}
                    onClick={(event) => {
                      if (heldId.current === photo.id && event.detail > 0) {
                        heldId.current = null;
                        return;
                      }
                      if (selectionMode) {
                        toggleGroup([photo]);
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
                        draggable={false}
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
        );
      })}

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

      {selectionMode && selectedPhotos.length > 0 && (
        <BatchActions
          key={buildSelectionKey(selectedPhotos.map(({ id }) => id))}
          db={db}
          env={env}
          selected={selectedPhotos}
          onDelete={deleteSelected}
          onOpenManualIosSave={onOpenManualIosSave}
        />
      )}

      {/* Полноэкранный просмотр вне прокручиваемых слоёв Safari и под модальным экспортом iOS. */}
      {activePhoto ? createPortal(
        <>
          <PhotoViewer
            photo={activePhoto}
            imageUrl={viewerPrepared?.photoIds[0] === activePhoto.id ? viewerImageUrl : null}
            error={viewerError}
            message={viewerMessage}
            size={formatBytes(activePhoto.sizeBytes)}
            counter={activeIndex >= 0 ? `${activeIndex + 1} из ${photos.length}` : activePhoto.fileName}
            manualSave={env.platform === 'ios' && env.isStandalone}
            inactive={deleteDialogOpen}
            previous={canGoPrev ? goPrev : undefined}
            next={canGoNext ? goNext : undefined}
            onClose={closeViewer}
            onShare={handleViewerShare}
            onSave={handleViewerDownload}
            onDelete={handleOpenDeleteDialog}
          />

          {deleteDialogOpen ? (
            <div
              className={styles.confirmBackdrop}
              role="alertdialog"
              aria-modal="true"
              aria-labelledby={deleteTitleId}
              aria-describedby={deleteDescId}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !isDeleting) handleCancelDelete();
                if (event.key === 'Tab') {
                  event.preventDefault();
                  const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled');
                  buttons[event.target === buttons[0] ? 1 : 0]?.focus();
                }
              }}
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
        </>,
        document.body,
      ) : null}
    </section>
  );
}
