import { useEffect, useId, useRef, useState } from 'react';
import styles from './ManualIosSaveModal.module.css';

export interface ManualIosSaveModalProps {
  blob: Blob;
  fileName: string;
  onClose: () => void;
}

export function ManualIosSaveModal({
  blob,
  fileName,
  onClose,
}: ManualIosSaveModalProps) {
  const titleId = useId();
  const hintId = useId();
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);

  useEffect(() => {
    const objectUrl = URL.createObjectURL(blob);
    setImageUrl(objectUrl);

    return () => {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // Игнорируем ошибку освобождения уже отозванного URL.
      }
    };
  }, [blob]);

  useEffect(() => {
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    closeBtnRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus();
      }
    };
  }, [onClose]);

  return (
    <div
      className={styles.backdrop}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={hintId}
    >
      <div className={styles.dialog}>
        <div className={styles.header}>
          <div className={styles.titleGroup}>
            <h2 id={titleId} className={styles.title}>
              Сохранение снимка
            </h2>
            <p className={styles.fileName}>{fileName}</p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            aria-label="Закрыть окно сохранения"
          >
            ✕
          </button>
        </div>

        <p id={hintId} className={styles.hint}>
          Удерживайте изображение, чтобы сохранить в «Фото» или отправить
        </p>

        <div className={styles.imageContainer}>
          {imageUrl ? (
            <img
              src={imageUrl}
              alt={`Снимок ${fileName} для ручного сохранения`}
              className={styles.image}
            />
          ) : null}
        </div>

        <div className={styles.footer}>
          <button
            type="button"
            className={styles.footerCloseBtn}
            onClick={onClose}
          >
            Закрыть
          </button>
        </div>
      </div>
    </div>
  );
}
