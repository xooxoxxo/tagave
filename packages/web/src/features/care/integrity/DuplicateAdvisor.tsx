/**
 * Duplicate Quality Advisor (Library care › Resolve gaps › Duplicates, Track
 * 4 §4.1, PR 3B): the two copies stacked spec by spec in one hairline table
 * (a row per measurement, a column per copy). It compares; it does not pick.
 * Copies on one release group can be different editions (a deluxe with
 * bonus tracks), so which one to keep is the owner's call, made in the
 * pane's action bar. Nothing here deletes or changes anything.
 */
import { Button } from '../../../ui/primitives';
import type { AdvisorCopy } from './integrityModel';
import {
  accurateRipLabel, completenessLabel, decodeLabel, drLabel, fullyMeasured, resolutionLabel, spectralLabel,
} from './integrityModel';
import styles from './DuplicateAdvisor.module.css';

export interface DuplicateAdvisorProps {
  copies: readonly [AdvisorCopy, AdvisorCopy];
  loading?: boolean;
  failed?: boolean;
  /** more than two copies exist; the advisor compares the first two */
  moreCopies?: number;
  /** measure both copies (loudness, spectrum and a decode check); absent for a viewer who cannot */
  onMeasure?: (() => void) | undefined;
  /** a measurement of either copy is queued or running */
  measuring?: boolean;
}

interface SpecRow {
  key: string;
  label: string;
  value: (c: AdvisorCopy) => string;
}

const ROWS: SpecRow[] = [
  { key: 'format', label: 'Codec · bits · rate', value: resolutionLabel },
  { key: 'tracks', label: 'Tracks', value: completenessLabel },
  { key: 'dr', label: 'Dynamic range', value: (c) => drLabel(c.drScore) },
  { key: 'spectral', label: 'Spectrum', value: spectralLabel },
  { key: 'decode', label: 'Decode check', value: decodeLabel },
  { key: 'ar', label: 'AccurateRip', value: (c) => accurateRipLabel(c.accurateRip, c.accurateRipConfidence).replace(/^AccurateRip /, '').replace(/^\w/, (m) => m.toUpperCase()) },
  { key: 'art', label: 'Embedded art', value: (c) => (c.embeddedArt ? 'Yes' : 'No') },
  { key: 'plays', label: 'Your plays', value: (c) => c.playCount.toLocaleString() },
];

export function DuplicateAdvisor({ copies, loading = false, failed = false, moreCopies = 0, onMeasure, measuring = false }: DuplicateAdvisorProps) {
  const stale = copies.filter((c) => c.staleTracks > 0).map((c) => c.letter);
  const needsMeasuring = !loading && !failed && copies.some((c) => !fullyMeasured(c));
  return (
    <div className={styles.advisor}>
      <p className={styles.verdict} role="status" data-state={failed ? 'failed' : loading ? 'loading' : 'even'}>
        {failed
          ? 'Couldn’t load both copies. Try again.'
          : loading
            ? 'Comparing the copies…'
            : 'Two copies of this album. Compare them and keep the one you want; editions can differ in tracks, so check before removing one.'}
      </p>
      <div className={styles.scroll} role="region" aria-label="Copies compared" tabIndex={0}>
        <table className={styles.table}>
          <caption className={styles.srOnly}>Duplicate copies compared</caption>
          <thead>
            <tr>
              <th scope="col" className={styles.specHead}><span className={styles.srOnly}>Measurement</span></th>
              {copies.map((c) => (
                <th key={c.albumId} scope="col" className={styles.copyHead}>
                  <span className={styles.copyLetter}>Copy {c.letter}</span>
                  <span className={styles.copyFolder} title={c.folder ?? undefined}>{c.folder ?? 'Unknown folder'}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ROWS.map((row) => (
              <tr key={row.key}>
                <th scope="row" className={styles.spec}>{row.label}</th>
                {copies.map((c) => (
                  <td key={c.albumId} className={styles.cell}>
                    {loading ? <span className={styles.skeleton} aria-hidden="true" /> : row.value(c)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {stale.length > 0 && (
        <p className={styles.hint}>
          {stale.length === 2 ? 'Both copies were' : `Copy ${stale[0]} was`} measured before {stale.length === 2 ? 'their' : 'its'} files changed. Those results are left out until it is measured again.
        </p>
      )}
      {(needsMeasuring || measuring) && onMeasure && (
        <div className={styles.measure}>
          <Button variant="secondary" size="sm" loading={measuring} disabled={measuring} onClick={onMeasure}>
            {measuring ? 'Measuring both copies' : 'Measure both copies'}
          </Button>
          <span className={styles.hint}>Loudness, spectrum and a full decode check, in the background.</span>
        </div>
      )}
      {moreCopies > 0 && (
        <p className={styles.hint}>
          {moreCopies === 1 ? 'One more copy' : `${moreCopies} more copies`} not shown. Keeping one of these two leaves the rest for the next comparison.
        </p>
      )}
    </div>
  );
}
