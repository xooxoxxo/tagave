/**
 * Direction A editorial Liner Notes & Credits + Sleeve & Booklet panel
 * (Living Liner §3.3 & §3.5).
 *
 * Renders on desktop as the right column (~38%) beside the tracklist when
 * `showAlbumLinerNotes` is enabled, and stacks cleanly below the tracklist on
 * mobile (<=900px) as its own flat hairline section. Also usable inside the
 * Album info drawer when the user disables the desktop 2-column layout.
 */
import { useMemo, useState } from 'react';
import type {
  AlbumCreditEntry,
  AlbumCreditGroup,
  AlbumCreditsResponse,
  AlbumSidecarsResponse,
  CreditRoleGroupView,
  ScanKind,
  SidecarBooklet,
  SidecarScan,
} from '@tagave/shared';
import { Link } from '@tanstack/react-router';
import styles from './AlbumLinerNotes.module.css';

export interface SleeveSlide {
  id: string;
  label: string;
  src: string;
  filename?: string;
}

export interface AlbumLinerNotesProps {
  credits: AlbumCreditsResponse | null | undefined;
  sidecars: AlbumSidecarsResponse | null | undefined;
  /** Primary front cover URL so the sleeve strip & lightbox include Front alongside Back/Inlay/Disc. */
  coverUrl?: string | null;
  albumTitle?: string;
  /** Total track count on the album (used to format full-album recording credits as `All tracks`). */
  totalTracks?: number | null;
  onOpenBooklet: (booklet: SidecarBooklet) => void;
  onOpenSleeve: (slides: SleeveSlide[], index: number) => void;
  /** Start expanded (for stories/tests). */
  defaultExpanded?: boolean;
  /** Compact mode omits section dividers when embedded inside a drawer tab. */
  embedded?: boolean;
}

const SCAN_KIND_LABEL: Record<ScanKind, string> = {
  back: 'Back',
  inlay: 'Inlay',
  tray: 'Tray',
  disc: 'Disc',
  booklet: 'Inner sleeve',
  other: 'Sleeve',
};

const SUMMARY_ROW_LABEL: Record<CreditRoleGroupView, string> = {
  producer: 'Produced by',
  mixing: 'Mixed by',
  mastering: 'Mastered by',
  engineer: 'Engineered by',
  studio: 'Recorded at',
  musician: 'Musicians',
  other: 'Artwork',
};

/** Display buckets combining mixing/mastering/engineer into Engineering & Mastering per brief. */
export interface DisplayCreditSection {
  key: string;
  label: string;
  entries: AlbumCreditEntry[];
}

export function groupCreditsForDisplay(groups: readonly AlbumCreditGroup[]): DisplayCreditSection[] {
  const buckets: Array<{ key: string; label: string; roles: readonly CreditRoleGroupView[] }> = [
    { key: 'production', label: 'Production', roles: ['producer'] },
    { key: 'engineering', label: 'Engineering & Mastering', roles: ['mixing', 'mastering', 'engineer'] },
    { key: 'studios', label: 'Studios', roles: ['studio'] },
    { key: 'performers', label: 'Performers', roles: ['musician'] },
    { key: 'artwork', label: 'Artwork & Liner notes', roles: ['other'] },
  ];

  const byRole = new Map<CreditRoleGroupView, AlbumCreditEntry[]>();
  for (const g of groups) {
    byRole.set(g.roleGroup, [...(byRole.get(g.roleGroup) ?? []), ...g.entries]);
  }

  return buckets
    .map((b) => ({
      key: b.key,
      label: b.label,
      entries: b.roles.flatMap((r) => byRole.get(r) ?? []),
    }))
    .filter((b) => b.entries.length > 0);
}

/** Format recording-level track positions into a quiet tabular badge (`Tracks 1, 4, 7` or `All tracks`). */
export function formatTrackPositions(positions: readonly number[], totalTracks?: number | null): string | null {
  if (positions.length === 0) return null;
  if (totalTracks && totalTracks > 1 && positions.length >= totalTracks) {
    return 'All tracks';
  }
  if (positions.length === 1) return `Track ${positions[0]}`;
  if (positions.length <= 5) return `Tracks ${positions.join(', ')}`;
  return `Tracks ${positions.slice(0, 4).join(', ')} +${positions.length - 4}`;
}

/** Human-readable file size for PDF booklets (e.g. `4.2 MB`, `840 KB`). */
export function formatFileSize(bytes: number | null | undefined): string | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/** Build a short caption for a booklet tile without redundant extension noise. */
export function bookletTileLabel(booklet: SidecarBooklet): string {
  const base = booklet.filename.replace(/\.pdf$/i, '').trim();
  if (!base || /^booklet$/i.test(base)) return 'Booklet PDF';
  return base.length > 22 ? `${base.slice(0, 20)}…` : base;
}

