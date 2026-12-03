/**
 * Compact inline editions dropdown pill rendered right inside the album hero
 * metadata row when `versions.totalCount >= 2` (owner's locked deviation #2:
 * NO horizontal scrolling versions bar).
 *
 * Clicking opens a flat matte popover comparing all owned digital (`local_albums`)
 * and physical (`collection_items`) editions with format, year, label/catalog #,
 * `Preferred ✓` indicator, one-click digital switching, an editor/owner
 * `Set preferred` action, and quiet DR14 / AccurateRip marks once a copy was
 * measured (Track 4 §4.1).
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { OwnedDigitalVersion, OwnedPhysicalVersion, OwnedVersionsResponse } from '@tagave/shared';
import { Link } from '@tanstack/react-router';
import { ChevronDownIcon } from '../../../ui/primitives';
import { IntegrityBadges, hasIntegrityBadges } from '../../care/integrity/IntegrityBadges';
import styles from './AlbumVersionsMenu.module.css';

export interface AlbumVersionsMenuProps {
  versions: OwnedVersionsResponse;
  /** Whether the caller can mark an edition preferred (`library.edit`). */
  canEdit?: boolean;
  /** Called when the user clicks `Set preferred` on a non-preferred digital edition. */
  onPrefer?: (albumId: string) => void;
  /** Album ID currently being marked preferred, if any. */
  preferringId?: string | null;
  /** Optional override for navigation in stories/tests instead of router Links. */
  onSelectDigital?: (albumId: string) => void;
  /** Optional initial open state (for Storybook reference stories). */
  defaultOpen?: boolean;
}

/** Short technical resolution label for a digital edition (e.g. `FLAC 24/96`, `CD 16/44.1`, `MP3`). */
export function digitalFormatBadge(v: OwnedDigitalVersion): string {
  const fmt = v.formats.length > 0 ? v.formats[0]!.toUpperCase() : v.isLossless ? 'Lossless' : 'Lossy';
  if (v.bitDepth && v.sampleRate) {
    const khz = Math.round((v.sampleRate / 1000) * 10) / 10;
    return `${fmt} ${v.bitDepth}/${khz}`;
  }
  if (v.isLossless && v.formats.length === 0) return 'Lossless';
  if (v.isMixed) return 'Mixed';
  return fmt;
}

/** Compact label for the inline hero trigger pill (e.g. `2012 FLAC 24/96 · 3 editions`). */
export function currentEditionSummary(versions: OwnedVersionsResponse): string {
  const current = versions.digital.find((d) => d.isCurrent) ?? versions.digital[0];
  if (!current) {
    return `${versions.totalCount} editions`;
  }
  const parts: string[] = [];
  if (current.year) parts.push(String(current.year));
  if (current.country) parts.push(current.country);
  parts.push(digitalFormatBadge(current));
  return parts.join(' ');
}

/** Secondary metadata line for a digital edition row inside the popover. */
export function digitalEditionMeta(v: OwnedDigitalVersion): string {
  const parts: string[] = [digitalFormatBadge(v)];
  if (v.label) parts.push(v.label);
  if (v.catalogNumber) parts.push(v.catalogNumber);
  if (v.trackCount > 0) parts.push(`${v.trackCount} ${v.trackCount === 1 ? 'track' : 'tracks'}`);
  return parts.join(' · ');
}

/** Primary title line for a digital edition row. */
export function digitalEditionTitle(v: OwnedDigitalVersion): string {
  const parts: string[] = [];
  if (v.year) parts.push(String(v.year));
  if (v.country) parts.push(v.country);
  if (v.bitDepth && v.bitDepth >= 24) parts.push('Hi-Res');
  else if (v.isLossless) parts.push('Lossless');
  else parts.push(v.formats[0]?.toUpperCase() ?? 'Digital');
  return parts.join(' ');
}

/** Secondary metadata line for a physical copy row inside the popover. */
export function physicalEditionMeta(v: OwnedPhysicalVersion): string {
  const parts: string[] = [];
  if (v.label) parts.push(v.label);
  if (v.catalogNumber) parts.push(v.catalogNumber);
  if (v.mediaCondition || v.sleeveCondition) {
    parts.push([v.mediaCondition, v.sleeveCondition].filter(Boolean).join('/'));
  }
  if (v.folder && v.folder !== 'All' && v.folder !== 'Uncategorized') {
    parts.push(v.folder);
  }
  return parts.join(' · ') || 'Physical copy';
}

