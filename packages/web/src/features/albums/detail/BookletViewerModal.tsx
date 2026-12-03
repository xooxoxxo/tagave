/**
 * PDF Booklet viewer (Living Liner §3.5):
 * - Desktop (>900px): Clean modal (`90vw`, max `1100px`, `--r-popover`) with
 *   slim header (`filename · size`, `Open in new tab`, `Download`, `Close`),
 *   graceful `202 Accepted` staging retry loop (`Retry-After`), and offline/error
 *   fallback states before mounting the sandboxed PDF `<iframe>`.
 * - Mobile (<=900px): Crisp bottom Sheet with `Open PDF` (new tab, native
 *   iOS/Android viewer) + `Download` directly — zero broken mobile PDF iframes.
 */
import { useCallback, useEffect, useState } from 'react';
import type { SidecarBooklet } from '@tagave/shared';
import { useMediaQuery } from '../../../lib/hooks/useMediaQuery';
import { Button, CloseIcon, IconButton } from '../../../ui/primitives';
import { Sheet } from '../../../ui/primitives/Sheet';
import { formatFileSize } from './AlbumLinerNotes';
import styles from './BookletViewerModal.module.css';

export type BookletLoadStatus = 'ready' | 'staging' | 'offline' | 'error';

export const BOOKLET_MOBILE_QUERY = '(max-width: 900px)';

export interface BookletViewerModalProps {
  booklet: SidecarBooklet | null;
  onClose: () => void;
  /** Override mobile layout detection (for Storybook & tests). */
  mobileOverride?: boolean;
  /** Initial load status override (skips network probe when provided, for Storybook & tests). */
  initialStatus?: BookletLoadStatus;
}

export function downloadUrlFor(contentUrl: string): string {
  return contentUrl.includes('?') ? `${contentUrl}&download=1` : `${contentUrl}?download=1`;
}

export function BookletViewerModal({
  booklet,
  onClose,
  mobileOverride,
  initialStatus,
}: BookletViewerModalProps) {
  const matchedMobile = useMediaQuery(BOOKLET_MOBILE_QUERY);
  const isMobile = mobileOverride ?? matchedMobile;

  const [status, setStatus] = useState<BookletLoadStatus>(() => {
    if (initialStatus) return initialStatus;
    return booklet?.ready ? 'ready' : 'staging';
  });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!booklet) return;
    if (initialStatus) {
      setStatus(initialStatus);
      return;
    }
    setStatus(booklet.ready ? 'ready' : 'staging');
    setAttempt(0);
  }, [booklet, initialStatus]);

  // Probe the content endpoint when not yet cached in sidecar_cache so 202 staging
  // and 503 offline NAS states render gracefully instead of raw JSON in an iframe.
  useEffect(() => {
    if (!booklet || initialStatus || isMobile || booklet.ready) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const probe = async () => {
      try {
        const res = await fetch(booklet.contentUrl, {
          method: 'GET',
          credentials: 'same-origin',
        });
        if (cancelled) return;
        if (res.status === 200 || res.status === 304) {
          setStatus('ready');
          return;
        }
        if (res.status === 202) {
          setStatus('staging');
          const retryAfter = Number(res.headers.get('retry-after') ?? '2');
          const delayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 10_000) : 2000;
          timer = setTimeout(() => {
            if (!cancelled) void probe();
          }, delayMs);
          return;
        }
        if (res.status === 503) {
          setStatus('offline');
          return;
        }
        setStatus('error');
      } catch {
        if (!cancelled) setStatus('error');
      }
    };

    void probe();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [booklet, initialStatus, isMobile, attempt]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    },
    [onClose],
  );

  useEffect(() => {
    if (!booklet || isMobile) return;
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [booklet, isMobile, handleKeyDown]);

  if (!booklet) return null;

  const size = formatFileSize(booklet.sizeBytes);
  const downloadHref = downloadUrlFor(booklet.contentUrl);

  if (isMobile) {
    return (
      <Sheet open onOpenChange={(open) => { if (!open) onClose(); }} side="bottom" title={booklet.filename}>
        <div className={styles.mobileSheet} data-booklet-sheet="">
          <div className={styles.mobileHeader}>
            <div className={styles.mobileTitleBlock}>
              <h2 className={styles.mobileTitle}>{booklet.filename}</h2>
              <p className={styles.mobileMeta}>
                PDF booklet{size ? ` · ${size}` : ''}
              </p>
            </div>
            <IconButton variant="quiet" size="sm" label="Close" onClick={onClose}>
              <CloseIcon />
            </IconButton>
          </div>
          <p className={styles.mobileNote}>
            Opens in your device PDF viewer for crisp zooming and page navigation.
          </p>
          <div className={styles.mobileActions}>
            <a
              href={booklet.contentUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.primaryLink}
              onClick={onClose}
            >
              Open PDF
            </a>
            <a
              href={downloadHref}
              download={booklet.filename}
              className={styles.secondaryLink}
            >
              Download
            </a>
          </div>
        </div>
      </Sheet>
    );
  }

  return (
    <div
      className={styles.scrim}
      role="presentation"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="booklet-modal-title"
        data-booklet-modal=""
      >
        <header className={styles.header}>
          <div className={styles.titleMeta}>
            <h2 id="booklet-modal-title" className={styles.title}>{booklet.filename}</h2>
            {size && <span className={styles.size}>{size}</span>}
          </div>
          <div className={styles.headerActions}>
            <a
              href={booklet.contentUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.headerLink}
            >
              Open in new tab
            </a>
            <a
              href={downloadHref}
              download={booklet.filename}
              className={styles.headerLink}
            >
              Download
            </a>
            <IconButton variant="quiet" size="sm" label="Close booklet" onClick={onClose}>
              <CloseIcon />
            </IconButton>
          </div>
        </header>

        <div className={styles.body}>
          {status === 'ready' && (
            <iframe
              className={styles.frame}
              src={booklet.contentUrl}
              title={booklet.filename}
            />
          )}

          {status === 'staging' && (
            <div className={styles.stateBox} role="status" aria-live="polite">
              <span className={styles.spinner} aria-hidden="true" />
              <p className={styles.stateTitle}>Preparing booklet…</p>
              <p className={styles.stateDetail}>Reading this PDF from your music folder. It will appear automatically.</p>
            </div>
          )}

          {status === 'offline' && (
            <div className={styles.stateBox} role="alert">
              <p className={styles.stateTitle}>Music folder is offline</p>
              <p className={styles.stateDetail}>Reconnect the drive or NAS holding this album, then try again.</p>
              <div className={styles.stateActions}>
                <Button variant="secondary" size="sm" onClick={() => { setStatus('staging'); setAttempt((n) => n + 1); }}>
                  Try again
                </Button>
              </div>
            </div>
          )}

          {status === 'error' && (
            <div className={styles.stateBox} role="alert">
              <p className={styles.stateTitle}>Could not preview this booklet</p>
              <p className={styles.stateDetail}>You can retry here or open the PDF directly in a new tab.</p>
              <div className={styles.stateActions}>
                <Button variant="secondary" size="sm" onClick={() => { setStatus('staging'); setAttempt((n) => n + 1); }}>
                  Try again
                </Button>
                <a
                  href={booklet.contentUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.headerLink}
                >
                  Open in new tab
                </a>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