/** Build ordered gallery slides (Front cover first when present + extra scans). */
export function buildSleeveSlides(
  scans: readonly SidecarScan[],
  coverUrl?: string | null,
): SleeveSlide[] {
  const slides: SleeveSlide[] = [];
  if (coverUrl && scans.length > 0) {
    slides.push({ id: 'front-cover', label: 'Front', src: coverUrl });
  }
  const seenKindCount = new Map<string, number>();
  for (const s of scans) {
    const base = SCAN_KIND_LABEL[s.scanKind] ?? 'Sleeve';
    const next = (seenKindCount.get(base) ?? 0) + 1;
    seenKindCount.set(base, next);
    const label = next > 1 ? `${base} ${next}` : base;
    slides.push({
      id: s.id,
      label,
      src: s.contentUrl,
      filename: s.filename,
    });
  }
  return slides;
}

interface SummaryRow {
  roleGroup: CreditRoleGroupView;
  label: string;
  people: Array<{ key: string; name: string; artistId: string | null }>;
}

/** Build up to 4 calm Direction A summary rows (Produced by, Engineered by, Recorded at, Musicians). */
function buildSummaryRows(groups: readonly AlbumCreditGroup[]): {
  rows: SummaryRow[];
  totalEntries: number;
  shownCount: number;
} {
  const totalEntries = groups.reduce((acc, g) => acc + g.entries.length, 0);
  const preferredOrder: CreditRoleGroupView[] = [
    'producer',
    'engineer',
    'mixing',
    'mastering',
    'studio',
    'musician',
    'other',
  ];
  const rows: SummaryRow[] = [];
  let shownCount = 0;

  for (const rg of preferredOrder) {
    if (rows.length >= 4) break;
    const group = groups.find((g) => g.roleGroup === rg);
    if (!group || group.entries.length === 0) continue;

    // Deduplicate actors by artistId or lowercase name for the compact summary row
    const seen = new Set<string>();
    const unique: Array<{ key: string; name: string; artistId: string | null }> = [];
    for (const entry of group.entries) {
      const k = entry.artistId ?? entry.name.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      unique.push({ key: `${rg}:${k}`, name: entry.name, artistId: entry.artistId });
    }
    const maxPeople = rg === 'musician' ? 3 : 2;
    const clipped = unique.slice(0, maxPeople);
    shownCount += clipped.length;
    rows.push({
      roleGroup: rg,
      label: SUMMARY_ROW_LABEL[rg],
      people: clipped,
    });
  }

  return { rows, totalEntries, shownCount };
}

/** Check if an album has any liner notes (credits, PDF booklets, or extra scans). */
export function hasLinerNotesContent(
  credits: AlbumCreditsResponse | null | undefined,
  sidecars: AlbumSidecarsResponse | null | undefined,
): boolean {
  const hasCredits = (credits?.groups?.length ?? 0) > 0;
  const hasBooklets = (sidecars?.booklets?.length ?? 0) > 0;
  const hasScans = (sidecars?.scans?.length ?? 0) > 0;
  return hasCredits || hasBooklets || hasScans;
}

function CreditName({
  name,
  artistId,
  className,
}: {
  name: string;
  artistId: string | null;
  className?: string | undefined;
}) {
  if (!artistId) return <span className={className}>{name}</span>;
  return (
    <Link
      to="/artists/$artistId"
      params={{ artistId }}
      search={{ tab: 'credits' } as never}
      className={styles.personLink}
    >
      {name}
    </Link>
  );
}

function formatRoleDetail(entry: AlbumCreditEntry): string {
  const parts: string[] = [];
  if (entry.attributes.length > 0) {
    parts.push(entry.attributes.join(', '));
  } else if (entry.role) {
    parts.push(entry.role);
  }
  return parts.join(', ');
}

