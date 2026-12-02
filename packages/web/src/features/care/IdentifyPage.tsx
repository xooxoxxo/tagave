/**
 * Library care › Identify (§5.2):
 * Compact 1-row flat KPI strip + slim inline provenance bar above a 2-pane
 * Master-Detail studio workbench for unmatched albums (left flat 6px reason
 * filters + search + bulk select + 2-line queue rows; right inspector with
 * directory path, closest candidate, error trace, retry, and inline manual
 * MusicBrainz/Discogs match).
 */
import { useState, useMemo, useEffect, useId, useRef, type FormEvent } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import { useIdentifyStats, useIdentifyTriage, useRetryIdentify, useKickSweep, useIdentifyRequests, useCancelIdentifyRequest, type IdentifyStatsResponse, type PendingIdentifyRequest, type TriageItem } from './useIdentify';
import { api } from '../../lib/api/api';
import { formatRelativeTime } from '../../lib/format/time';
import { docsUrl } from '../../lib/format/docs';
import { Banner, Button, CoverArt, EmptyState, Input } from '../../ui/primitives';
import { CareDetailPane, CareFilterBar, CareQueueRow, CareSplitPane, type CareFilterOption } from './CareSplitPane';
import { useSystemChecks } from '../onboarding/useSystem';
import { workerLive } from '../onboarding/setupWizard';
import { actionProblem, identifyNowNote, identifyProgressLine } from './identifyNow';
import { reasonChipCount } from './identifyCounts';
import { plural } from '../plans/planOutcome';
import styles from './IdentifyPage.module.css';

const REASON_LABEL: Record<string, string> = {
  no_tags: 'No tags',
  no_candidates: 'No candidates',
  weak_candidates: 'Weak candidates',
  ambiguous: 'Ambiguous',
  provider_errors: 'Provider errors',
  job_failed: 'Failed job',
  unknown: 'Unknown',
};

const REASONS = [
  { key: 'all', apiKey: null as string | null, label: 'All' },
  { key: 'no_tags', apiKey: 'no_tags', label: 'No tags' },
  { key: 'no_candidates', apiKey: 'no_candidates', label: 'No candidates' },
  { key: 'weak_candidates', apiKey: 'weak_candidates', label: 'Weak candidates' },
  { key: 'provider_errors', apiKey: 'provider_errors', label: 'Provider errors' },
  { key: 'job_failed', apiKey: 'job_failed', label: 'Failed jobs' },
];

const REQUEST_KIND: Record<string, string> = {
  mbid: 'MusicBrainz release',
  release_group: 'MusicBrainz release group',
  discogs: 'Discogs',
  reidentify: 'Re-identify',
  sweep: 'Sweep',
};

export interface IdentifyViewProps {
  stats: IdentifyStatsResponse;
  items: readonly TriageItem[];
  totalItems: number;
  loadingItems?: boolean;
  reason: string | null;
  onReason: (reason: string | null) => void;
  searchQ: string;
  onSearchQ: (q: string) => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
  checkedIds: ReadonlySet<string>;
  onToggleItem: (id: string, checked: boolean) => void;
  onToggleAll: (checked: boolean) => void;
  page: number;
  limit: number;
  onPage: (page: number) => void;
  progressLine?: string;
  kickPending?: boolean;
  kickNote?: string | null;
  kickError?: string | null;
  onKickSweep?: () => void;
  requests?: readonly PendingIdentifyRequest[];
  cancelPending?: boolean;
  onCancelRequest?: (albumId: string) => void;
  onOpenAlbum?: (albumId: string) => void;
  retryPending?: boolean;
  retryError?: string | null;
  onRetrySelected?: () => void;
  onRetryReason?: () => void;
  onRetryOne?: (albumId: string) => void;
  onManualMatch?: (albumId: string, input: string) => Promise<void>;
  /** Optional cover URL resolver (stories pass inline data URLs to avoid API 404s). */
  coverUrlOf?: (item: TriageItem) => string | null;
  keyboard?: boolean;
  initialMobileDetail?: boolean;
}

