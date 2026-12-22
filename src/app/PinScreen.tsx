import { useEffect, useRef, useState } from 'react';
import { changePin, verifyPin } from '../storage/pin';
import styles from './PinScreen.module.css';

export function PinScreen({ onUnlock, onCancel }: {
  onUnlock: () => void;
  onCancel?: () => void;
}) {
  const [digits, setDigits] = useState('');
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const attempts = useRef(0);
  const blockedUntil = useRef(0);

  const title = !onCancel ? 'Введите PIN-код' : !current ? 'Текущий PIN-код'
    : !next ? 'Новый PIN-код' : 'Повторите новый PIN-код';

  async function enter(key: string) {
    if (busy) return;
    if (Date.now() < blockedUntil.current) {
      setMessage('Повторите через ' + Math.ceil((blockedUntil.current - Date.now()) / 1000) + ' с');
      return;
    }
    setMessage('');
    if (key === 'Backspace') {
      setDigits(digits.slice(0, -1));
      return;
    }
    const value = digits + key;
    if (value.length < 4) {
      setDigits(value);
      return;
    }
    setBusy(true);
    setDigits(value);
    try {
      if (!current) {
        if (!await verifyPin(value)) {
          attempts.current++;
          if (attempts.current >= 5) {
            blockedUntil.current = Date.now() + 30_000;
            attempts.current = 0;
            setMessage('Повторите через 30 с');
          } else setMessage('Неверный PIN-код');
        } else if (onCancel) setCurrent(value);
        else if (active.current) onUnlock();
      } else if (!next) {
        if (value === current) setMessage('Выберите другой PIN-код');
        else setNext(value);
      } else if (value !== next) {
        setNext('');
        setMessage('Коды не совпали. Введите новый код ещё раз.');
      } else if (await changePin(current, value)) {
        if (active.current) onUnlock();
      } else {
        setCurrent('');
        setNext('');
        setMessage('Проверьте текущий PIN-код');
      }
    } catch {
      setMessage('Проверьте доступ к локальному хранилищу сайта');
    } finally {
      setBusy(false);
      setDigits('');
    }
  }

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.altKey || event.metaKey || event.repeat) return;
      if (/^[0-9]$/.test(event.key) || event.key === 'Backspace') {
        event.preventDefault();
        void enter(event.key);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  });

  return (
    <main className={styles.screen} aria-label="Блокировка GeoProof">
      <div className={styles.inner}>
        <header>
          <img src="/favicon.svg" alt="" width="68" height="68" />
          <h1>GeoProof</h1>
          <div aria-live="polite">{title}</div>
          <div className={styles.dots} role="status" aria-label={`Введено цифр: ${digits.length} из 4`}>
            {[0, 1, 2, 3].map(i => <span key={i} data-filled={i < digits.length} />)}
          </div>
          <div className={styles.error} role="alert">{message}</div>
        </header>
        <div className={styles.pad}>
          {['1','2','3','4','5','6','7','8','9','cancel','0','Backspace'].map(key =>
            key === 'cancel' ? (onCancel
              ? <button type="button" disabled={busy} className={styles.cancel} key={key} onClick={onCancel}>Отмена</button>
              : <span key={key} />) :
              <button key={key} type="button" disabled={busy} onClick={() => void enter(key)}
                aria-label={key === 'Backspace' ? 'Стереть цифру' : key}>
                {key === 'Backspace' ? '⌫' : key}
              </button>)}
        </div>
      </div>
    </main>
  );
}
