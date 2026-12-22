import type { SettingsRecord } from '../types/geoproof';
import type { GeoProofDB } from './db';

export const ADDRESS_CONSENT_STORAGE_KEY = 'geoproof:dadata-consent-v1';

export const CONSENT_REVOCATION_MEMORY_ONLY_WARNING =
  'Отключение адреса действует в текущей сессии, но не сохранилось ни в базе данных, ни в локальном хранилище. При закрытии или перезагрузке приложения старое разрешение может вернуться — освободите место и повторите сохранение.';

export const CONSENT_REVOCATION_DB_FAILED_WARNING =
  'Не удалось сохранить отключение адреса в базе данных. Передача координат остановлена локально — освободите место и повторите сохранение.';

export const CONSENT_REVOCATION_PENDING_SYNC_WARNING =
  'Отключение адреса действует локально, но ещё не записано в базу данных. Освободите место и повторите сохранение.';

export const CONSENT_ENABLE_FAILED_WARNING =
  'Не удалось сохранить включение адреса в локальном хранилище. Передача координат остаётся выключенной.';

export interface LocalConsentMarker {
  addressEnabled: boolean;
  updatedAtEpochMs: number;
  forceDisabled: boolean;
}

export interface EffectiveAddressConsent {
  addressEnabled: boolean;
  pendingSync: boolean;
  indeterminate: boolean;
}

export interface PersistAddressConsentResult {
  ok: boolean;
  effectiveEnabled: boolean;
  persistedInDb: boolean;
  fallbackSaved: boolean;
  errorMessage: string | null;
}

export interface PendingRevocationState {
  revokedAtEpochMs: number;
  fallbackSaved: boolean;
}

export interface ConsentMutationResult {
  superseded: boolean;
  ok: boolean;
  effectiveEnabled: boolean;
  persistedInDb: boolean;
  fallbackSaved: boolean;
  warningMessage: string | null;
}

export interface ConsentSyncResult {
  superseded: boolean;
  addressEnabled: boolean;
  pendingSync: boolean;
  indeterminate: boolean;
  warningMessage: string | null;
}

function getLocalStorageSafe(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      return globalThis.localStorage;
    }
  } catch {
    // Доступ к localStorage может быть ограничен настройками браузера (SecurityError).
  }
  return null;
}

export function parseLocalConsentMarker(raw: string | null): LocalConsentMarker | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.addressEnabled !== 'boolean' ||
      typeof rec.updatedAtEpochMs !== 'number' ||
      !Number.isFinite(rec.updatedAtEpochMs) ||
      typeof rec.forceDisabled !== 'boolean'
    ) {
      return null;
    }
    return {
      addressEnabled: rec.addressEnabled,
      updatedAtEpochMs: rec.updatedAtEpochMs,
      forceDisabled: rec.forceDisabled,
    };
  } catch {
    return null;
  }
}