function ManualMatchForm({ albumId, onMatch }: { albumId: string; onMatch?: ((albumId: string, input: string) => Promise<void>) | undefined }) {
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || busy || !onMatch) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await onMatch(albumId, trimmed);
      if (!alive.current) return;
      setInput('');
      setNote('Manual match queued.');
    } catch (err) {
      if (alive.current) setError(actionProblem(err, 'Could not queue manual match.'));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  return (
    <form className={styles.manualForm} onSubmit={(e) => void submit(e)}>
      <label htmlFor={`identify-manual-${albumId}`} className={styles.sectionLabel}>
        Manual match (MusicBrainz or Discogs)
      </label>
      <div className={styles.manualRow}>
        <Input
          id={`identify-manual-${albumId}`}
          dense
          value={input}
          onChange={(e) => { setInput(e.target.value); setError(null); }}
          placeholder="musicbrainz.org/release/… or discogs.com/release/…"
          autoComplete="off"
          spellCheck={false}
        />
        <Button type="submit" variant="secondary" size="sm" loading={busy} disabled={!input.trim() || busy}>
          Match
        </Button>
      </div>
      {note && <p className={styles.statusNote} role="status">{note}</p>}
      {error && <p className={styles.errorText} role="alert">{error}</p>}
    </form>
  );
}

