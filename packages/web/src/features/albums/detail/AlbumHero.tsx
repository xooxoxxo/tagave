/**
 * Album hero section: blurred cover backdrop, cover art, kicker, title & artist
 * headings (wired to `useAlbumFlow` refs), facts line, offline status, excerpt,
 * action row, and upkeep/maintenance summary slot.
 */
import type { MutableRefObject, ReactNode } from 'react';
import type { AlbumCreditHighlight } from '@tagave/shared';
import { Link } from '@tanstack/react-router';
import type { AlbumWidgetLayout } from '../../../lib/prefs/albumWidgets';
import { Collapse, CoverArt } from '../../../ui/primitives';
import { MaintenanceSummary } from '../../care/MaintenanceInspector';
import type { FixMeter } from '../../care/maintenanceInspectorModel';
import type { AttentionItem } from '../albumAttention';
import type { AlbumActionContext, AlbumPlayState } from './albumActions';
import { AlbumActionRow } from './AlbumActionRow';
import { AlbumAttention } from './AlbumAttention';
import { ManualMatchPanel } from './AlbumAttentionBody';
import type { AlbumDetail } from './albumDetailTypes';
import { AlbumOfflineLine, type OfflineLine } from './albumOffline';
import styles from './AlbumDetailPage.module.css';

export interface AlbumHeroFlowRefs {
  hero: MutableRefObject<HTMLElement | null>;
  cover: MutableRefObject<HTMLElement | null>;
  names: MutableRefObject<HTMLElement | null>;
  nameA: MutableRefObject<HTMLElement | null>;
  nameB: MutableRefObject<HTMLElement | null>;
}

export interface AlbumHeroProps {
  album: AlbumDetail;
  title: string;
  artistLine: string;
  origin: { id: string; name: string } | null;
  originMatches: boolean;
  flowRefs: AlbumHeroFlowRefs;
  kickerParts: string[];
  factParts: ReactNode[];
  albumWidgets: AlbumWidgetLayout;
  ownChip: ReactNode;
  /** Compact inline editions dropdown pill (shown only when >= 2 editions exist). */
  versionsControl?: ReactNode;
  /** Quiet inline credit highlights (e.g. Produced by …, Recorded at …). */
  creditHighlights?: readonly AlbumCreditHighlight[];
  /** Quiet hero pills for PDF booklet / sleeve scans. */
  mediaPills?: ReactNode;
  offline: OfflineLine | null;
  excerpt: string | null;
  onOpenReviewsInfo: (trigger: HTMLElement) => void;
  actionContext: AlbumActionContext;
  playState: AlbumPlayState | null;
  likeControl: ReactNode;
  maintenance: boolean;
  sidebar: boolean;
  hasStatusNote: boolean;
  hasUpgradeTask: boolean;
  manualOpen: boolean;
  matchRowOpen: boolean;
  onCloseManual: () => void;
  manualMatchForm: ReactNode;
  statusSlot: ReactNode;
  fixMeter: FixMeter;
  fixOpen: boolean;
  onOpenFixSheet: (trigger: HTMLElement) => void;
  items: AttentionItem[];
  openRows: ReadonlySet<string>;
  onToggleRow: (id: string) => void;
  onAction: (item: AttentionItem) => void;
  rowBody: (item: AttentionItem) => ReactNode;
  busy: (item: AttentionItem) => boolean;
}

function dotted(parts: ReactNode[]) {
  return parts.flatMap((part, i) => [
    ...(i > 0 ? [<span key={`dot${i}`} className={styles.dot} aria-hidden="true"> · </span>] : []),
    <span key={`part${i}`} className={styles.part}>{part}</span>,
  ]);
}

