/**
 * Labels index page (`/labels`, Living Liner §3.4):
 * Lightweight searchable hairline index of record labels present in the library,
 * linking directly to each `/labels/$labelId` catalogue page.
 */
import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import { PageShell, SearchField, SegmentedControl } from '../../ui/primitives';
import { labelCountryName, labelYearSpan } from './LabelPage';
import { useLabelsList } from './useLabels';
import styles from './LabelsIndexPage.module.css';

export function LabelsIndexPage() {
  const { libraryId } = useCurrentLibrary();
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<'albums' | 'name'>('albums');
  const { data, isLoading, isError } = useLabelsList(libraryId, { q, sort, limit: 200 });

  return (
    <PageShell title="Labels">
      <div className={styles.page}>
        <div className={styles.toolbar}>
          <SearchField
            label="Filter labels"
            placeholder="Filter labels…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className={styles.search}
          />
          <SegmentedControl<'albums' | 'name'>
            size="sm"
            label="Sort labels"
            value={sort}
            onChange={setSort}
            options={[
              { value: 'albums', label: 'Most albums' },
              { value: 'name', label: 'Name A–Z' },
            ]}
          />
        </div>

        {isError && <p className={styles.muted} role="alert">Couldn’t load labels.</p>}
        {isLoading && !data && <p className={styles.muted}>Loading labels…</p>}
        {data && data.items.length === 0 && (
          <p className={styles.muted}>
            {q.trim() ? `No labels matching "${q.trim()}".` : 'No record labels indexed yet.'}
          </p>
        )}

        {data && data.items.length > 0 && (
          <ul className={styles.list}>
            {data.items.map((label) => {
              const country = labelCountryName(label.country);
              const span = labelYearSpan(label.yearFrom, label.yearTo);
              const meta = [country, span].filter(Boolean).join(' · ');
              return (
                <li key={label.id} className={styles.row}>
                  <Link
                    to="/labels/$labelId"
                    params={{ labelId: label.id }}
                    className={styles.rowLink}
                  >
                    <span className={styles.name} dir="auto">{label.name}</span>
                    {meta && <span className={styles.meta}>{meta}</span>}
                    <span className={styles.count}>
                      {label.albumCount} {label.albumCount === 1 ? 'album' : 'albums'}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </PageShell>
  );
}