export function IdentifyView({
  stats,
  items,
  totalItems,
  loadingItems = false,
  reason,
  onReason,
  searchQ,
  onSearchQ,
  selectedId,
  onSelect,
  checkedIds,
  onToggleItem,
  onToggleAll,
  page,
  limit,
  onPage,
  progressLine = '',
  kickPending = false,
  kickNote = null,
  kickError = null,
  onKickSweep,
  requests = [],
  cancelPending = false,
  onCancelRequest,
  onOpenAlbum,
  retryPending = false,
  retryError = null,
  onRetrySelected,
  onRetryReason,
  onRetryOne,
  onManualMatch,
  coverUrlOf = (item) => `/api/v1/images/album/${item.id}`,
  keyboard = true,
  initialMobileDetail = false,
}: IdentifyViewProps) {
  const selectAllId = useId();
  const [requestsOpen, setRequestsOpen] = useState(false);

  const total = stats.total;
  const matched = stats.states.matched;
  const share = (stats.identifiedShare * 100).toFixed(1);
  const waiting = stats.states.pending;
  const settled = waiting === 0;
  const queue = stats.queue;
  const offset = page * limit;

  const sources = stats.sources ?? {};
  const buckets = [
    { key: 'mbid', label: 'Embedded MBID', count: sources['mbid'] ?? 0, className: styles.srcMbid },
    { key: 'mb_search', label: 'MusicBrainz', count: sources['mb_search'] ?? 0, className: styles.srcMbSearch },
    { key: 'discogs_search', label: 'Discogs', count: sources['discogs_search'] ?? 0, className: styles.srcDiscogs },
    { key: 'manual', label: 'Manual', count: (sources['user_mbid'] ?? 0) + (sources['user_discogs'] ?? 0), className: styles.srcManual },
    { key: 'unknown', label: 'Unknown', count: sources['unknown'] ?? 0, className: styles.srcUnknown },
  ];
  const liveTotal = buckets.reduce((n, b) => n + b.count, 0);
  const pctOf = (n: number, d: number) => (d ? `${((n / d) * 100).toFixed(0)}%` : '0%');

  const reasonCounts: Record<string, number> = {
    no_tags: stats.reasons?.['no_tags'] ?? 0,
    no_candidates: stats.reasons?.['no_candidates'] ?? 0,
    weak_candidates: stats.reasons?.['weak_candidates'] ?? 0,
    provider_errors: stats.reasons?.['provider_errors'] ?? 0,
    job_failed: stats.reasons?.['job_failed'] ?? 0,
  };

  const filterOptions: CareFilterOption[] = REASONS
    .filter((r) => !r.apiKey || r.apiKey === reason || (reasonCounts[r.apiKey] ?? 0) > 0)
    .map((r) => ({
      value: r.key,
      label: r.label,
      count: reasonChipCount(r.apiKey, stats),
    }));

  const hasPagination = totalItems > limit;

  return (
    <div className={styles.container}>
      {/* Compact 1-row flat KPI strip + slim inline provenance bar */}
      <div className={styles.kpiStrip}>
        <div className={styles.kpiRow}>
          <div className={styles.kpiPrimary}>
            <span className={styles.kpiPercent}>{share}%</span>
            <span className={styles.kpiSub}>of {total.toLocaleString()}</span>
          </div>

          <nav className={styles.kpiMetrics} aria-label="Albums by decision">
            <Link className={styles.kpiLink} to="/albums" search={{ state: ['matched'] } as never}>
              <strong>{matched.toLocaleString()}</strong> matched
            </Link>
            <Link className={styles.kpiLink} to="/work" search={{ tab: 'review' } as never}>
              <strong>{stats.states.needsReview.toLocaleString()}</strong> review
            </Link>
            <span className={styles.kpiStat}>
              <strong>{stats.states.unidentified.toLocaleString()}</strong> unmatched
            </span>
          </nav>

          <div className={styles.kpiStatus} role="status">
            <span className={styles.statusDot} data-tone={settled ? 'ok' : 'live'} aria-hidden="true" />
            <span className={styles.kpiStatusText}>
              {settled
                ? 'All decided'
                : `${waiting.toLocaleString()} waiting${progressLine ? ` · ${progressLine}` : ''}${queue.active > 0 ? ` · ${queue.active} running` : ''}`}
            </span>
            {!settled && onKickSweep && (
              <Button variant="secondary" size="sm" onClick={onKickSweep} loading={kickPending}>
                Identify now
              </Button>
            )}
            {requests.length > 0 && (
              <Button variant="quiet" size="sm" aria-expanded={requestsOpen} onClick={() => setRequestsOpen((v) => !v)}>
                Requests ({requests.length})
              </Button>
            )}
            <a className={styles.docsLink} href={docsUrl('features.md#identification')} target="_blank" rel="noreferrer">
              Guide ↗
            </a>
          </div>
        </div>

        {(kickNote || kickError) && (
          <div className={styles.kpiFeedback}>
            {kickNote && <span className={styles.statusNote} role="status">{kickNote}</span>}
            {kickError && <span className={styles.errorText} role="alert">{kickError}</span>}
          </div>
        )}

        {liveTotal > 0 && (
          <div className={styles.provenanceInline}>
            <div className={styles.provenanceBar} role="img" aria-label="Match sources">
              {buckets.filter((b) => b.count > 0).map((b) => (
                <div
                  key={b.key}
                  className={`${styles.provenanceSegment} ${b.className}`}
                  style={{ flexGrow: b.count }}
                  title={`${b.label}: ${b.count.toLocaleString()} (${pctOf(b.count, liveTotal)})`}
                />
              ))}
            </div>
            <div className={styles.provenanceLegend}>
              {buckets.filter((b) => b.count > 0).map((b) => (
                <span key={b.key} className={styles.legendItem}>
                  <span className={`${styles.legendSwatch} ${b.className}`} aria-hidden="true" />
                  {b.label} <strong>{pctOf(b.count, liveTotal)}</strong>
                </span>
              ))}
            </div>
          </div>
        )}

        {requestsOpen && requests.length > 0 && (
          <div className={styles.requestList}>
            {requests.map((r) => (
              <div key={r.id} className={styles.requestRow}>
                <button
                  type="button"
                  className={styles.requestAlbum}
                  onClick={() => onOpenAlbum?.(r.album.id)}
                >
                  {r.album.artist ? `${r.album.artist} · ` : ''}{r.album.title ?? '(untitled)'}
                </button>
                <span className={styles.requestMeta}>
                  {REQUEST_KIND[r.kind] ?? r.kind}{r.pinned ? ` ${r.pinned}` : ''} · {r.state === 'active' ? 'running' : r.state === 'retry' ? 'retrying' : r.jobsAhead === 0 ? 'next' : `${r.jobsAhead.toLocaleString()} ahead`} · {formatRelativeTime(r.createdAt)}
                </span>
                {onCancelRequest && (
                  <Button variant="quiet" size="sm" onClick={() => onCancelRequest(r.album.id)} disabled={cancelPending || r.state === 'active'}>
                    Cancel
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {retryError && <div className={styles.bannerWrap}><Banner tone="danger">{retryError}</Banner></div>}

      {/* 2-pane unmatched queue + detail inspector */}
      <CareSplitPane
        items={items}
        getId={(item) => item.id}
        selectedId={selectedId}
        onSelect={onSelect}
        listLabel="Unmatched albums"
        mobileBackLabel="Identify"
        keyboard={keyboard}
        initialMobileDetail={initialMobileDetail}
        toolbar={
          <>
            <CareFilterBar
              label="Unmatched reasons"
              options={filterOptions}
              value={reason ?? 'all'}
              onChange={(k) => onReason(k === 'all' ? null : k)}
            />
            <div className={styles.searchControls}>
              <Input
                dense
                type="search"
                aria-label="Filter unmatched albums"
                placeholder="Filter by title or artist…"
                value={searchQ}
                onChange={(e) => onSearchQ(e.target.value)}
              />
            </div>
            {items.length > 0 && (
              <div className={styles.bulkBar}>
                <label htmlFor={selectAllId} className={styles.bulkLabel}>
                  <input
                    id={selectAllId}
                    type="checkbox"
                    className={styles.checkboxInput}
                    checked={checkedIds.size === items.length && items.length > 0}
                    onChange={(e) => onToggleAll(e.target.checked)}
                  />
                  <span>{checkedIds.size > 0 ? `${checkedIds.size} selected` : 'Select all'}</span>
                </label>
                <div className={styles.bulkActions}>
                  {checkedIds.size > 0 && onRetrySelected && (
                    <Button variant="secondary" size="sm" onClick={onRetrySelected} loading={retryPending}>
                      Retry selected
                    </Button>
                  )}
                  {reason && checkedIds.size === 0 && onRetryReason && (
                    <Button variant="secondary" size="sm" onClick={onRetryReason} loading={retryPending}>
                      Retry all
                    </Button>
                  )}
                </div>
              </div>
            )}
          </>
        }
        footer={
          hasPagination ? (
            <>
              <Button variant="secondary" size="sm" onClick={() => onPage(page - 1)} disabled={page === 0 || loadingItems}>
                Prev
              </Button>
              <span className={styles.pageInfo}>
                {offset + 1}–{Math.min(offset + limit, totalItems)} of {totalItems.toLocaleString()}
              </span>
              <Button variant="secondary" size="sm" onClick={() => onPage(page + 1)} disabled={offset + limit >= totalItems || loadingItems}>
                Next
              </Button>
            </>
          ) : undefined
        }
        emptyList={
          loadingItems ? (
            <p className={styles.muted}>Loading…</p>
          ) : (
            <EmptyState title="None in this category" />
          )
        }
        emptyDetail={<p className={styles.muted}>{loadingItems ? 'Loading…' : 'No unmatched albums to inspect'}</p>}
        renderRow={(item, { selected, open }) => {
          const titleLine = `${item.artist ? `${item.artist} · ` : ''}${item.title ?? '(untitled)'}${item.year ? ` (${item.year})` : ''}`;
          const formatStr = item.formats.length > 0 ? ` · ${item.formats.join(', ')}` : '';
          const reasonText = REASON_LABEL[item.reason] ?? item.reason;
          return (
            <CareQueueRow
              itemId={item.id}
              selected={selected}
              onSelect={open}
              leading={
                <input
                  type="checkbox"
                  className={styles.checkboxInput}
                  aria-label={`Select ${item.title ?? 'album'}`}
                  checked={checkedIds.has(item.id)}
                  onChange={(e) => onToggleItem(item.id, e.target.checked)}
                />
              }
              primary={titleLine}
              secondary={`${plural(item.trackCount, 'track')}${formatStr} · ${reasonText}`}
              aside={item.lastIdentifyAt ? formatRelativeTime(item.lastIdentifyAt) : 'never'}
            />
          );
        }}
        renderDetail={(item) => (
          <CareDetailPane
            cover={<CoverArt src={coverUrlOf(item)} title={item.title ?? '(untitled)'} compact />}
            title={item.title ?? '(untitled)'}
            subtitle={item.artist ?? undefined}
            meta={[
              item.year ? String(item.year) : null,
              plural(item.trackCount, 'track'),
              item.formats.length > 0 ? item.formats.join(', ') : null,
            ].filter(Boolean).join(' · ')}
            headerAction={
              <Link to="/albums/$albumId" params={{ albumId: item.id } as never} className={styles.openAlbum}>
                Open album ↗
              </Link>
            }
            actions={
              <>
                {onRetryOne && (
                  <Button variant="primary" size="sm" loading={retryPending} onClick={() => onRetryOne(item.id)}>
                    Retry identify
                  </Button>
                )}
              </>
            }
          >
            <dl className={styles.facts}>
              <div>
                <dt>Reason</dt>
                <dd>{REASON_LABEL[item.reason] ?? item.reason}</dd>
              </div>
              <div>
                <dt>Attempts</dt>
                <dd>{item.attempts}</dd>
              </div>
              <div>
                <dt>Last tried</dt>
                <dd>{item.lastIdentifyAt ? formatRelativeTime(item.lastIdentifyAt) : 'Never'}</dd>
              </div>
            </dl>

            {item.dirPath && (
              <div className={styles.section}>
                <h3 className={styles.sectionLabel}>Directory</h3>
                <p className={styles.monoPath}>{item.dirPath}</p>
              </div>
            )}

            {item.best && (
              <div className={styles.section}>
                <h3 className={styles.sectionLabel}>Closest candidate</h3>
                <p className={styles.candidateLine}>
                  {item.best.title}{item.best.year ? ` (${item.best.year})` : ''}
                </p>
              </div>
            )}

            {item.error && (
              <div className={styles.section}>
                <h3 className={styles.sectionLabel}>Error trace</h3>
                <pre className={styles.errorTrace}>{item.error}</pre>
              </div>
            )}

            <ManualMatchForm key={item.id} albumId={item.id} onMatch={onManualMatch} />
          </CareDetailPane>
        )}
      />
    </div>
  );
}

export function IdentifyPanel() {
  const { libraryId } = useCurrentLibrary();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [reason, setReason] = useState<string | null>(null);
  const [searchQ, setSearchQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(0);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(searchQ.trim()), 300);
    return () => clearTimeout(t);
  }, [searchQ]);

  const { data: stats, isLoading: statsLoading } = useIdentifyStats(libraryId);
  const { data: triage, isLoading: triageLoading } = useIdentifyTriage(libraryId, {
    reason: reason || undefined,
    q: debouncedQ || undefined,
    limit: 100,
    offset: page * 100,
  });
  const retry = useRetryIdentify(libraryId);
  const kickSweep = useKickSweep(libraryId);
  const system = useSystemChecks();
  const { data: requests } = useIdentifyRequests(libraryId);
  const cancelRequest = useCancelIdentifyRequest(libraryId);

  const manualMatch = useMutation({
    mutationFn: ({ albumId, input }: { albumId: string; input: string }) =>
      api.post(`/libraries/${libraryId}/albums/${albumId}/match-mbid`, { input }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['identify-requests', libraryId] });
      void qc.invalidateQueries({ queryKey: ['identify-stats', libraryId] });
      void qc.invalidateQueries({ queryKey: ['identify-triage', libraryId] });
    },
  });

  if (!libraryId || (statsLoading && !stats)) {
    return <div className={styles.loadingState}>Loading…</div>;
  }
  if (!stats) {
    return <div className={styles.loadingState}>Couldn’t load stats</div>;
  }

  const items = triage?.items ?? [];
  const progressLine = identifyProgressLine({
    perMin: stats.rate.perMin,
    etaSeconds: stats.etaSeconds,
    queue: stats.queue,
    workerLive: workerLive(system.data?.checks),
  });

  return (
    <IdentifyView
      stats={stats}
      items={items}
      totalItems={triage?.total ?? items.length}
      loadingItems={triageLoading}
      reason={reason}
      onReason={(next) => { setReason(next); setPage(0); setSelectedIds(new Set()); setSelectedId(null); }}
      searchQ={searchQ}
      onSearchQ={(q) => { setSearchQ(q); setPage(0); setSelectedIds(new Set()); }}
      selectedId={selectedId}
      onSelect={setSelectedId}
      checkedIds={selectedIds}
      onToggleItem={(id, checked) => {
        const next = new Set(selectedIds);
        if (checked) next.add(id); else next.delete(id);
        setSelectedIds(next);
      }}
      onToggleAll={(checked) => {
        setSelectedIds(checked ? new Set(items.map((i) => i.id)) : new Set());
      }}
      page={page}
      limit={100}
      onPage={(p) => { setPage(p); setSelectedIds(new Set()); setSelectedId(null); }}
      progressLine={progressLine}
      kickPending={kickSweep.isPending}
      kickNote={kickSweep.isSuccess ? identifyNowNote(kickSweep.data) : null}
      kickError={kickSweep.isError ? actionProblem(kickSweep.error, 'Could not queue the albums.') : null}
      onKickSweep={() => kickSweep.mutate()}
      requests={requests?.items ?? []}
      cancelPending={cancelRequest.isPending}
      onCancelRequest={(albumId) => cancelRequest.mutate(albumId)}
      onOpenAlbum={(albumId) => void navigate({ to: '/albums/$albumId', params: { albumId } as never })}
      retryPending={retry.isPending}
      retryError={retry.isError ? actionProblem(retry.error, 'Could not queue the albums.') : null}
      onRetrySelected={() => {
        if (selectedIds.size === 0) return;
        retry.mutate({ albumIds: Array.from(selectedIds) });
        setSelectedIds(new Set());
      }}
      onRetryReason={() => {
        if (!reason) return;
        retry.mutate({ reason });
        setSelectedIds(new Set());
      }}
      onRetryOne={(albumId) => retry.mutate({ albumIds: [albumId] })}
      onManualMatch={async (albumId, input) => {
        await manualMatch.mutateAsync({ albumId, input });
      }}
    />
  );
}

// Legacy export for backwards compatibility
export function IdentifyPage() {
  return (
    <div className={styles.container}>
      <IdentifyPanel />
    </div>
  );
}
