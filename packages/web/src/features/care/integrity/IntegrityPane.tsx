/**
 * Library care › Resolve gaps, right studio pane for the Integrity Lab's
 * quality gaps (Track 4 §4.1, PR 3B):
 *
 *   suspect_transcode  the album's measurements, the suspect tracks as a
 *                      hairline list, and the selected track's spectrogram
 *                      with its stacked spectrum comparison
 *   corrupt_audio      the measurements and each file that failed to decode,
 *                      with the decoder's words
 *
 * A pure view: AttentionPage's container fetches GET …/albums/:id/integrity.
 * Measurements are per file, so the lists show one row per file (a cue-sheet
 * album's single file once, with its track count).
 */
import { useId, useState } from 'react';
import type { AlbumIntegrityResponse, TrackIntegrityView } from '@tagave/shared';
import {
  accurateRipLabel, corruptTracks, dbtp, drLabel, fileLabel, gainDb, integrityLabel, khz, lufs, perFile, suspectTracks,
} from './integrityModel';
import { SpectrogramPreview } from './SpectrogramPreview';
import styles from './IntegrityPane.module.css';

export type IntegrityFlag = 'suspect_transcode' | 'corrupt_audio';

export function isIntegrityFlag(flag: string | undefined | null): flag is IntegrityFlag {
  return flag === 'suspect_transcode' || flag === 'corrupt_audio';
}

export interface IntegrityPaneProps {
  flag: IntegrityFlag;
  data: AlbumIntegrityResponse | undefined;
  loading?: boolean;
  failed?: boolean;
  /** the spectrogram's URL for a track; the API's own by default */
  spectrogramSrc?: (t: TrackIntegrityView) => string | null;
  /** first selected suspect track (stories) */
  initialFileId?: string | null;
}

function Facts({ data }: { data: AlbumIntegrityResponse }) {
  const s = data.summary;
  return (
    <dl className={styles.facts}>
      <div><dt>Dynamic range</dt><dd>{drLabel(s.albumDrScore)}</dd></div>
      <div><dt>Loudness</dt><dd>{lufs(s.avgLufsIntegrated)}</dd></div>
      <div><dt>True peak</dt><dd>{dbtp(s.maxTruePeakDbtp)}</dd></div>
      <div><dt>Album gain</dt><dd>{gainDb(s.rgAlbumGainDb)}</dd></div>
      <div><dt>Rip log</dt><dd>{accurateRipLabel(s.accurateRipStatus, s.accurateRipConfidence)}</dd></div>
    </dl>
  );
}

export function IntegrityPane({ flag, data, loading = false, failed = false, spectrogramSrc, initialFileId = null }: IntegrityPaneProps) {
  const [picked, setPicked] = useState<string | null>(initialFileId);
  const id = useId();

  if (!data) {
    return (
      <div className={styles.placeholder} data-state={failed ? 'failed' : 'loading'}>
        <p className={styles.muted} role={failed ? 'alert' : undefined}>
          {failed ? 'Couldn’t load the measurements. Try again.' : loading ? 'Loading measurements…' : 'Not measured yet.'}
        </p>
      </div>
    );
  }

  if (flag === 'corrupt_audio') {
    const bad = corruptTracks(data.tracks);
    return (
      <div className={styles.pane}>
        <Facts data={data} />
        <section className={styles.section} aria-labelledby={`${id}-corrupt`}>
          <div className={styles.sectionHead}>
            <h3 id={`${id}-corrupt`} className={styles.sectionLabel}>Files that fail to decode</h3>
            <span className={styles.sectionMeta}>{bad.length} of {perFile(data.tracks).length}</span>
          </div>
          <ul className={styles.list}>
            {bad.map((t) => (
              <li key={t.fileId} className={styles.corruptRow}>
                <span className={styles.rowTitle}>{fileLabel(t)}</span>
                <span className={styles.rowMeta}>{integrityLabel(t.integrityStatus)}</span>
                {t.integrityError && <code className={styles.error}>{t.integrityError}</code>}
              </li>
            ))}
          </ul>
          <p className={styles.hint}>Re-rip or replace these files. Nothing is deleted for you.</p>
        </section>
      </div>
    );
  }

  const suspects = suspectTracks(data.tracks);
  const active = suspects.find((t) => t.fileId === picked) ?? suspects[0] ?? null;
  const src = active ? (spectrogramSrc ? spectrogramSrc(active) : active.spectrogramUrl) : null;

  return (
    <div className={styles.pane}>
      {active && (
        <section className={styles.section} aria-labelledby={`${id}-spectrum`}>
          <div className={styles.sectionHead}>
            <h3 id={`${id}-spectrum`} className={styles.sectionLabel}>Spectrum</h3>
            <span className={styles.sectionMeta}>{fileLabel(active)}</span>
          </div>
          <SpectrogramPreview
            key={active.fileId}
            src={active.hasSpectrogram ? src : null}
            sampleRate={active.sampleRate}
            cutoffHz={active.spectralCutoffHz}
            confidence={active.spectralConfidence}
            trackLabel={fileLabel(active)}
          />
        </section>
      )}

      {suspects.length > 1 && (
        <section className={styles.section} aria-labelledby={`${id}-suspects`}>
          <div className={styles.sectionHead}>
            <h3 id={`${id}-suspects`} className={styles.sectionLabel}>Likely transcodes</h3>
            <span className={styles.sectionMeta}>{suspects.length} of {perFile(data.tracks).length}</span>
          </div>
          <ul className={styles.list}>
            {suspects.map((t) => (
              <li key={t.fileId}>
                <button
                  type="button"
                  className={styles.pickRow}
                  aria-pressed={t.fileId === active?.fileId}
                  onClick={() => setPicked(t.fileId)}
                >
                  <span className={styles.rowTitle}>{fileLabel(t)}</span>
                  <span className={styles.rowMeta}>stops at {khz(t.spectralCutoffHz)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <Facts data={data} />
      <p className={styles.hint}>A sharp shelf near 16 or 20 kHz is what a lossy encoder leaves behind. Old masters and lo-fi recordings can roll off early too.</p>
    </div>
  );
}
