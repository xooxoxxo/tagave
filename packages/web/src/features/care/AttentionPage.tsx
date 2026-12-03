/**
 * Resolve gaps (Library care › Resolve gaps, §5.2):
 * 2-pane Master-Detail studio workbench.
 * - Left: flat 6px category filter chips (All, Incomplete, Duplicates, Tags,
 *   One-file) + buttonless 2-line hairline rows with J/K navigation.
 * - Right: 64px cover, metadata, flush-right Open album ↗, contextual gap
 *   breakdown (missing tracklist, whole-album split details, duplicate copies,
 *   quality flag), and unclipped bottom action bar.
 */
import { lazy, Suspense, useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { clockOf } from '@tagave/shared';
import { useCan } from '../../lib/auth/usePermissions';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import { useDecideGap } from './useGaps';
import { PHONE_QUERY, useMediaQuery } from '../../lib/hooks/useMediaQuery';
import { Button, CoverArt, EmptyState } from '../../ui/primitives';
import { CareDetailPane, CareFilterBar, CareQueueRow, CareSplitPane, type CareFilterOption } from './CareSplitPane';
import { api } from '../../lib/api/api';
import { CHOICE_HELP } from './GapChoices';
import { gapShortLine, missingOf, missingTrackLabel, wrongFix, type MissingTrack } from './gapTasks';
import { useGapLab } from './integrity/GapLab';
import styles from './AttentionPage.module.css';

// Whole album in one file: the split sheet, loaded the first time one opens
const SplitSheet = lazy(() => import('../albums/SplitSheet').then((m) => ({ default: m.SplitSheet })));

export interface AttentionGapItem {
  id: string;
  kind: string;
  flag?: string;
  subjectType: string;
  subjectId: string;
  subjectTitle: string | null;
  subjectArtist: string | null;
  folder?: string | null;
  details: Record<string, unknown>;
  firstSeenAt: string;
  /** Optional explicit cover URL (Storybook fixtures); defaults to album cover API. */
  coverUrl?: string | null;
}

const FILTERS: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'incomplete_album', label: 'Incomplete' },
  { key: 'duplicate', label: 'Duplicates' },
  { key: 'quality', label: 'Quality' },
  { key: 'one_file_album', label: 'One-file' },
];

export interface AttentionViewProps {
  items: readonly AttentionGapItem[];
  counts: Readonly<Record<string, number>>;
  kind: string;
  onKind: (kind: string) => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
  loading?: boolean;
  canSplit?: boolean;
  decidingChoice?: 'task' | 'not_a_problem' | 'wrong' | null;
  decidingId?: string | null;
  decideError?: boolean;
  decideErrorId?: string | null;
  onSplit?: (item: AttentionGapItem) => void;
  onDecide?: (item: AttentionGapItem, choice: 'task' | 'not_a_problem' | 'wrong') => void;
  keyboard?: boolean;
  initialMobileDetail?: boolean;
  /**
   * Integrity Lab (Track 4 §4.1): a gap the lab knows (a likely transcode,
   * corrupt audio, a duplicate) gets its own body and action bar inside the
   * same pane; `frame` wraps them in the pane's header. Null keeps the
   * default body.
   */
  renderLab?: ((gap: AttentionGapItem, frame: (body: ReactNode, actions: ReactNode) => ReactNode) => ReactNode | null) | undefined;
}

function trackDuration(t: MissingTrack): string {
  return typeof t.lengthMs === 'number' && Number.isFinite(t.lengthMs) ? clockOf(t.lengthMs) : '–:––';
}