export function AlbumHero({
  album,
  title,
  artistLine,
  origin,
  originMatches,
  flowRefs,
  kickerParts,
  factParts,
  albumWidgets,
  ownChip,
  versionsControl = null,
  creditHighlights = [],
  mediaPills = null,
  offline,
  excerpt,
  onOpenReviewsInfo,
  actionContext,
  playState,
  likeControl,
  maintenance,
  sidebar,
  hasStatusNote,
  hasUpgradeTask,
  manualOpen,
  matchRowOpen,
  onCloseManual,
  manualMatchForm,
  statusSlot,
  fixMeter,
  fixOpen,
  onOpenFixSheet,
  items,
  openRows,
  onToggleRow,
  onAction,
  rowBody,
  busy,
}: AlbumHeroProps) {
  return (
    <section
      ref={(el) => { flowRefs.hero.current = el; }}
      className={styles.hero}
      aria-label="Album"
    >
      {/* The cover's own colours behind the album, fading into the page. */}
      <div className={styles.backdropFrame} aria-hidden="true">
        <div
          className={album.coverUrl ? styles.backdrop : styles.backdropPlain}
          style={album.coverUrl ? { backgroundImage: `url("${album.coverUrl}")` } : undefined}
        />
      </div>
      <div ref={(el) => { flowRefs.cover.current = el; }} className={styles.coverBox}>
        <CoverArt src={album.coverUrl} title={title} loading="eager" className={styles.cover} />
      </div>
      <div className={styles.headInfo}>
        {/* "Rock · 2012" */}
        {(kickerParts.length > 0 || (ownChip && albumWidgets.ownership === 'above')) && (
          <p className={styles.kicker} data-album-kicker="">
            {dotted(kickerParts)}
            {albumWidgets.ownership === 'above' && ownChip}
          </p>
        )}
        {/* the title over the artist; they move only with the page and shrink into the header title */}
        <div ref={(el) => { flowRefs.names.current = el; }} className={styles.names}>
          <h1 ref={(el) => { flowRefs.nameB.current = el; }} className={styles.nameB} dir="auto">{title}</h1>
          <span ref={(el) => { flowRefs.nameA.current = el; }} className={styles.nameA}>
            {album.artists && album.artists.length > 0
              ? album.artists.map((artist, idx) => (
                <span key={artist.id}>
                  <Link to="/artists/$artistId" params={{ artistId: artist.id }}>{artist.name}</Link>
                  {idx < album.artists!.length - 1 && ', '}
                </span>
              ))
              : originMatches && origin
                ? <Link to="/artists/$artistId" params={{ artistId: origin.id }}>{artistLine}</Link>
                : artistLine}
          </span>
        </div>
        {/* what it is: tracks · length · format, label, editions pill, and your copy */}
        {(factParts.length > 0 || (ownChip && albumWidgets.ownership === 'below') || versionsControl) && (
          <div className={styles.factsLine} data-album-facts="">
            {dotted(factParts)}
            {albumWidgets.ownership === 'below' && ownChip}
            {versionsControl && <span className={styles.versionsSlot}>{versionsControl}</span>}
          </div>
        )}
        {creditHighlights.length > 0 && (
          <p className={styles.highlightsLine} data-album-highlights="">
            {dotted(
              creditHighlights.map((h) => (
                <span key={`${h.roleGroup}:${h.artistId ?? h.name}`}>
                  {h.label}{' '}
                  {h.artistId ? (
                    <Link
                      to="/artists/$artistId"
                      params={{ artistId: h.artistId }}
                      search={{ tab: 'credits' } as never}
                      className={styles.highlightPerson}
                    >
                      {h.name}
                    </Link>
                  ) : (
                    <span>{h.name}</span>
                  )}
                </span>
              )),
            )}
          </p>
        )}
        {offline && <AlbumOfflineLine line={offline} className={styles.offlineLine} />}
        {/* the album's text, two lines; More opens the album info */}
        {excerpt && (
          <div className={styles.excerpt} data-album-excerpt="">
            <p className={styles.excerptText} dir="auto">{excerpt}</p>
            <button
              type="button"
              className={styles.more}
              aria-haspopup="dialog"
              aria-label="More about this album"
              onClick={(e) => onOpenReviewsInfo(e.currentTarget)}
            >
              More
            </button>
          </div>
        )}
        {/* Shuffle | Play (the one ⋮ is in the header) + quiet Booklet pill when present */}
        <div className={styles.heroActionWrap}>
          <AlbumActionRow context={actionContext} play={playState} like={likeControl} />
          {mediaPills && <div className={styles.heroPills}>{mediaPills}</div>}
        </div>
      </div>

      {/* Upkeep: only what needs a decision. In Maintenance the inspector holds it all:
          the sidebar on a desktop, one "To fix · 3" row here below 1024px */}
      <div className={styles.upkeep} hidden={maintenance ? sidebar : !(hasStatusNote || hasUpgradeTask || (manualOpen && !matchRowOpen) || items.length > 0)}>
        {maintenance ? (
          <>
            <MaintenanceSummary meter={fixMeter} open={fixOpen} onOpen={onOpenFixSheet} />
            {statusSlot}
          </>
        ) : (
          <>
            {/* a passing status: quiet, inline, gone when the thing it is about is done */}
            {statusSlot}
            <Collapse open={manualOpen && !matchRowOpen}>
              <ManualMatchPanel variant="panel" onClose={onCloseManual} form={manualMatchForm} />
            </Collapse>
            <AlbumAttention
              label="Needs your decision"
              items={items}
              open={openRows}
              onToggle={onToggleRow}
              onAction={onAction}
              body={rowBody}
              busy={busy}
            />
          </>
        )}
      </div>
    </section>
  );
}
