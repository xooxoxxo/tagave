/**
 * The Integrity Lab's spectrogram (owner's pick, Track 4 §5 row 3, Direction
 * A): the stored 320×120 mini spectrogram, monochrome porcelain in light and
 * slate in dark, with labelled 16 kHz and 20 kHz dashed hairlines, the
 * measured cutoff as one dew hairline, and a stacked comparison below it
 * (where this file stops against where lossless and the usual encoders stop).
 *
 * The frame keeps its 8:3 ratio while the image loads or when no picture was
 * stored, so nothing below it moves.
 */
import { useState } from 'react';
import { hzFromTopPct, khz, percent, spectrogramTopHz, spectrumRows } from './integrityModel';
import styles from './SpectrogramPreview.module.css';

export interface SpectrogramPreviewProps {
  /** the PNG (GET …/files/:fileId/spectrogram); null when none is stored */
  src: string | null;
  /** the file's sample rate: the picture spans 0 Hz to its Nyquist (at most 22.05 kHz) */
  sampleRate: number | null;
  cutoffHz: number | null;
  confidence: number | null;
  /** what the picture is of, for its accessible name */
  trackLabel: string;
}

const GUIDES = [20_000, 16_000] as const;

export function SpectrogramPreview({ src, sampleRate, cutoffHz, confidence, trackLabel }: SpectrogramPreviewProps) {
  const [failed, setFailed] = useState(false);
  const top = spectrogramTopHz(sampleRate);
  const rows = spectrumRows(cutoffHz, sampleRate);
  const showImage = !!src && !failed;
  const alt = cutoffHz != null
    ? `Spectrogram of ${trackLabel}: energy stops at ${khz(cutoffHz)}, ${khz(top)} would be lossless`
    : `Spectrogram of ${trackLabel}`;

  return (
    <figure className={styles.figure}>
      <div className={styles.plot}>
        <div className={styles.frame} data-empty={showImage ? undefined : ''}>
          {showImage ? (
            <img className={styles.image} src={src} alt={alt} width={320} height={120} decoding="async" onError={() => setFailed(true)} />
          ) : (
            <p className={styles.empty}>No picture stored. tagave keeps one only for likely transcodes.</p>
          )}
          {GUIDES.filter((hz) => hz < top).map((hz) => (
            <span key={hz} className={styles.guide} style={{ top: `${hzFromTopPct(hz, top)}%` }} aria-hidden="true" />
          ))}
          {cutoffHz != null && cutoffHz < top && (
            <span className={styles.cutoff} style={{ top: `${hzFromTopPct(cutoffHz, top)}%` }} aria-hidden="true" />
          )}
        </div>
        <div className={styles.axis} aria-hidden="true">
          {GUIDES.every((hz) => top - hz > 3_000 || hz >= top) && <span className={styles.tick} data-edge="top" style={{ top: '0%' }}>{khz(top)}</span>}
          {GUIDES.filter((hz) => hz < top).map((hz) => (
            <span key={hz} className={styles.tick} style={{ top: `${hzFromTopPct(hz, top)}%` }}>{khz(hz).replace('.0 ', ' ')}</span>
          ))}
          <span className={styles.tick} data-edge="bottom" style={{ top: '100%' }}>0</span>
        </div>
      </div>

      <figcaption className={styles.caption}>
        <dl className={styles.stack}>
          {rows.map((row) => (
            <div key={row.key} className={styles.stackRow} data-measured={row.measured ? '' : undefined}>
              <dt>{row.label}</dt>
              <dd>
                <span className={styles.bar} aria-hidden="true">
                  <span className={styles.barFill} style={{ transform: `scaleX(${Math.min(1, row.hz / top)})` }} />
                </span>
                <span className={styles.value}>{row.value}</span>
              </dd>
            </div>
          ))}
          {confidence != null && (
            <div className={styles.stackRow}>
              <dt>Confidence</dt>
              <dd><span className={styles.value}>{percent(confidence)}</span></dd>
            </div>
          )}
        </dl>
      </figcaption>
    </figure>
  );
}
