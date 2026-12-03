/**
 * Artist page `Credits` tab (Living Liner §3.3):
 * Flat role-group filter chips (`All`, `Producer`, `Mixing`, `Mastering`,
 * `Engineer`, `Studio`, `Musician`, `Artwork`) and chronological hairline album
 * rows with role captions linking directly to `/albums/$albumId`.
 */
import type { CreditRoleGroupView, PersonCreditsResponse } from '@tagave/shared';
import { Link } from '@tanstack/react-router';
import { CoverArt } from '../../ui/primitives';
import styles from './PersonCreditsTab.module.css';

export const CREDIT_ROLE_CHIPS: ReadonlyArray<{ value: CreditRoleGroupView; label: string }> = [
  { value: 'producer', label: 'Producer' },
  { value: 'mixing', label: 'Mixing' },
  { value: 'mastering', label: 'Mastering' },
  { value: 'engineer', label: 'Engineer' },
  { value: 'studio', label: 'Studio' },
  { value: 'musician', label: 'Musician' },
  { value: 'other', label: 'Artwork' },
];

export interface PersonCreditsViewProps {
  data: PersonCreditsResponse;
  activeRole: CreditRoleGroupView | null;
  onSelectRole: (role: CreditRoleGroupView | null) => void;
  loading?: boolean;
}

/** Total unique credited albums across all role groups. */
export function totalPersonCredits(data: PersonCreditsResponse | undefined): number {
  if (!data) return 0;
  return data.total;
}

export function PersonCreditsView({
  data,
  activeRole,
  onSelectRole,
  loading = false,
}: PersonCreditsViewProps) {
  const availableChips = CREDIT_ROLE_CHIPS.filter(
    (c) => (data.countsByRoleGroup[c.value] ?? 0) > 0 || activeRole === c.value,
  );
  const allCount = activeRole === null ? data.total : undefined;

  return (
    <section className={styles.wrap} aria-label="Album credits" data-artist-credits="">
      {availableChips.length > 0 && (
        <div className={styles.chips} role="group" aria-label="Filter credits by role">
          <button
            type="button"
            className={activeRole === null ? styles.chipActive : styles.chip}
            aria-pressed={activeRole === null}
            onClick={() => onSelectRole(null)}
          >
            All{allCount !== undefined ? <span className={styles.chipCount}>{allCount}</span> : null}
          </button>
          {availableChips.map((chip) => {
            const count = data.countsByRoleGroup[chip.value] ?? 0;
            const active = activeRole === chip.value;
            return (
              <button
                key={chip.value}
                type="button"
                className={active ? styles.chipActive : styles.chip}
                aria-pressed={active}
                onClick={() => onSelectRole(active ? null : chip.value)}
              >
                {chip.label}
                {count > 0 && <span className={styles.chipCount}>{count}</span>}
              </button>
            );
          })}
        </div>
      )}

      {data.items.length === 0 ? (
        <p className={styles.empty}>
          {loading ? 'Loading credits…' : 'No albums match this role filter.'}
        </p>
      ) : (
        <ul className={styles.list} aria-busy={loading || undefined}>
          {data.items.map((item) => (
            <li key={item.albumId} className={styles.row}>
              <Link
                to="/albums/$albumId"
                params={{ albumId: item.albumId }}
                className={styles.rowLink}
              >
                <span className={styles.year}>{item.year ?? 'Unknown'}</span>
                <span className={styles.cover}>
                  <CoverArt src={item.coverUrl} title={item.title} compact />
                </span>
                <span className={styles.main}>
                  <span className={styles.title} dir="auto">{item.title}</span>
                  <span className={styles.artist} dir="auto">{item.artistCredit}</span>
                </span>
                <span className={styles.roles}>{item.roles.join(' · ')}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
