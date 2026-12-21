import '@testing-library/jest-dom/vitest';
import 'fake-indexeddb/auto';
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer';

// jsdom's Blob is not natively supported by Node's structuredClone (used by fake-indexeddb).
// Using Node's standard Web Blob/File preserves size, type, and binary bytes across IndexedDB transactions.
if (typeof globalThis.Blob !== 'undefined') {
  Object.defineProperty(globalThis, 'Blob', {
    value: NodeBlob,
    writable: true,
    configurable: true,
  });
}
if (typeof globalThis.File !== 'undefined') {
  Object.defineProperty(globalThis, 'File', {
    value: NodeFile,
    writable: true,
    configurable: true,
  });
}

