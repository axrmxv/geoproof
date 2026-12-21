import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CapturePipeline } from '../capture/pipeline';
import { CameraScreen } from '../features/camera/CameraScreen';
import { GalleryScreen } from '../features/gallery/GalleryScreen';
import { SettingsScreen } from '../features/settings/SettingsScreen';
import { detectEnvironment } from '../platform/environment';
import { isGeoapifyConfigured } from '../platform/geoapify';
import { requestPersistentStorage } from '../platform/storage-info';
import { SwUpdateController } from '../pwa/updater';
import { GeoProofDB } from '../storage/db';
import { CrossTabSync, getTabId, type SyncEvent } from '../storage/locks';
import type {
  EnvironmentInfo,
  PipelineState,
  ScreenId,
  SwUpdateState,
} from '../types/geoproof';
import styles from './App.module.css';
import { ManualIosSaveModal } from './ManualIosSaveModal';

interface AppRuntime {
  db: GeoProofDB;
  sync: CrossTabSync;
  pipeline: CapturePipeline;
  swController: SwUpdateController;
}

interface ManualIosSavePayload {
  blob: Blob;
  fileName: string;
}

const NAV_ITEMS: ReadonlyArray<{ id: ScreenId; label: string }> = [
  { id: 'camera', label: 'Камера' },
  { id: 'gallery', label: 'Галерея' },
  { id: 'settings', label: 'Настройки' },
];

