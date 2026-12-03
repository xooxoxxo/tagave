/**
 * Duplicate Quality Advisor (Library care › Resolve gaps › Duplicates, Track
 * 4 §4.1, PR 3B): the two copies stacked spec by spec in one hairline table
 * (a row per measurement, a column per copy) and a deterministic
 * recommendation line. The keep and keep-both actions sit in the pane's
 * action bar; nothing here deletes or changes anything.
 */
import type { AdvisorCopy, AdvisorRecommendation } from './integrityModel';
import {
  accurateRipLabel, completenessLabel, drLabel, resolutionLabel, spectralLabel,
} from './integrityModel';
import styles from './DuplicateAdvisor.module.css';

export interface DuplicateAdvisorProps {
  copies: readonly [AdvisorCopy, AdvisorCopy];
  recommendation: AdvisorRecommendation;
  loading?: boolean;
  failed?: boolean;
  /** more than two copies exist; the advisor compares the first two */
  moreCopies?: number;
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
  { key: 'ar', label: 'AccurateRip', value: (c) => accurateRipLabel(c.accurateRip, c.accurateRipConfidence).replace(/^AccurateRip /, '').replace(/^\w/, (m) => m.toUpperCase()) },
  { key: 'art', label: 'Embedded art', value: (c) => (c.embeddedArt ? 'Yes' : 'No') },
  { key: 'plays', label: 'Plays', value: (c) => c.playCount.toLocaleString() },
];

export function DuplicateAdvisor({ copies, recommendation, loading = false, failed = false, moreCopies = 0 }: DuplicateAdvisorProps) {
  const keep = recommendation.keep?.albumId ?? null;
  return (
    <div className={styles.advisor}>
      <p className={styles.verdict} role="status" data-state={failed ? 'failed' : loading ? 'loading' : keep ? 'pick' : 'even'}>
        {failed
          ? 'Couldn’t load both copies. Try again.'
          : loading
            ? 'Comparing the copies…'
            : keep
              ? (<><span className={styles.keepTag}>Keep {recommendation.keep!.letter}</span><span>{recommendation.reasons.join(' · ')}</span></>)
              : recommendation.unmeasured
                ? 'Not measured enough to recommend one. Measure both copies, or pick one yourself.'
                : 'Too close to call. Keep both as versions, or pick one yourself.'}
      </p>
      <div className={styles.scroll} role="region" aria-label="Copies compared" tabIndex={0}>
        <table className={styles.table}>
          <caption className={styles.srOnly}>Duplicate copies compared</caption>
          <thead>
            <tr>
              <th scope="col" className={styles.specHead}><span className={styles.srOnly}>Measurement</span></th>
              {copies.map((c) => (
                <th key={c.albumId} scope="col" className={styles.copyHead} data-keep={c.albumId === keep ? '' : undefined}>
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
                  <td key={c.albumId} className={styles.cell} data-keep={c.albumId === keep ? '' : undefined}>
                    {loading ? <span className={styles.skeleton} aria-hidden="true" /> : row.value(c)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {moreCopies > 0 && (
        <p className={styles.hint}>
          {moreCopies === 1 ? 'One more copy' : `${moreCopies} more copies`} not shown. Keeping one of these two leaves the rest for the next comparison.
        </p>
      )}
    </div>
  );
}
