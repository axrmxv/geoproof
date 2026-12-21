import type { StorageEstimateInfo } from '../types/geoproof';

export async function requestPersistentStorage(): Promise<boolean | null> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.storage ||
    typeof navigator.storage.persist !== 'function'
  ) {
    return null;
  }

  try {
    const granted = await navigator.storage.persist();
    if (typeof navigator.storage.persisted === 'function') {
      return Boolean(await navigator.storage.persisted());
    }
    return Boolean(granted);
  } catch {
    return null;
  }
}

export async function getStorageEstimate(): Promise<StorageEstimateInfo> {
  if (typeof navigator === 'undefined' || !navigator.storage) {
    return {
      supported: false,
      usageBytes: null,
      quotaBytes: null,
      availableBytes: null,
      persisted: null,
      persistSupported: false,
    };
  }

  const storage = navigator.storage;
  const estimateSupported = typeof storage.estimate === 'function';
  const persistSupported = typeof storage.persist === 'function';

  let usageBytes: number | null = null;
  let quotaBytes: number | null = null;
  let availableBytes: number | null = null;
  let persisted: boolean | null = null;

  if (estimateSupported) {
    try {
      const estimate = await storage.estimate();
      if (typeof estimate.usage === 'number' && Number.isFinite(estimate.usage)) {
        usageBytes = Math.max(0, estimate.usage);
      }
      if (typeof estimate.quota === 'number' && Number.isFinite(estimate.quota)) {
        quotaBytes = Math.max(0, estimate.quota);
      }
      if (usageBytes !== null && quotaBytes !== null) {
        availableBytes = Math.max(0, quotaBytes - usageBytes);
      }
    } catch {
      // Оставляем поля null при недоступности estimate().
    }
  }

  if (typeof storage.persisted === 'function') {
    try {
      persisted = Boolean(await storage.persisted());
    } catch {
      persisted = null;
    }
  }

  return {
    supported: estimateSupported,
    usageBytes,
    quotaBytes,
    availableBytes,
    persisted,
    persistSupported,
  };
}