export function App() {
  const isGeoapifyReady = useMemo(() => isGeoapifyConfigured(), []);

  const [runtime, setRuntime] = useState<AppRuntime | null>(null);
  const runtimeRef = useRef<AppRuntime | null>(null);

  const [screen, setScreen] = useState<ScreenId>('camera');
  const [env, setEnv] = useState<EnvironmentInfo>(() => detectEnvironment());
  const [addressEnabled, setAddressEnabled] = useState(false);
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);
  const [galleryRevision, setGalleryRevision] = useState(0);
  const [initialSelectedPhotoId, setInitialSelectedPhotoId] = useState<string | null>(
    null,
  );
  const [manualIosSave, setManualIosSave] = useState<ManualIosSavePayload | null>(
    null,
  );

  const [pipelineState, setPipelineState] = useState<PipelineState | null>(null);
  const [swState, setSwState] = useState<SwUpdateState>({
    offlineReady: false,
    needRefresh: false,
    isUpdating: false,
    updateBlockedReason: null,
    canPromptInstall: false,
  });

  useEffect(() => {
    let disposed = false;
    let closeDbWhenIdle = false;

    const sync = new CrossTabSync();
    let pipelineRefLocal: CapturePipeline | null = null;

    const db = new GeoProofDB({
      onVersionChange: () => {
        if (disposed) {
          return;
        }
        const currentPipeline = pipelineRefLocal;
        currentPipeline?.setDbStatus({ versionChanged: true });
        if (!currentPipeline || !currentPipeline.isBusy()) {
          db.close();
        } else {
          closeDbWhenIdle = true;
        }
      },
      onBlocked: () => {
        if (disposed) {
          return;
        }
        pipelineRefLocal?.setDbStatus({ blocked: true });
      },
    });

    const pipeline = new CapturePipeline({ db, sync });
    pipelineRefLocal = pipeline;

    const swController = new SwUpdateController({
      sync,
      isLocallyBusy: () => pipeline.isBusy(),
      onBeforeReload: () => {
        db.close();
      },
    });

    const currentRuntime: AppRuntime = { db, sync, pipeline, swController };
    runtimeRef.current = currentRuntime;
    setRuntime(currentRuntime);
    setPipelineState(pipeline.getState());
    setSwState(swController.getState());

    let prevLastPhotoId = pipeline.getState().lastSavedPhoto?.metadata.id ?? null;
    let prevQueueCount = pipeline.getState().queueCount;

    const unsubscribePipeline = pipeline.subscribe((nextState) => {
      if (disposed) {
        return;
      }
      setPipelineState(nextState);

      if (closeDbWhenIdle && !pipeline.isBusy()) {
        closeDbWhenIdle = false;
        db.close();
      }

      const nextLastPhotoId = nextState.lastSavedPhoto?.metadata.id ?? null;
      const queueDrainedWithSave =
        nextState.queueCount < prevQueueCount &&
        nextState.statusMessage === 'Сохранено в GeoProof';
      if (nextLastPhotoId !== prevLastPhotoId || queueDrainedWithSave) {
        setGalleryRevision((rev) => rev + 1);
      }
      prevLastPhotoId = nextLastPhotoId;
      prevQueueCount = nextState.queueCount;
    });

    const unsubscribeSw = swController.subscribe((nextSw) => {
      if (!disposed) {
        setSwState(nextSw);
      }
    });

    const unsubscribeSync = sync.subscribe((event: SyncEvent) => {
      if (disposed || event.tabId === getTabId()) {
        return;
      }
      if (event.type === 'consent-changed') {
        const effective = isGeoapifyReady ? event.addressEnabled : false;
        setAddressEnabled(effective);
      } else if (event.type === 'gallery-updated') {
        setGalleryRevision((rev) => rev + 1);
        if (!pipeline.getState().dbUnavailable) {
          void pipeline.refreshLastSavedPhoto();
        }
      }
    });

    const handleOnlineStatus = (): void => {
      if (disposed) {
        return;
      }
      setEnv((prev) => ({
        ...prev,
        isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
      }));
    };

    const handleVisibilityChange = (): void => {
      if (disposed || document.visibilityState !== 'visible') {
        return;
      }
      if (!pipeline.getState().dbUnavailable) {
        void pipeline.recoverDrafts();
      }
    };

    window.addEventListener('online', handleOnlineStatus);
    window.addEventListener('offline', handleOnlineStatus);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    swController.start();

    void (async () => {
      try {
        await db.open();
        if (disposed) {
          return;
        }
        pipeline.setDbStatus({ unavailable: false, blocked: false });

        try {
          const settings = await db.getSettings();
          if (disposed) {
            return;
          }
          const effectiveAddress = isGeoapifyReady
            ? settings.addressEnabled
            : false;
          setAddressEnabled(effectiveAddress);
          setOnboardingDismissed(settings.onboardingDismissed);
          pipeline.setAddressEnabled(effectiveAddress, false);
        } catch {
          // Оставляем безопасные значения по умолчанию (адрес выключен).
        }

        void requestPersistentStorage();
        void pipeline.recoverDrafts();
        void pipeline.refreshLastSavedPhoto();
      } catch {
        if (disposed) {
          return;
        }
        pipeline.setDbStatus({ unavailable: true });
      }
    })();

    return () => {
      disposed = true;
      window.removeEventListener('online', handleOnlineStatus);
      window.removeEventListener('offline', handleOnlineStatus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      unsubscribePipeline();
      unsubscribeSw();
      unsubscribeSync();
      swController.dispose();
      pipeline.dispose();
      sync.close();
      db.close();
      if (runtimeRef.current === currentRuntime) {
        runtimeRef.current = null;
      }
    };
  }, [isGeoapifyReady]);

  const handleToggleAddress = useCallback(
    (enabled: boolean) => {
      const next = isGeoapifyReady ? enabled : false;
      setAddressEnabled(next);
      const current = runtimeRef.current;
      if (!current) {
        return;
      }
      current.pipeline.setAddressEnabled(next, true);
      if (!current.pipeline.getState().dbUnavailable) {
        void current.db.saveSettings({ addressEnabled: next }).catch(() => undefined);
      }
    },
    [isGeoapifyReady],
  );

  const handleDismissOnboarding = useCallback(() => {
    setOnboardingDismissed(true);
    const current = runtimeRef.current;
    if (current && !current.pipeline.getState().dbUnavailable) {
      void current.db
        .saveSettings({ onboardingDismissed: true })
        .catch(() => undefined);
    }
  }, []);

  const handlePromptInstall = useCallback(() => {
    const current = runtimeRef.current;
    if (current) {
      void current.swController.promptInstall();
    }
  }, []);

  const handleRequestUpdate = useCallback(() => {
    const current = runtimeRef.current;
    if (current) {
      void current.swController.requestUpdate();
    }
  }, []);

  const handleDismissUpdate = useCallback(() => {
    runtimeRef.current?.swController.dismissUpdatePrompt();
  }, []);

  const handleOpenLatestPhoto = useCallback((photoId?: string) => {
    const targetId =
      photoId ??
      runtimeRef.current?.pipeline.getState().lastSavedPhoto?.metadata.id ??
      null;
    if (targetId) {
      setInitialSelectedPhotoId(targetId);
    }
    setScreen('gallery');
  }, []);

  const handleClearInitialPhoto = useCallback(() => {
    setInitialSelectedPhotoId(null);
  }, []);

  const handlePhotoDeleted = useCallback(async (id: string) => {
    const current = runtimeRef.current;
    if (!current) {
      return;
    }
    await current.pipeline.onPhotoDeleted(id);
    current.sync.post({
      type: 'gallery-updated',
      tabId: getTabId(),
    });
    setGalleryRevision((rev) => rev + 1);
  }, []);

  const handleOpenManualIosSave = useCallback((blob: Blob, fileName: string) => {
    setManualIosSave({ blob, fileName });
  }, []);

  const handleCloseManualIosSave = useCallback(() => {
    setManualIosSave(null);
  }, []);

  const handleNavigate = useCallback((nextScreen: ScreenId) => {
    setScreen(nextScreen);
  }, []);

  const handleNavigateToCamera = useCallback(() => {
    setScreen('camera');
  }, []);

  const showDbUnavailableBanner = Boolean(pipelineState?.dbUnavailable);
  const showDbVersionChangedBanner = Boolean(pipelineState?.dbVersionChanged);
  const showDbBlockedBanner = Boolean(pipelineState?.dbBlocked);
  const showUpdateBanner = swState.needRefresh;
  const showOffCameraFailureBanner =
    screen !== 'camera' && Boolean(pipelineState?.failure);

  const hasAnyBanner =
    showDbUnavailableBanner ||
    showDbVersionChangedBanner ||
    showDbBlockedBanner ||
    showUpdateBanner ||
    showOffCameraFailureBanner;

  return (
    <div className={styles.shell}>
      {hasAnyBanner ? (
        <div className={styles.bannerStack}>
          {showDbUnavailableBanner ? (
            <div className={`${styles.banner} ${styles.bannerError}`} role="alert">
              <div className={styles.bannerText}>
                <span>История недоступна. Сохраняйте каждый снимок отдельно.</span>
              </div>
            </div>
          ) : null}

          {showDbVersionChangedBanner ? (
            <div className={`${styles.banner} ${styles.bannerWarning}`} role="alert">
              <div className={styles.bannerText}>
                <span>Приложение обновлено в другом окне — обновите страницу</span>
              </div>
              <div className={styles.bannerActions}>
                <button
                  type="button"
                  className={styles.bannerSecondaryBtn}
                  disabled={Boolean(runtime?.pipeline.isBusy())}
                  onClick={() => window.location.reload()}
                >
                  Обновить страницу
                </button>
              </div>
            </div>
          ) : null}

          {showDbBlockedBanner ? (
            <div className={`${styles.banner} ${styles.bannerWarning}`} role="alert">
              <div className={styles.bannerText}>
                <span>
                  Завершите работу в старом окне GeoProof для обновления базы данных
                </span>
              </div>
            </div>
          ) : null}

          {showOffCameraFailureBanner ? (
            <div className={`${styles.banner} ${styles.bannerError}`} role="alert">
              <div className={styles.bannerText}>
                <span>Снимок не сохранён. Не закрывайте приложение.</span>
              </div>
              <div className={styles.bannerActions}>
                <button
                  type="button"
                  className={styles.bannerSecondaryBtn}
                  onClick={handleNavigateToCamera}
                >
                  Перейти к снимку
                </button>
              </div>
            </div>
          ) : null}

          {showUpdateBanner ? (
            <div className={`${styles.banner} ${styles.bannerUpdate}`} role="status">
              <div className={styles.bannerText}>
                <strong>Доступна новая версия GeoProof</strong>
                {swState.updateBlockedReason ? (
                  <span className={styles.bannerSubtext}>
                    {swState.updateBlockedReason}
                  </span>
                ) : null}
              </div>
              <div className={styles.bannerActions}>
                <button
                  type="button"
                  className={styles.bannerPrimaryBtn}
                  disabled={swState.isUpdating}
                  onClick={handleRequestUpdate}
                >
                  {swState.isUpdating ? 'Обновление…' : 'Обновить'}
                </button>
                <button
                  type="button"
                  className={styles.bannerSecondaryBtn}
                  disabled={swState.isUpdating}
                  onClick={handleDismissUpdate}
                >
                  Позже
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      <main className={styles.main}>
        {runtime && pipelineState ? (
          screen === 'camera' ? (
            <CameraScreen
              pipeline={runtime.pipeline}
              pipelineState={pipelineState}
              env={env}
              addressEnabled={addressEnabled}
              isGeoapifyReady={isGeoapifyReady}
              onboardingDismissed={onboardingDismissed}
              swState={swState}
              onToggleAddress={handleToggleAddress}
              onDismissOnboarding={handleDismissOnboarding}
              onPromptInstall={handlePromptInstall}
              onOpenLatestPhoto={handleOpenLatestPhoto}
              onNavigate={handleNavigate}
              onOpenManualIosSave={handleOpenManualIosSave}
            />
          ) : screen === 'gallery' ? (
            <GalleryScreen
              db={runtime.db}
              env={env}
              dbUnavailable={pipelineState.dbUnavailable}
              initialSelectedPhotoId={initialSelectedPhotoId}
              galleryRevision={galleryRevision}
              onClearInitialPhoto={handleClearInitialPhoto}
              onPhotoDeleted={handlePhotoDeleted}
              onOpenManualIosSave={handleOpenManualIosSave}
              onNavigateToCamera={handleNavigateToCamera}
            />
          ) : (
            <SettingsScreen
              db={runtime.db}
              env={env}
              dbUnavailable={pipelineState.dbUnavailable}
              addressEnabled={addressEnabled}
              isGeoapifyReady={isGeoapifyReady}
              swState={swState}
              galleryRevision={galleryRevision}
              onToggleAddress={handleToggleAddress}
              onPromptInstall={handlePromptInstall}
              onRequestUpdate={handleRequestUpdate}
              onOpenManualIosSave={handleOpenManualIosSave}
            />
          )
        ) : null}
      </main>

      <nav className={styles.nav} aria-label="Основная навигация">
        {NAV_ITEMS.map((item) => {
          const isActive = screen === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={`${styles.navBtn} ${isActive ? styles.navBtnActive : ''}`}
              aria-current={isActive ? 'page' : undefined}
              onClick={() => setScreen(item.id)}
            >
              {item.label}
            </button>
          );
        })}
      </nav>

      {manualIosSave ? (
        <ManualIosSaveModal
          blob={manualIosSave.blob}
          fileName={manualIosSave.fileName}
          onClose={handleCloseManualIosSave}
        />
      ) : null}
    </div>
  );
}