function GapDetailBody({ gap }: { gap: AttentionGapItem }) {
  const missing = missingOf(gap.details);
  const d = gap.details;
  const tracksCount = typeof d['tracks'] === 'number' ? d['tracks'] : null;
  const fileMs = typeof d['fileMs'] === 'number' ? d['fileMs'] : null;
  const releaseMs = typeof d['releaseMs'] === 'number' ? d['releaseMs'] : null;
  const copies = typeof d['count'] === 'number' ? d['count'] : null;
  const fix = wrongFix(gap);

  return (
    <>
      {gap.folder && (
        <div className={styles.section}>
          <h3 className={styles.sectionLabel}>Folder</h3>
          <p className={styles.monoPath}>{gap.folder}</p>
        </div>
      )}

      {gap.kind === 'incomplete_album' && missing.length > 0 && (
        <div className={styles.section}>
          <div className={styles.sectionHead}>
            <h3 className={styles.sectionLabel}>Missing tracks</h3>
            <span className={styles.sectionMeta}>{missingTrackLabel(missing)}</span>
          </div>
          <ol className={styles.trackTable}>
            {missing.map((t, idx) => (
              <li key={`${t.disc ?? 1}-${t.position ?? idx}-${idx}`} className={styles.trackRow}>
                <span className={styles.trackNo}>
                  {t.disc && t.disc > 1 ? `${t.disc}-${String(t.position ?? idx + 1).padStart(2, '0')}` : String(t.position ?? idx + 1).padStart(2, '0')}
                </span>
                <span className={styles.trackTitle}>{t.title?.trim() || 'Untitled track'}</span>
                <span className={styles.trackDur}>{trackDuration(t)}</span>
              </li>
            ))}
          </ol>
        </div>
      )}

      {gap.kind === 'one_file_album' && (
        <div className={styles.section}>
          <h3 className={styles.sectionLabel}>Whole-album file</h3>
          <dl className={styles.facts}>
            {tracksCount != null && <div><dt>Detected tracks</dt><dd>{tracksCount}</dd></div>}
            {fileMs != null && <div><dt>File duration</dt><dd>{clockOf(fileMs)}</dd></div>}
            {releaseMs != null && <div><dt>Release duration</dt><dd>{clockOf(releaseMs)}</dd></div>}
          </dl>
        </div>
      )}

      {gap.kind === 'duplicate' && (
        <div className={styles.section}>
          <h3 className={styles.sectionLabel}>Duplicate copies</h3>
          <dl className={styles.facts}>
            <div><dt>Copies in library</dt><dd>{copies ?? 2}</dd></div>
          </dl>
        </div>
      )}

      {gap.kind === 'quality' && (
        <div className={styles.section}>
          <h3 className={styles.sectionLabel}>Detected issue</h3>
          <p className={styles.detailText}>{gapShortLine(gap)}</p>
        </div>
      )}

      {gap.kind === 'missing_album' && (
        <div className={styles.section}>
          <h3 className={styles.sectionLabel}>Followed release</h3>
          <p className={styles.detailText}>Not in your library yet.</p>
        </div>
      )}

      {fix.action && (
        <p className={styles.hint}>{fix.text}</p>
      )}
    </>
  );
}

export function AttentionView({
  items,
  counts,
  kind,
  onKind,
  selectedId,
  onSelect,
  loading = false,
  canSplit = false,
  decidingChoice = null,
  decidingId,
  decideError = false,
  decideErrorId,
  onSplit,
  onDecide,
  keyboard = true,
  initialMobileDetail = false,
  renderLab,
}: AttentionViewProps) {
  const totalCount = useMemo(
    () => Object.values(counts).reduce((sum, n) => sum + (Number.isFinite(n) ? n : 0), 0),
    [counts],
  );

  const filterOptions: CareFilterOption[] = useMemo(() => {
    const base: CareFilterOption[] = FILTERS.map((f) => ({
      value: f.key,
      label: f.label,
      count: f.key === 'all' ? totalCount : (counts[f.key] ?? 0),
    }));
    if ((counts['missing_album'] ?? 0) > 0 || kind === 'missing_album') {
      base.push({ value: 'missing_album', label: 'Missing', count: counts['missing_album'] ?? 0 });
    }
    return base;
  }, [counts, totalCount, kind]);

  return (
    <div className={styles.container}>
      <CareSplitPane
        items={items}
        getId={(g) => g.id}
        selectedId={selectedId}
        onSelect={onSelect}
        listLabel="Library gaps"
        mobileBackLabel="Resolve gaps"
        keyboard={keyboard}
        initialMobileDetail={initialMobileDetail}
        toolbar={
          <CareFilterBar
            label="Gap categories"
            options={filterOptions}
            value={kind}
            onChange={onKind}
          />
        }
        emptyList={
          loading
            ? <p className={styles.muted}>Loading…</p>
            : <EmptyState title="Nothing open" />
        }
        emptyDetail={<p className={styles.muted}>{loading ? 'Loading…' : 'No open gaps in this category'}</p>}
        renderRow={(g, { selected, open }) => (
          <CareQueueRow
            itemId={g.id}
            selected={selected}
            onSelect={open}
            primary={`${g.subjectArtist ? `${g.subjectArtist} · ` : ''}${g.subjectTitle ?? g.subjectId}`}
            secondary={gapShortLine(g)}
          />
        )}
        renderDetail={(g) => {
          const isAlbum = g.subjectType === 'local_album';
          const coverSrc = g.coverUrl !== undefined ? g.coverUrl : (isAlbum ? `/api/v1/images/album/${g.subjectId}` : null);
          const oneFileTracks = g.kind === 'one_file_album' && typeof g.details['tracks'] === 'number' ? g.details['tracks'] : null;
          const showSplit = g.kind === 'one_file_album' && canSplit;
          const wrongLabel = wrongFix(g).action === 'editions' ? 'Wrong edition' : 'This is wrong';
          const itemDecidingChoice = decidingId === undefined || decidingId === g.id ? decidingChoice : null;
          const itemDecideError = decideError && (decideErrorId === undefined || decideErrorId === g.id);
          const busy = itemDecidingChoice !== null;

          const header = {
            cover: <CoverArt src={coverSrc} title={g.subjectTitle ?? g.subjectId} compact />,
            title: g.subjectTitle ?? g.subjectId,
            subtitle: g.subjectArtist ?? undefined,
            meta: gapShortLine(g),
            headerAction: isAlbum ? (
              <Link
                to="/albums/$albumId"
                params={{ albumId: g.subjectId } as never}
                search={{ issues: g.id } as never}
                className={styles.openAlbum}
              >
                Open album ↗
              </Link>
            ) : undefined,
          };
          const lab = renderLab?.(g, (body, actions) => (
            <CareDetailPane {...header} actions={actions}>
              {g.folder && g.kind !== 'duplicate' && (
                <div className={styles.section}>
                  <h3 className={styles.sectionLabel}>Folder</h3>
                  <p className={styles.monoPath}>{g.folder}</p>
                </div>
              )}
              {body}
            </CareDetailPane>
          ));
          if (lab) return lab;

          return (
            <CareDetailPane
              cover={<CoverArt src={coverSrc} title={g.subjectTitle ?? g.subjectId} compact />}
              title={g.subjectTitle ?? g.subjectId}
              subtitle={g.subjectArtist ?? undefined}
              meta={gapShortLine(g)}
              headerAction={
                isAlbum ? (
                  <Link
                    to="/albums/$albumId"
                    params={{ albumId: g.subjectId } as never}
                    search={{ issues: g.id } as never}
                    className={styles.openAlbum}
                  >
                    Open album ↗
                  </Link>
                ) : undefined
              }
              actions={
                <>
                  {showSplit && (
                    <Button variant="primary" size="sm" onClick={() => onSplit?.(g)}>
                      {oneFileTracks ? `Split into ${oneFileTracks} tracks` : 'Split'}
                    </Button>
                  )}
                  <Button
                    variant={showSplit ? 'secondary' : 'primary'}
                    size="sm"
                    loading={itemDecidingChoice === 'task'}
                    disabled={busy}
                    title={CHOICE_HELP.task}
                    onClick={() => onDecide?.(g, 'task')}
                  >
                    Add to tasks
                  </Button>
                  <Button
                    variant="quiet"
                    size="sm"
                    loading={itemDecidingChoice === 'not_a_problem'}
                    disabled={busy}
                    title={CHOICE_HELP.notAProblem}
                    onClick={() => onDecide?.(g, 'not_a_problem')}
                  >
                    Not a problem
                  </Button>
                  <Button
                    variant="quiet"
                    size="sm"
                    loading={itemDecidingChoice === 'wrong'}
                    disabled={busy}
                    title={CHOICE_HELP.wrong}
                    onClick={() => onDecide?.(g, 'wrong')}
                  >
                    {wrongLabel}
                  </Button>
                  {itemDecideError && <span className={styles.error} role="alert">Couldn’t save that. Try again.</span>}
                </>
              }
            >
              <GapDetailBody gap={g} />
            </CareDetailPane>
          );
        }}
      />
    </div>
  );
}

