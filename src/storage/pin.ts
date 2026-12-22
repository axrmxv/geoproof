// Локальная блокировка интерфейса. Не шифрует историю IndexedDB.
export const PIN_KEY = 'geoproof:pin-v1';

async function derive(pin: string, salt: string) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bytes = await crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', iterations: 600_000, salt: encoder.encode(salt),
  }, key, 256);
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

export async function verifyPin(pin: string) {
  const record = localStorage.getItem(PIN_KEY);
  if (!record) return pin === '1234';
  const [salt, hash] = record.split(':');
  return !!salt && !!hash && await derive(pin, salt) === hash &&
    localStorage.getItem(PIN_KEY) === record;
}

export async function changePin(current: string, next: string) {
  if (!/^\d{4}$/.test(next)) return false;
  const before = localStorage.getItem(PIN_KEY);
  if (!await verifyPin(current)) return false;
  const salt = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const encoded = salt + ':' + await derive(next, salt);
  if (localStorage.getItem(PIN_KEY) !== before) return false;
  localStorage.setItem(PIN_KEY, encoded);
  return true;
}
