import { useCallback, useEffect, useRef, useState } from 'react';
import { CapturePipeline } from '../capture/pipeline';
import { CameraScreen } from '../features/camera/CameraScreen';
import { GalleryScreen } from '../features/gallery/GalleryScreen';
import { SettingsScreen } from '../features/settings/SettingsScreen';
import { detectEnvironment } from '../platform/environment';
import { isDaDataConfigured } from '../platform/dadata';
import { flushSync } from 'react-dom';
import { PIN_KEY } from '../storage/pin';
import { PinScreen } from './PinScreen';
import { requestPersistentStorage } from '../platform/storage-info';
import { SwUpdateController } from '../pwa/updater';
import {
  ADDRESS_CONSENT_STORAGE_KEY,
  CONSENT_ENABLE_FAILED_WARNING,
  CONSENT_REVOCATION_PENDING_SYNC_WARNING,
  ConsentSessionManager,
  parseLocalConsentMarker,
} from '../storage/consent';
import { GeoProofDB } from '../storage/db';
import { CrossTabSync, getTabId, type SyncEvent } from '../storage/locks';
import type {
  EnvironmentInfo,
  PipelineState,
  ScreenId,
  SwUpdateState,
} from '../types/geoproof';
import styles from './App.module.css';
import { Icon } from './Icon';
import { ManualIosSaveModal } from './ManualIosSaveModal';

interface AppRuntime {
  db: GeoProofDB;
  sync: CrossTabSync;
  pipeline: CapturePipeline;
  swController: SwUpdateController;
  consentSession: ConsentSessionManager;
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
  const [isDaDataReady, setDaDataReady] = useState(false);
  const [lockVersion, setLockVersion] = useState(0);
  const [lock, setLock] = useState<'locked' | 'open' | 'change'>('locked');
  const [previewEnabled, setPreviewEnabled] = useState(false);

  const [runtime, setRuntime] = useState<AppRuntime | null>(null);
  const runtimeRef = useRef<AppRuntime | null>(null);