export function readLocalConsentMarker(): LocalConsentMarker | null {
  const storage = getLocalStorageSafe();
  if (!storage) {
    return null;
  }
  try {
    return parseLocalConsentMarker(storage.getItem(ADDRESS_CONSENT_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function writeLocalConsentMarker(marker: LocalConsentMarker): boolean {
  const storage = getLocalStorageSafe();
  if (!storage) {
    return false;
  }
  try {
    // Не переиздаём один и тот же запрет между вкладками при отказе БД.
    if (marker.forceDisabled && readLocalConsentMarker()?.forceDisabled) return true;
    storage.setItem(ADDRESS_CONSENT_STORAGE_KEY, JSON.stringify(marker));
    return true;
  } catch {
    // Ошибка QuotaExceededError или SecurityError при записи в localStorage.
    return false;
  }
}

export async function resolveEffectiveAddressConsent(
  db: GeoProofDB,
  isDaDataReady: boolean,
): Promise<EffectiveAddressConsent> {
  if (!isDaDataReady) {
    return {
      addressEnabled: false,
      pendingSync: false,
      indeterminate: false,
    };
  }

  const marker = readLocalConsentMarker();

  let dbSettings: SettingsRecord;
  try {
    dbSettings = await db.getSettings();
  } catch {
    // При невозможности прочитать состояние согласия передача координат всегда выключена.
    return {
      addressEnabled: false,
      pendingSync: Boolean(marker?.forceDisabled),
      indeterminate: true,
    };
  }

  if (marker?.forceDisabled) {
    if (dbSettings.daDataEnabled) {
      try {
        const healed = await db.saveSettings({ addressEnabled: false, daDataEnabled: false });
        writeLocalConsentMarker({
          addressEnabled: false,
          updatedAtEpochMs: healed.updatedAtEpochMs,
          forceDisabled: false,
        });
        return {
          addressEnabled: false,
          pendingSync: false,
          indeterminate: false,
        };
      } catch {
        return {
          addressEnabled: false,
          pendingSync: true,
          indeterminate: false,
        };
      }
    }

    writeLocalConsentMarker({
      addressEnabled: false,
      updatedAtEpochMs: Math.max(marker.updatedAtEpochMs, dbSettings.updatedAtEpochMs),
      forceDisabled: false,
    });
    return {
      addressEnabled: false,
      pendingSync: false,
      indeterminate: false,
    };
  }

  if (
    marker &&
    marker.addressEnabled === false &&
    marker.updatedAtEpochMs >= dbSettings.updatedAtEpochMs
  ) {
    return {
      addressEnabled: false,
      pendingSync: dbSettings.daDataEnabled === true,
      indeterminate: false,
    };
  }

  return {
    addressEnabled: Boolean(dbSettings.daDataEnabled),
    pendingSync: false,
    indeterminate: false,
  };
}

export async function persistAddressConsent(
  db: GeoProofDB,
  enabled: boolean,
  isDaDataReady: boolean,
  options?: { dbUnavailable?: boolean },
): Promise<PersistAddressConsentResult> {
  const target = isDaDataReady ? enabled : false;

  if (!target) {
    // Отзыв согласия фиксируется немедленно в localStorage (триггерит storage-событие в других вкладках).
    const nowMs = Date.now();
    const localWriteOk = writeLocalConsentMarker({
      addressEnabled: false,
      updatedAtEpochMs: nowMs,
      forceDisabled: true,
    });

    if (!isDaDataReady) {
      return {
        ok: true,
        effectiveEnabled: false,
        persistedInDb: false,
        fallbackSaved: localWriteOk,
        errorMessage: null,
      };
    }

    if (options?.dbUnavailable) {
      return {
        ok: false,
        effectiveEnabled: false,
        persistedInDb: false,
        fallbackSaved: localWriteOk,
        errorMessage: localWriteOk
          ? CONSENT_REVOCATION_DB_FAILED_WARNING
          : CONSENT_REVOCATION_MEMORY_ONLY_WARNING,
      };
    }

    try {
      const saved = await db.saveSettings({ addressEnabled: false, daDataEnabled: false });
      writeLocalConsentMarker({
        addressEnabled: false,
        updatedAtEpochMs: saved.updatedAtEpochMs,
        forceDisabled: false,
      });
      return {
        ok: true,
        effectiveEnabled: false,
        persistedInDb: true,
        fallbackSaved: true,
        errorMessage: null,
      };
    } catch {
      return {
        ok: false,
        effectiveEnabled: false,
        persistedInDb: false,
        fallbackSaved: localWriteOk,
        errorMessage: localWriteOk
          ? CONSENT_REVOCATION_DB_FAILED_WARNING
          : CONSENT_REVOCATION_MEMORY_ONLY_WARNING,
      };
    }
  }

  // Включение согласия: передача координат разрешается только после подтверждения записи в БД.
  if (options?.dbUnavailable) {
    return {
      ok: false,
      effectiveEnabled: false,
      persistedInDb: false,
      fallbackSaved: false,
      errorMessage: CONSENT_ENABLE_FAILED_WARNING,
    };
  }

  try {
    const saved = await db.saveSettings({ addressEnabled: false, daDataEnabled: true });
    writeLocalConsentMarker({
      addressEnabled: true,
      updatedAtEpochMs: saved.updatedAtEpochMs,
      forceDisabled: false,
    });
    return {
      ok: true,
      effectiveEnabled: true,
      persistedInDb: true,
      fallbackSaved: true,
      errorMessage: null,
    };
  } catch {
    return {
      ok: false,
      effectiveEnabled: false,
      persistedInDb: false,
      fallbackSaved: false,
      errorMessage: CONSENT_ENABLE_FAILED_WARNING,
    };
  }
}

export class ConsentSessionManager {
  private pendingRevocation: PendingRevocationState | null = null;
  private externalRevocationPending = false;
  private opVersion = 0;
  private lastExplicitIntent: boolean | null = null;
  private confirmedEnabledOp: number | null = null;

  isRevocationPending(): boolean {
    return this.pendingRevocation !== null || this.externalRevocationPending;
  }

  getPendingRevocation(): PendingRevocationState | null {
    return this.pendingRevocation;
  }

  getPendingWarning(): string | null {
    if (!this.pendingRevocation) {
      return null;
    }
    return this.pendingRevocation.fallbackSaved
      ? CONSENT_REVOCATION_DB_FAILED_WARNING
      : CONSENT_REVOCATION_MEMORY_ONLY_WARNING;
  }

  markExternalRevocation(options?: { fallbackSaved?: boolean; forcePendingWarning?: boolean }): void {
    this.opVersion += 1;
    this.lastExplicitIntent = false;
    this.confirmedEnabledOp = null;
    if (options?.forcePendingWarning) {
      this.pendingRevocation = {
        revokedAtEpochMs: Date.now(),
        fallbackSaved: Boolean(options.fallbackSaved),
      };
      this.externalRevocationPending = false;
    } else if (this.pendingRevocation === null) {
      this.externalRevocationPending = true;
    }
  }

  async revokeConsent(
    db: GeoProofDB,
    isDaDataReady: boolean,
    options?: { dbUnavailable?: boolean },
  ): Promise<ConsentMutationResult> {
    const myOp = ++this.opVersion;
    this.lastExplicitIntent = false;
    this.confirmedEnabledOp = null;

    if (!isDaDataReady) {
      this.pendingRevocation = null;
      this.externalRevocationPending = false;
      const result = await persistAddressConsent(db, false, false, options);
      if (this.opVersion !== myOp) {
        return {
          superseded: true,
          ok: false,
          effectiveEnabled: false,
          persistedInDb: false,
          fallbackSaved: result.fallbackSaved,
          warningMessage: this.getPendingWarning(),
        };
      }
      return {
        superseded: false,
        ok: true,
        effectiveEnabled: false,
        persistedInDb: false,
        fallbackSaved: result.fallbackSaved,
        warningMessage: null,
      };
    }

    // Фиксируем несохранённый отзыв в памяти синхронно ДО первого await.
    const revokedAtEpochMs = Date.now();
    this.pendingRevocation = {
      revokedAtEpochMs,
      fallbackSaved: false,
    };
    this.externalRevocationPending = false;

    const result = await persistAddressConsent(db, false, isDaDataReady, options);

    if (this.opVersion !== myOp) {
      if (result.persistedInDb && this.confirmedEnabledOp === this.opVersion) {
        void persistAddressConsent(db, true, isDaDataReady, options);
      }
      return {
        superseded: true,
        ok: false,
        effectiveEnabled: false,
        persistedInDb: result.persistedInDb,
        fallbackSaved: result.fallbackSaved,
        warningMessage: this.getPendingWarning(),
      };
    }

    if (result.persistedInDb) {
      this.pendingRevocation = null;
      this.externalRevocationPending = false;
      return {
        superseded: false,
        ok: true,
        effectiveEnabled: false,
        persistedInDb: true,
        fallbackSaved: result.fallbackSaved,
        warningMessage: null,
      };
    }

    this.pendingRevocation = {
      revokedAtEpochMs,
      fallbackSaved: result.fallbackSaved,
    };
    return {
      superseded: false,
      ok: false,
      effectiveEnabled: false,
      persistedInDb: false,
      fallbackSaved: result.fallbackSaved,
      warningMessage: this.getPendingWarning(),
    };
  }

  async enableConsent(
    db: GeoProofDB,
    isDaDataReady: boolean,
    options?: { dbUnavailable?: boolean },
  ): Promise<ConsentMutationResult> {
    if (!isDaDataReady) {
      return this.revokeConsent(db, false, options);
    }

    const myOp = ++this.opVersion;
    this.lastExplicitIntent = true;

    // Не сбрасываем pendingRevocation до подтверждённой записи в БД.
    const result = await persistAddressConsent(db, true, isDaDataReady, options);

    if (this.opVersion !== myOp) {
      if (result.persistedInDb && !this.lastExplicitIntent) {
        // Запоздалая запись true переписала БД после более нового отзыва — немедленно откатываем.
        const healOp = this.opVersion;
        if (this.pendingRevocation === null) {
          this.pendingRevocation = {
            revokedAtEpochMs: Date.now(),
            fallbackSaved: false,
          };
        }
        const healed = await persistAddressConsent(
          db,
          false,
          isDaDataReady,
          options,
        );
        if (this.opVersion === healOp && !this.lastExplicitIntent) {
          if (healed.persistedInDb) {
            this.pendingRevocation = null;
            this.externalRevocationPending = false;
          } else {
            this.pendingRevocation = {
              revokedAtEpochMs:
                this.pendingRevocation?.revokedAtEpochMs ?? Date.now(),
              fallbackSaved: healed.fallbackSaved,
            };
          }
        }
      }
      return {
        superseded: true,
        ok: false,
        effectiveEnabled: false,
        persistedInDb: false,
        fallbackSaved: false,
        warningMessage: this.getPendingWarning(),
      };
    }

    if (result.ok && result.effectiveEnabled) {
      this.pendingRevocation = null;
      this.externalRevocationPending = false;
      this.confirmedEnabledOp = myOp;
      return {
        superseded: false,
        ok: true,
        effectiveEnabled: true,
        persistedInDb: true,
        fallbackSaved: result.fallbackSaved,
        warningMessage: null,
      };
    }

    this.lastExplicitIntent = false;
    return {
      superseded: false,
      ok: false,
      effectiveEnabled: false,
      persistedInDb: false,
      fallbackSaved: false,
      warningMessage: result.errorMessage ?? CONSENT_ENABLE_FAILED_WARNING,
    };
  }

  async syncAndHealConsent(
    db: GeoProofDB,
    isDaDataReady: boolean,
    options?: { dbUnavailable?: boolean },
  ): Promise<ConsentSyncResult> {
    const myOp = this.opVersion;

    if (!isDaDataReady) {
      this.pendingRevocation = null;
      this.externalRevocationPending = false;
      return {
        superseded: false,
        addressEnabled: false,
        pendingSync: false,
        indeterminate: false,
        warningMessage: null,
      };
    }

    // 1. Локальный несохранённый отзыв имеет безусловный приоритет над старым разрешением в БД.
    if (this.pendingRevocation !== null) {
      const healed = await persistAddressConsent(
        db,
        false,
        isDaDataReady,
        options,
      );

      if (this.opVersion !== myOp) {
        if (healed.persistedInDb && this.confirmedEnabledOp === this.opVersion) {
          void persistAddressConsent(db, true, isDaDataReady, options);
        }
        return {
          superseded: true,
          addressEnabled: false,
          pendingSync: this.isRevocationPending(),
          indeterminate: false,
          warningMessage: null,
        };
      }

      if (healed.persistedInDb) {
        this.pendingRevocation = null;
        this.externalRevocationPending = false;
        return {
          superseded: false,
          addressEnabled: false,
          pendingSync: false,
          indeterminate: false,
          warningMessage: null,
        };
      }

      this.pendingRevocation = {
        revokedAtEpochMs:
          this.pendingRevocation?.revokedAtEpochMs ?? Date.now(),
        fallbackSaved: healed.fallbackSaved,
      };
      return {
        superseded: false,
        addressEnabled: false,
        pendingSync: true,
        indeterminate: false,
        warningMessage: this.getPendingWarning(),
      };
    }

    // 2. Внешний отзыв из другого окна (BroadcastChannel / storage / verifyAddressConsent):
    // сначала проверяем БД, чтобы не показывать ложное предупреждение, если другое окно уже сохранило запрет.
    if (this.externalRevocationPending) {
      if (!options?.dbUnavailable) {
        let dbAlreadyDisabled = false;
        let dbUpdatedAt = 0;
        try {
          const dbSettings = await db.getSettings();
          if (this.opVersion !== myOp) {
            return {
              superseded: true,
              addressEnabled: false,
              pendingSync: this.isRevocationPending(),
              indeterminate: false,
              warningMessage: null,
            };
          }
          dbAlreadyDisabled = !dbSettings.daDataEnabled;
          dbUpdatedAt = dbSettings.updatedAtEpochMs;
        } catch {
          dbAlreadyDisabled = false;
        }

        if (dbAlreadyDisabled) {
          const marker = readLocalConsentMarker();
          if (marker && (marker.addressEnabled || marker.forceDisabled)) {
            writeLocalConsentMarker({
              addressEnabled: false,
              updatedAtEpochMs: Math.max(marker.updatedAtEpochMs, dbUpdatedAt),
              forceDisabled: false,
            });
          }
          this.externalRevocationPending = false;
          return {
            superseded: false,
            addressEnabled: false,
            pendingSync: false,
            indeterminate: false,
            warningMessage: null,
          };
        }
      }

      // В БД всё ещё старое разрешение (или БД не прочиталась) — пытаемся сохранить запрет.
      const healed = await persistAddressConsent(
        db,
        false,
        isDaDataReady,
        options,
      );

      if (this.opVersion !== myOp) {
        if (healed.persistedInDb && this.confirmedEnabledOp === this.opVersion) {
          void persistAddressConsent(db, true, isDaDataReady, options);
        }
        return {
          superseded: true,
          addressEnabled: false,
          pendingSync: this.isRevocationPending(),
          indeterminate: false,
          warningMessage: null,
        };
      }

      if (healed.persistedInDb) {
        this.externalRevocationPending = false;
        this.pendingRevocation = null;
        return {
          superseded: false,
          addressEnabled: false,
          pendingSync: false,
          indeterminate: false,
          warningMessage: null,
        };
      }

      this.pendingRevocation = {
        revokedAtEpochMs: Date.now(),
        fallbackSaved: healed.fallbackSaved,
      };
      this.externalRevocationPending = false;
      return {
        superseded: false,
        addressEnabled: false,
        pendingSync: true,
        indeterminate: false,
        warningMessage: this.getPendingWarning(),
      };
    }

    // 3. Штатная сверка с БД и локальным маркером.
    const effective = await resolveEffectiveAddressConsent(db, isDaDataReady);
    if (this.opVersion !== myOp) {
      return {
        superseded: true,
        addressEnabled: false,
        pendingSync: this.isRevocationPending(),
        indeterminate: false,
        warningMessage: null,
      };
    }

    if (effective.pendingSync) {
      return {
        superseded: false,
        addressEnabled: false,
        pendingSync: true,
        indeterminate: effective.indeterminate,
        warningMessage: CONSENT_REVOCATION_PENDING_SYNC_WARNING,
      };
    }

    return {
      superseded: false,
      addressEnabled: effective.addressEnabled,
      pendingSync: false,
      indeterminate: effective.indeterminate,
      warningMessage: null,
    };
  }

  async verifyForGeocode(
    db: GeoProofDB,
    isDaDataReady: boolean,
  ): Promise<boolean> {
    if (
      !isDaDataReady ||
      this.pendingRevocation !== null ||
      this.externalRevocationPending
    ) {
      return false;
    }

    const myOp = this.opVersion;
    const effective = await resolveEffectiveAddressConsent(db, isDaDataReady);
    if (
      this.opVersion !== myOp ||
      this.pendingRevocation !== null ||
      this.externalRevocationPending
    ) {
      return false;
    }

    return effective.addressEnabled && !effective.indeterminate;
  }
}
