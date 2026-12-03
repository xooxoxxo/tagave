/**
 * Sleeve Scan Gallery Lightbox (Living Liner §3.5):
 * Keyboard-navigable (`ArrowLeft` / `ArrowRight` / `Escape`), zoom toggle,
 * bottom thumbnail strip, and horizontal swipe gesture on touch devices.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { CloseIcon, IconButton } from '../../../ui/primitives';
import type { SleeveSlide } from './AlbumLinerNotes';
import styles from './SleeveGallery.module.css';

export interface SleeveGalleryProps {
  slides: readonly SleeveSlide[];
  index: number;
  albumTitle?: string;
  onIndexChange: (nextIndex: number) => void;
  onClose: () => void;
}

const SWIPE_THRESHOLD_PX = 42;

export function SleeveGallery({
  slides,
  index,
  albumTitle = 'Album',
  onIndexChange,
  onClose,
}: SleeveGalleryProps) {
  const [zoomed, setZoomed] = useState(false);
  const touchStartX = useRef<number | null>(null);

  const safeIndex = Math.max(0, Math.min(index, Math.max(0, slides.length - 1)));
  const current = slides[safeIndex];
  const canPrev = slides.length > 1 && safeIndex > 0;
  const canNext = slides.length > 1 && safeIndex < slides.length - 1;

  const goPrev = useCallback(() => {
    if (!canPrev) return;
    setZoomed(false);
    onIndexChange(safeIndex - 1);
  }, [canPrev, onIndexChange, safeIndex]);

  const goNext = useCallback(() => {
    if (!canNext) return;
    setZoomed(false);
    onIndexChange(safeIndex + 1);
  }, [canNext, onIndexChange, safeIndex]);

  useEffect(() => {
    setZoomed(false);
  }, [safeIndex]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        goPrev();
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        goNext();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [goNext, goPrev, onClose]);

  if (!current) return null;

  return (
    <div
      className={styles.scrim}
      role="presentation"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-label={`${albumTitle} sleeve gallery`}
        data-sleeve-gallery=""
      >
        <header className={styles.header}>
          <div className={styles.caption}>
            <span className={styles.slideLabel}>{current.label}</span>
            {slides.length > 1 && (
              <span className={styles.counter}>{safeIndex + 1} / {slides.length}</span>
            )}
          </div>
          <div className={styles.controls}>
            <button
              type="button"
              className={zoomed ? styles.zoomBtnActive : styles.zoomBtn}
              aria-pressed={zoomed}
              onClick={() => setZoomed((z) => !z)}
            >
              {zoomed ? 'Fit' : 'Zoom 2x'}
            </button>
            <IconButton variant="quiet" size="sm" label="Close gallery" onClick={onClose}>
              <CloseIcon />
            </IconButton>
          </div>
        </header>

        <div
          className={styles.stage}
          onTouchStart={(e) => {
            if (zoomed) return;
            touchStartX.current = e.changedTouches[0]?.clientX ?? null;
          }}
          onTouchEnd={(e) => {
            if (zoomed || touchStartX.current === null) return;
            const endX = e.changedTouches[0]?.clientX ?? touchStartX.current;
            const delta = endX - touchStartX.current;
            touchStartX.current = null;
            if (delta > SWIPE_THRESHOLD_PX) goPrev();
            else if (delta < -SWIPE_THRESHOLD_PX) goNext();
          }}
        >
          {slides.length > 1 && (
            <button
              type="button"
              className={styles.navPrev}
              disabled={!canPrev}
              aria-label="Previous sleeve scan"
              onClick={goPrev}
            >
              ‹
            </button>
          )}

          <div className={zoomed ? styles.imageWrapZoomed : styles.imageWrap}>
            <img
              src={current.src}
              alt={`${albumTitle} ${current.label}`}
              className={zoomed ? styles.imageZoomed : styles.image}
              onClick={() => setZoomed((z) => !z)}
            />
          </div>

          {slides.length > 1 && (
            <button
              type="button"
              className={styles.navNext}
              disabled={!canNext}
              aria-label="Next sleeve scan"
              onClick={goNext}
            >
              ›
            </button>
          )}
        </div>

        {slides.length > 1 && (
          <div className={styles.strip} role="tablist" aria-label="Sleeve scans">
            {slides.map((slide, idx) => (
              <button
                key={slide.id}
                type="button"
                role="tab"
                aria-selected={idx === safeIndex}
                className={idx === safeIndex ? styles.thumbActive : styles.thumb}
                onClick={() => onIndexChange(idx)}
              >
                <img src={slide.src} alt={slide.label} />
                <span className={styles.thumbCaption}>{slide.label}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