export function AlbumVersionsMenu({
  versions,
  canEdit = false,
  onPrefer,
  preferringId = null,
  onSelectDigital,
  defaultOpen = false,
}: AlbumVersionsMenuProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [alignEnd, setAlignEnd] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverId = useId();

  const total = versions.digital.length + versions.physical.length;

  useLayoutEffect(() => {
    if (!open || !wrapRef.current) return;
    const rect = wrapRef.current.getBoundingClientRect();
    setAlignEnd(rect.left + 368 > window.innerWidth - 16);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (total < 2) return null;

  const summary = currentEditionSummary(versions);

  return (
    <div ref={wrapRef} className={styles.wrap} data-album-versions="">
      <button
        ref={triggerRef}
        type="button"
        className={open ? styles.triggerOpen : styles.trigger}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={popoverId}
        onClick={() => setOpen((o) => !o)}
      >
        <span className={styles.triggerSummary}>{summary}</span>
        <span className={styles.triggerDot} aria-hidden="true">·</span>
        <span className={styles.triggerCount}>{total} editions</span>
        <span className={open ? styles.chevronOpen : styles.chevron} aria-hidden="true">
          <ChevronDownIcon />
        </span>
      </button>

      {open && (
        <div
          id={popoverId}
          role="dialog"
          aria-label="Owned editions"
          className={styles.popover}
          data-align={alignEnd ? 'end' : 'start'}
        >
          {versions.digital.length > 0 && (
            <div className={styles.group}>
              <div className={styles.groupLabel}>Digital copies</div>
              <ul className={styles.list}>
                {versions.digital.map((v) => {
                  const busy = preferringId === v.id;
                  const rowContent = (
                    <>
                      <span className={styles.rowTop}>
                        <span className={styles.rowTitle}>{digitalEditionTitle(v)}</span>
                        {v.preferred && (
                          <span className={styles.preferredTag}>
                            <span className={styles.preferredDot} aria-hidden="true" />
                            Preferred ✓
                          </span>
                        )}
                        {v.isCurrent && !v.preferred && (
                          <span className={styles.currentTag}>Viewing</span>
                        )}
                      </span>
                      <span className={styles.rowMeta}>{digitalEditionMeta(v)}</span>
                      {hasIntegrityBadges(v) && (
                        <span className={styles.rowBadges}>
                          <IntegrityBadges drScore={v.drScore} accurateRipStatus={v.accurateRipStatus} suspectTracks={v.suspectTracks} />
                        </span>
                      )}
                    </>
                  );

                  return (
                    <li key={v.id} className={v.isCurrent ? styles.itemCurrent : styles.item}>
                      {v.isCurrent ? (
                        <div className={styles.rowMain} aria-current="page">
                          {rowContent}
                        </div>
                      ) : onSelectDigital ? (
                        <button
                          type="button"
                          className={styles.rowLink}
                          onClick={() => {
                            setOpen(false);
                            onSelectDigital(v.id);
                          }}
                        >
                          {rowContent}
                        </button>
                      ) : (
                        <Link
                          to="/albums/$albumId"
                          params={{ albumId: v.id }}
                          className={styles.rowLink}
                          onClick={() => setOpen(false)}
                        >
                          {rowContent}
                        </Link>
                      )}
                      {canEdit && onPrefer && !v.preferred && (
                        <button
                          type="button"
                          className={styles.preferBtn}
                          disabled={preferringId !== null}
                          onClick={(e) => {
                            e.stopPropagation();
                            onPrefer(v.id);
                          }}
                        >
                          {busy ? 'Saving…' : 'Set preferred'}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {versions.physical.length > 0 && (
            <div className={styles.group}>
              <div className={styles.groupLabel}>Physical copies</div>
              <ul className={styles.list}>
                {versions.physical.map((p) => (
                  <li key={p.id} className={styles.item}>
                    <Link
                      to="/collection"
                      className={styles.rowLink}
                      onClick={() => setOpen(false)}
                    >
                      <span className={styles.rowTop}>
                        <span className={styles.rowTitle}>{p.format || 'Physical'}</span>
                        <span className={styles.physicalTag}>Shelf</span>
                      </span>
                      <span className={styles.rowMeta}>{physicalEditionMeta(p)}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