export function AttentionPanel() {
  const { libraryId } = useCurrentLibrary();
  const [kind, setKind] = useState<string>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const canSplit = useCan('system.manage');
  const [splitting, setSplitting] = useState<AttentionGapItem | null>(null);
  const narrow = useMediaQuery(PHONE_QUERY);
  const decide = useDecideGap();
  const renderLab = useGapLab(libraryId);

  const { data, isLoading } = useQuery({
    queryKey: ['gaps', libraryId, kind],
    queryFn: () => {
      const qs = kind === 'all' ? 'limit=100' : `kind=${encodeURIComponent(kind)}&limit=100`;
      return api.get<{ counts: Record<string, number>; items: AttentionGapItem[]; nextCursor: string | null }>(
        `/libraries/${libraryId}/gaps?${qs}`,
      );
    },
    enabled: !!libraryId,
  });

  const items = data?.items ?? [];
  const counts = data?.counts ?? {};
  const decidingChoice = decide.isPending ? (decide.variables?.choice as 'task' | 'not_a_problem' | 'wrong' | undefined) ?? null : null;
  const decidingId = decide.isPending ? (decide.variables?.id ?? null) : null;
  const decideErrorId = decide.isError ? (decide.variables?.id ?? null) : null;

  return (
    <>
      <AttentionView
        items={items}
        counts={counts}
        kind={kind}
        onKind={(next) => { setKind(next); setSelectedId(null); }}
        selectedId={selectedId}
        onSelect={setSelectedId}
        loading={isLoading}
        canSplit={canSplit}
        decidingChoice={decidingChoice}
        decidingId={decidingId}
        decideError={decide.isError}
        decideErrorId={decideErrorId}
        onSplit={setSplitting}
        onDecide={(g, choice) => decide.mutate({ id: g.id, choice })}
        renderLab={renderLab}
      />
      {splitting && (
        <Suspense fallback={null}>
          <SplitSheet
            open={!!splitting}
            onOpenChange={(open) => { if (!open) setSplitting(null); }}
            libraryId={libraryId}
            albumId={splitting.subjectId}
            title={splitting.subjectTitle ?? 'This album'}
            artist={splitting.subjectArtist}
            side={narrow ? 'bottom' : 'right'}
          />
        </Suspense>
      )}
    </>
  );
}

// Legacy export for backwards compatibility
export function AttentionPage() {
  return (
    <div className={styles.container}>
      <h1 className={styles.title}>Resolve gaps</h1>
      <AttentionPanel />
    </div>
  );
}