export function AlbumLinerNotes({
  credits,
  sidecars,
  coverUrl = null,
  albumTitle = 'Album',
  totalTracks = null,
  onOpenBooklet,
  onOpenSleeve,
  defaultExpanded = false,
  embedded = false,
}: AlbumLinerNotesProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  const groups = credits?.groups ?? [];
  const booklets = sidecars?.booklets ?? [];
  const scans = sidecars?.scans ?? [];

  const summary = useMemo(() => buildSummaryRows(groups), [groups]);
  const displaySections = useMemo(() => groupCreditsForDisplay(groups), [groups]);
  const slides = useMemo(() => buildSleeveSlides(scans, coverUrl), [scans, coverUrl]);

  const hiddenCount = Math.max(0, summary.totalEntries - summary.shownCount);
  const canExpand = hiddenCount > 0 || groups.some((g) => g.entries.some((e) => e.trackPositions.length > 0 || e.attributes.length > 0));
  const hasCredits = groups.length > 0;
  const hasMedia = booklets.length > 0 || slides.length > 0;

  if (!hasCredits && !hasMedia) return null;

  return (
    <aside
      className={embedded ? styles.embedded : styles.column}
      aria-label="Liner notes and credits"
      data-album-liner-notes=""
    >
      {hasCredits && (
        <section className={styles.block} aria-labelledby="liner-credits-heading">
          <h2 id="liner-credits-heading" className={styles.heading}>Liner notes &amp; credits</h2>

          {!expanded ? (
            <>
              <dl className={styles.summaryList}>
                {summary.rows.map((row) => (
                  <div key={row.roleGroup} className={styles.summaryRow}>
                    <dt className={styles.summaryLabel}>{row.label}</dt>
                    <dd className={styles.summaryValue}>
                      {row.people.map((person, idx) => (
                        <span key={person.key}>
                          <CreditName name={person.name} artistId={person.artistId} />
                          {idx < row.people.length - 1 && ', '}
                        </span>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
              {canExpand && (
                <button
                  type="button"
                  className={styles.expandToggle}
                  aria-expanded={false}
                  onClick={() => setExpanded(true)}
                >
                  {hiddenCount > 0
                    ? `+ ${hiddenCount} more ${hiddenCount === 1 ? 'credit' : 'credits'}`
                    : 'View full credits'}
                </button>
              )}
            </>
          ) : (
            <>
              <div className={styles.expandedGroups}>
                {displaySections.map((section) => (
                  <div key={section.key} className={styles.creditGroup}>
                    <h3 className={styles.groupHeading}>{section.label}</h3>
                    <ul className={styles.creditList}>
                      {section.entries.map((entry) => {
                        const trackBadge = formatTrackPositions(entry.trackPositions, totalTracks);
                        const detail = formatRoleDetail(entry);
                        return (
                          <li key={entry.id} className={styles.creditRow}>
                            <div className={styles.creditPrimary}>
                              <CreditName name={entry.name} artistId={entry.artistId} className={styles.plainName} />
                              {detail && <span className={styles.roleDetail}>{detail}</span>}
                            </div>
                            {trackBadge && <span className={styles.trackBadge}>{trackBadge}</span>}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </div>
              {canExpand && (
                <button
                  type="button"
                  className={styles.expandToggle}
                  aria-expanded={true}
                  onClick={() => setExpanded(false)}
                >
                  Show fewer credits
                </button>
              )}
            </>
          )}
        </section>
      )}

      {hasMedia && (
        <section className={styles.block} aria-labelledby="liner-sleeve-heading">
          <h2 id="liner-sleeve-heading" className={styles.heading}>Sleeve &amp; booklet</h2>
          <div className={styles.mediaStrip}>
            {booklets.map((booklet) => {
              const size = formatFileSize(booklet.sizeBytes);
              return (
                <button
                  key={booklet.id}
                  type="button"
                  className={styles.mediaTile}
                  onClick={() => onOpenBooklet(booklet)}
                  aria-label={`Open ${booklet.filename}${size ? `, ${size}` : ''}`}
                >
                  <span className={styles.bookletThumb} aria-hidden="true">
                    <svg viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="7" y="9" width="16" height="30" rx="2" />
                      <rect x="25" y="9" width="16" height="30" rx="2" />
                      <line x1="11" y1="16" x2="19" y2="16" />
                      <line x1="11" y1="21" x2="19" y2="21" />
                      <line x1="11" y1="26" x2="17" y2="26" />
                      <line x1="29" y1="16" x2="37" y2="16" />
                      <line x1="29" y1="21" x2="37" y2="21" />
                      <line x1="29" y1="26" x2="35" y2="26" />
                    </svg>
                    <span className={styles.pdfBadge}>PDF</span>
                  </span>
                  <span className={styles.tileLabel}>{bookletTileLabel(booklet)}</span>
                  {size && <span className={styles.tileSub}>{size}</span>}
                </button>
              );
            })}

            {slides.map((slide, idx) => (
              <button
                key={slide.id}
                type="button"
                className={styles.mediaTile}
                onClick={() => onOpenSleeve(slides, idx)}
                aria-label={`View ${slide.label} scan for ${albumTitle}`}
              >
                <span className={styles.scanThumb}>
                  <img src={slide.src} alt={`${albumTitle} ${slide.label}`} loading="lazy" />
                </span>
                <span className={styles.tileLabel}>{slide.label}</span>
              </button>
            ))}
          </div>
        </section>
      )}
    </aside>
  );
}