  const [screen, setScreen] = useState<ScreenId>('camera');
  const [env, setEnv] = useState<EnvironmentInfo>(() => detectEnvironment());
  const [addressEnabled, setAddressEnabled] = useState(false);
  const [addressSaveError, setAddressSaveError] = useState<string | null>(null);
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);
  const [galleryRevision, setGalleryRevision] = useState(0);
  const [initialSelectedPhotoId, setInitialSelectedPhotoId] = useState<string | null>(
    null,
  );
  const [manualIosSave, setManualIosSave] = useState<ManualIosSavePayload | null>(
    null,
  );

  const lockNow = useCallback(() => {
    setManualIosSave(null);
    setInitialSelectedPhotoId(null);
    setPreviewEnabled(false);
    setLockVersion(version => version + 1);
    setLock('locked');
  }, []);

  useEffect(() => {
    // При возврате из замороженной вкладки проверяем время до запуска датчиков.
    let hiddenAt: number | null = null;
    let timer: ReturnType<typeof setTimeout>;
    const hide = () => {
      if (hiddenAt !== null) return;
      hiddenAt = Date.now();
      timer = setTimeout(lockNow, 300_000);
    };
    const show = () => {
      if (document.hidden || hiddenAt === null) return;
      clearTimeout(timer);
      if (Date.now() - hiddenAt >= 300_000) flushSync(lockNow);
      hiddenAt = null;
    };
    const visibility = () => document.hidden ? hide() : show();
    const storage = (e: StorageEvent) => {
      if (e.key === PIN_KEY || e.key === null) lockNow();
    };
    window.addEventListener('pagehide', hide, true);
    window.addEventListener('pageshow', show, true);
    window.addEventListener('storage', storage);
    document.addEventListener('visibilitychange', visibility, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pagehide', hide, true);
      window.removeEventListener('pageshow', show, true);
      window.removeEventListener('storage', storage);
      document.removeEventListener('visibilitychange', visibility, true);
    };
  }, [lockNow]);

  useEffect(() => {
    if (!addressEnabled) setPreviewEnabled(false);
  }, [addressEnabled]);

  const lastRequestedAddressRef = useRef(false);

  const [pipelineState, setPipelineState] = useState<PipelineState | null>(null);
  const [swState, setSwState] = useState<SwUpdateState>({
    offlineReady: false,
    offlineStatus: 'checking',
    registerError: null,
    needRefresh: false,
    isUpdating: false,
    updateBlockedReason: null,
    canPromptInstall: false,
  });

  useEffect(() => {
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      window.scrollTo(0, 0);
    }
  }, [screen, onboardingDismissed]);

  useEffect(() => {
    let disposed = false;
    let closeDbWhenIdle = false;

    let serviceReady = false;
    let serviceCheck: Promise<void> | null = null;
    const sync = new CrossTabSync();
    const consentSession = new ConsentSessionManager();
    let pipelineRefLocal: CapturePipeline | null = null;
    let syncEffectiveConsentFn: () => Promise<void> = async () => undefined;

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

    const pipeline = new CapturePipeline({
      db,
      sync,
      verifyAddressConsent: () =>
        consentSession.verifyForGeocode(db, serviceReady),
      onConsentRevoked: () => {
        if (disposed) {
          return;
        }
        consentSession.markExternalRevocation();
        lastRequestedAddressRef.current = false;
        setAddressEnabled(false);
        void syncEffectiveConsentFn();
      },
    });
    pipelineRefLocal = pipeline;

    const swController = new SwUpdateController({
      sync,
      isLocallyBusy: () => pipeline.isBusy(),
      onUpdateLockChange: (updating) => {
        pipeline.setUpdateInProgress(updating);
      },
      onBeforeReload: () => {
        db.close();
      },
    });

    const syncEffectiveConsent = async (): Promise<void> => {
      const result = await consentSession.syncAndHealConsent(
        db,
        serviceReady,
        { dbUnavailable: pipeline.getState().dbUnavailable },
      );
      if (disposed || result.superseded) {
        return;
      }
      setAddressEnabled(result.addressEnabled);
      pipeline.setAddressEnabled(result.addressEnabled, false);
      if (result.pendingSync) {
        lastRequestedAddressRef.current = false;
        setAddressSaveError(result.warningMessage);
      } else if (!result.indeterminate) {
        setAddressSaveError(result.warningMessage);
      }
    };
    syncEffectiveConsentFn = syncEffectiveConsent;

    const currentRuntime: AppRuntime = {
      db,
      sync,
      pipeline,
      swController,
      consentSession,
    };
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
      if (event.type === 'dadata-consent-changed') {
        if (!event.addressEnabled || !serviceReady) {
          consentSession.markExternalRevocation();
          lastRequestedAddressRef.current = false;
          setAddressEnabled(false);
          pipeline.setAddressEnabled(false, false);
          void syncEffectiveConsent();
        } else {
          void syncEffectiveConsent();
        }
      } else if (event.type === 'gallery-updated') {
        setGalleryRevision((rev) => rev + 1);
        if (!pipeline.getState().dbUnavailable) {
          void pipeline.refreshLastSavedPhoto();
        }
      }
    });

    const handleStorageEvent = (event: StorageEvent): void => {
      if (disposed) {
        return;
      }
      if (event.key !== null && event.key !== ADDRESS_CONSENT_STORAGE_KEY) {
        return;
      }
      if (event.key === ADDRESS_CONSENT_STORAGE_KEY) {
        const marker = parseLocalConsentMarker(event.newValue);
        if (marker && (marker.forceDisabled || !marker.addressEnabled)) {
          consentSession.markExternalRevocation();
          lastRequestedAddressRef.current = false;
          setAddressEnabled(false);
          pipeline.setAddressEnabled(false, false);
          if (marker.forceDisabled) {
            setAddressSaveError(CONSENT_REVOCATION_PENDING_SYNC_WARNING);
          }
          void syncEffectiveConsent();
          return;
        }
      }
      void syncEffectiveConsent();
    };

    // Не пересоздаём конвейер и не теряем очередь, если устройство вышло в сеть.
    const checkService = () => {
      serviceCheck ??= isDaDataConfigured().then(enabled => {
        if (disposed) return;
        serviceReady = enabled;
        setDaDataReady(enabled);
      }).finally(() => { serviceCheck = null; });
      return serviceCheck;
    };

    const handleOnlineStatus = (): void => {
      if (disposed) {
        return;
      }
      if (navigator.onLine && !serviceReady) {
        void checkService().then(() => {
          if (!disposed && serviceReady) void syncEffectiveConsent();
        });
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
        void syncEffectiveConsent();
        void pipeline.recoverDrafts();
      }
    };

    window.addEventListener('online', handleOnlineStatus);
    window.addEventListener('offline', handleOnlineStatus);
    window.addEventListener('storage', handleStorageEvent);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    swController.start();

    void (async () => {
      try {
        await Promise.all([db.open(), checkService()]);
        if (disposed) {
          return;
        }
        pipeline.setDbStatus({ unavailable: false, blocked: false });

        try {
          const settings = await db.getSettings();
          if (disposed) {
            return;
          }
          setOnboardingDismissed(settings.onboardingDismissed);
        } catch {
          // Оставляем безопасные значения по умолчанию.
        }

        await syncEffectiveConsent();
        if (disposed) {
          return;
        }

        void requestPersistentStorage();
        void pipeline.recoverDrafts();
        void pipeline.refreshLastSavedPhoto();
      } catch {
        if (disposed) {
          return;
        }
        setAddressEnabled(false);
        pipeline.setAddressEnabled(false, false);
        pipeline.setDbStatus({ unavailable: true });
      }
    })();

    return () => {
      disposed = true;
      window.removeEventListener('online', handleOnlineStatus);
      window.removeEventListener('offline', handleOnlineStatus);
      window.removeEventListener('storage', handleStorageEvent);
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
  }, []);

  const handleToggleAddress = useCallback(
    (enabled: boolean) => {
      const target = isDaDataReady ? enabled : false;
      lastRequestedAddressRef.current = target;
      const current = runtimeRef.current;

      if (!target) {
        // Отзыв согласия отключает передачу немедленно до записи в БД.
        setAddressEnabled(false);
        setAddressSaveError(null);
        if (current) {
          current.pipeline.setAddressEnabled(false, true);
          void current.consentSession
            .revokeConsent(current.db, isDaDataReady, {
              dbUnavailable: current.pipeline.getState().dbUnavailable,
            })
            .then((result) => {
              if (runtimeRef.current !== current || result.superseded) {
                return;
              }
              setAddressEnabled(false);
              setAddressSaveError(result.ok ? null : result.warningMessage);
            });
        }
        return;
      }

      // Включение согласия активируется только после подтверждения записи в БД.
      setAddressSaveError(null);
      if (!current) {
        return;
      }

      void current.consentSession
        .enableConsent(current.db, isDaDataReady, {
          dbUnavailable: current.pipeline.getState().dbUnavailable,
        })
        .then((result) => {
          if (runtimeRef.current !== current || result.superseded) {
            return;
          }
          if (result.ok && result.effectiveEnabled) {
            setAddressEnabled(true);
            setAddressSaveError(null);
            current.pipeline.setAddressEnabled(true, true);
          } else {
            setAddressEnabled(false);
            current.pipeline.setAddressEnabled(false, false);
            setAddressSaveError(
              result.warningMessage ?? CONSENT_ENABLE_FAILED_WARNING,
            );
          }
        });
    },
    [isDaDataReady],
  );

  const handleRetrySaveAddress = useCallback(() => {
    handleToggleAddress(lastRequestedAddressRef.current);
  }, [handleToggleAddress]);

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

  const handleRepairOfflineCache = useCallback(() => {
    const current = runtimeRef.current;
    if (current) {
      void current.swController.repairOfflineCache();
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

  const handlePhotosDeleted = useCallback(async () => {
    const current = runtimeRef.current;
    if (!current) return;
    await current.pipeline.refreshLastSavedPhoto();
    current.sync.post({ type: 'gallery-updated', tabId: getTabId() });
    setGalleryRevision(rev => rev + 1);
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

  if (lock !== 'open') {
    return <PinScreen key={lock + lockVersion}
      onUnlock={() => setLock('open')}
      onCancel={lock === 'change' ? () => setLock('open') : undefined}
    />;
  }

  const showDbUnavailableBanner = Boolean(pipelineState?.dbUnavailable);
  const showDbVersionChangedBanner = Boolean(pipelineState?.dbVersionChanged);
  const showDbBlockedBanner = Boolean(pipelineState?.dbBlocked);
  const showIncompleteCacheBanner = swState.offlineStatus === 'incomplete';
  const showUpdateBanner = swState.needRefresh;
  const showOffCameraFailureBanner =
    screen !== 'camera' && Boolean(pipelineState?.failure);

  const hasAnyBanner =
    showDbUnavailableBanner ||
    showDbVersionChangedBanner ||
    showDbBlockedBanner ||
    showIncompleteCacheBanner ||
    showUpdateBanner ||
    showOffCameraFailureBanner;

  return (
    <div
      className={`${styles.shell} ${hasAnyBanner ? styles.shellWithBanner : ''}`}
    >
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

          {showIncompleteCacheBanner ? (
            <div className={`${styles.banner} ${styles.bannerWarning}`} role="alert">
              <div className={styles.bannerText}>
                <span>
                  Офлайн-кеш приложения неполный — автономный запуск не гарантирован
                </span>
                {swState.offlineCacheWarning ? (
                  <span className={styles.bannerSubtext}>
                    {swState.offlineCacheWarning}
                  </span>
                ) : null}
              </div>
              <div className={styles.bannerActions}>
                <button
                  type="button"
                  className={styles.bannerSecondaryBtn}
                  disabled={
                    !env.isOnline ||
                    Boolean(swState.isRepairingCache) ||
                    Boolean(runtime?.pipeline.isBusy())
                  }
                  onClick={handleRepairOfflineCache}
                >
                  {swState.isRepairingCache
                    ? 'Восстановление…'
                    : 'Восстановить офлайн-кеш'}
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
              previewEnabled={previewEnabled}
              onTogglePreview={setPreviewEnabled}
              addressSaveError={addressSaveError}
              isDaDataReady={isDaDataReady}
              onboardingDismissed={onboardingDismissed}
              swState={swState}
              onToggleAddress={handleToggleAddress}
              onRetrySaveAddress={handleRetrySaveAddress}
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
              onPhotosDeleted={handlePhotosDeleted}
              onOpenManualIosSave={handleOpenManualIosSave}
              onNavigateToCamera={handleNavigateToCamera}
            />
          ) : (
            <SettingsScreen
              onLock={lockNow}
              onChangePin={() => setLock('change')}
              db={runtime.db}
              env={env}
              dbUnavailable={pipelineState.dbUnavailable}
              addressEnabled={addressEnabled}
              previewEnabled={previewEnabled}
              onTogglePreview={setPreviewEnabled}
              addressSaveError={addressSaveError}
              isDaDataReady={isDaDataReady}
              swState={swState}
              galleryRevision={galleryRevision}
              onToggleAddress={handleToggleAddress}
              onRetrySaveAddress={handleRetrySaveAddress}
              onPromptInstall={handlePromptInstall}
              onRequestUpdate={handleRequestUpdate}
              onRepairOfflineCache={handleRepairOfflineCache}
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
              <Icon name={item.id} size={24} />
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
