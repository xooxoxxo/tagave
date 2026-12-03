/**
 * Label Catalogue page (`/labels/$labelId`, Living Liner §3.4):
 * - Editorial header: Label name (`Urbanist 300 30px`), quiet metadata line
 *   (`United Kingdom · 42 albums · 1989–2024`), right-aligned secondary
 *   `Open in Albums` button (`/albums?label=<name>`).
 * - Compact format summary hairline (`38 Lossless · 4 Lossy`, 6px status dots,
 *   zero pie charts).
 * - Chronological hairline catalogue list featuring monospace tabular catalog
 *   numbers prominently beside year, sleeve thumbnail, title, artist, and
 *   format, with a clean sort toggle (`Year` | `Catalog #` | `Artist`).
 */
import { useState } from 'react';
import type { LabelDetailResponse, LabelFormatCount } from '@tagave/shared';
import { Link, useParams } from '@tanstack/react-router';
import { isNotFound, NotFoundPage } from '../../app/shell/NotFound';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import { Button, CoverArt, LinkButton, PageShell, SegmentedControl } from '../../ui/primitives';
import { useLabelDetail, type LabelCatalogueSort } from './useLabels';
import styles from './LabelPage.module.css';

const regionNames =
  typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
    ? new Intl.DisplayNames(['en'], { type: 'region' })
    : null;

export function labelCountryName(code: string | null | undefined): string | null {
  if (!code) return null;
  const upper = code.trim().toUpperCase();
  if (!upper) return null;
  if (upper === 'XW') return 'Worldwide';
  if (upper === 'XE') return 'Europe';
  try {
    return regionNames?.of(upper) ?? upper;
  } catch {
    return upper;
  }
}

export function labelYearSpan(yearFrom: number | null, yearTo: number | null): string | null {
  if (yearFrom == null && yearTo == null) return null;
  if (yearFrom != null && yearTo != null) {
    return yearFrom === yearTo ? String(yearFrom) : `${yearFrom}–${yearTo}`;
  }
  return String(yearFrom ?? yearTo);
}

const FORMAT_LABELS: Record<string, string> = {
  lossless: 'Lossless',
  mixed: 'Mixed',
  lossy: 'Lossy',
};

function formatDotClass(format: string): string {
  if (format === 'lossless') return styles.dotOk!;
  if (format === 'mixed') return styles.dotWarn!;
  return styles.dotMuted!;
}

export function formatSummaryItems(formats: readonly LabelFormatCount[]): Array<{ key: string; label: string; count: number; dotClass: string }> {
  return formats
    .filter((f) => f.count > 0)
    .map((f) => ({
      key: f.format,
      label: FORMAT_LABELS[f.format.toLowerCase()] ?? f.format,
      count: f.count,
      dotClass: formatDotClass(f.format.toLowerCase()),
    }));
}

export interface LabelPageViewProps {
  data: LabelDetailResponse;
  sort: LabelCatalogueSort;
  onSortChange: (next: LabelCatalogueSort) => void;
  fetching?: boolean;
}

export function LabelPageView({ data, sort, onSortChange, fetching = false }: LabelPageViewProps) {
  const country = labelCountryName(data.label.country);
  const span = labelYearSpan(data.yearFrom, data.yearTo);
  const albumCountText = `${data.albumCount} ${data.albumCount === 1 ? 'album' : 'albums'}`;
  const metaParts = [country, albumCountText, span].filter((x): x is string => Boolean(x));
  const formatItems = formatSummaryItems(data.formats);

  return (
    <div className={styles.page} data-label-page="">
      <header className={styles.header}>
        <div className={styles.headerText}>
          <p className={styles.kicker}>Label catalogue</p>
          <h1 className={styles.title} dir="auto">{data.label.name}</h1>
          <p className={styles.meta}>{metaParts.join(' · ')}</p>
        </div>
        <div className={styles.headerActions}>
          <LinkButton
            variant="secondary"
            size="sm"
            to="/albums"
            search={{ label: [data.label.name] } as never}
          >
            Open in Albums
          </LinkButton>
        </div>
      </header>

      <div className={styles.controlsBar}>
        <div className={styles.formatStrip} aria-label="Format distribution">
          {formatItems.length > 0 ? (
            formatItems.map((item, idx) => (
              <span key={item.key} className={styles.formatItem}>
                {idx > 0 && <span className={styles.sep} aria-hidden="true">·</span>}
                <span className={item.dotClass} aria-hidden="true" />
                <span>{item.count.toLocaleString()} {item.label}</span>
              </span>
            ))
          ) : (
            <span className={styles.muted}>No owned albums</span>
          )}
        </div>

        <SegmentedControl<LabelCatalogueSort>
          size="sm"
          label="Sort catalogue"
          value={sort}
          onChange={onSortChange}
          options={[
            { value: 'year', label: 'Year' },
            { value: 'catalog', label: 'Catalog #' },
            { value: 'artist', label: 'Artist' },
          ]}
        />
      </div>

      {data.albums.length === 0 ? (
        <p className={styles.empty}>No albums from this label are currently in your library.</p>
      ) : (
        <div className={styles.catalogue} aria-busy={fetching || undefined}>
          <div className={styles.tableHead} aria-hidden="true">
            <span>Catalog #</span>
            <span>Year</span>
            <span />
            <span>Release</span>
            <span className={styles.colFormatHead}>Format</span>
          </div>
          <ul className={styles.list}>
            {data.albums.map((album) => (
              <li key={album.id} className={styles.row}>
                <Link
                  to="/albums/$albumId"
                  params={{ albumId: album.id }}
                  className={styles.rowLink}
                >
                  <span className={album.catalogNumber ? styles.catno : styles.catnoEmpty}>
                    {album.catalogNumber ?? 'Unnumbered'}
                  </span>
                  <span className={styles.year}>{album.year ?? 'Unknown'}</span>
                  <span className={styles.cover}>
                    <CoverArt src={album.coverUrl} title={album.title} compact />
                  </span>
                  <span className={styles.albumInfo}>
                    <span className={styles.albumTitle} dir="auto">{album.title}</span>
                    <span className={styles.albumArtist} dir="auto">{album.artistCredit}</span>
                  </span>
                  <span className={styles.format}>{album.formatSummary}</span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function LabelPage() {
  const { labelId } = useParams({ from: '/layout/labels/$labelId' });
  const { libraryId } = useCurrentLibrary();
  const [sort, setSort] = useState<LabelCatalogueSort>('year');
  const { data, isLoading, isFetching, isError, error, refetch } = useLabelDetail(libraryId, labelId, sort);

  if (isError && isNotFound(error)) {
    return <NotFoundPage title="Label not found" to="/albums" label="Back to albums" />;
  }
  if (isError) {
    return (
      <PageShell back title="Couldn’t load this label" barTitle={null}>
        <div className={styles.errorBox} role="alert">
          <p>Try again, or return to your albums.</p>
          <Button variant="secondary" size="sm" onClick={() => void refetch()}>Try again</Button>
        </div>
      </PageShell>
    );
  }
  if (isLoading || !data) {
    return <PageShell back title={<span className={styles.muted}>Loading label…</span>} barTitle={null}>{null}</PageShell>;
  }

  return (
    <PageShell back title={null} barTitle={data.label.name}>
      <LabelPageView
        data={data}
        sort={sort}
        onSortChange={setSort}
        fetching={isFetching}
      />
    </PageShell>
  );
}
