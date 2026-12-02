/**
 * Manual release matching input, missing-tracks table, duplicates list, and
 * expanded body renderer for each album attention / inspector row.
 */
import type { ReactNode } from 'react';
import type { IdentifyRequestView } from '@tagave/shared';
import { Link } from '@tanstack/react-router';
import { Button, KebabIcon, LinkButton, Menu, embossClassName } from '../../../ui/primitives';
import { GapChoices, ReopenGapButton } from '../../care/GapChoices';
import { IdentifyRequestPanel } from '../../care/IdentifyRequestPanel';
import { GAP_KIND_LABEL, doneLabel, gapLine, qualityFlagOf, taskText, wrongFix, type WrongFix } from '../../care/gapTasks';
import { requestKeyOf, type AlbumTab, type AttentionItem } from '../albumAttention';
import { STATE_LABEL, dur } from '../albumFormat';
import { describeQualityFlag, type QualityIssue } from '../qualityFlags';
import type { AlbumDetail, Gap } from './albumDetailTypes';
import { CandidateTable, TrackComparison } from './AlbumMatchTable';
import styles from './AlbumAttentionBody.module.css';

type DuplicateAlbum = AlbumDetail['duplicates'][number];

export const PANEL_MATCH_INPUT = 'manual-match-input';
export const ROW_MATCH_INPUT = 'manual-match-input-row';

export interface ManualMatchFormProps {
  inputId: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onClose: () => void;
  requestLive: boolean;
  isPending: boolean;
  error: string | null;
}

export function ManualMatchForm({
  inputId, value, onChange, onSubmit, onClose, requestLive, isPending, error,
}: ManualMatchFormProps) {
  return (
    <div className={styles.mbidRow}>
      <input
        id={inputId}
        aria-label="Release URL or ID for manual matching"
        className={styles.mbidInput}
        placeholder={requestLive ? 'A request is queued. Cancel it to submit another' : 'MusicBrainz release or release-group link / ID, or a Discogs release link'}
        value={value}
        disabled={requestLive}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && value.trim() && !requestLive) onSubmit();
          if (e.key === 'Escape') onClose();
        }}
      />
      <Button variant="secondary" onClick={onSubmit} disabled={!value.trim() || isPending || requestLive}>
        {isPending ? 'Queuing…' : 'Match'}
      </Button>
      {error && <span className={styles.mbidError}>{error}</span>}
    </div>
  );
}

export function ManualMatchPanel({
  variant, onClose, form,
}: {
  variant: 'panel' | 'inspector';
  onClose: () => void;
  form: ReactNode;
}) {
  return (
    <div className={variant === 'inspector' ? styles.manualInspector : styles.manualPanel}>
      <div className={styles.manualHead}>
        <span className={styles.manualTitle}>Match to a release</span>
        <Button variant="quiet" size="sm" onClick={onClose}>Close</Button>
      </div>
      {form}
    </div>
  );
}

function MissingTracksTable({ album }: { album: AlbumDetail }) {
  if (album.missingTracks.length === 0) return null;
  return (
    <table className={styles.missingTable}>
      <tbody>
        {album.missingTracks.map((m, i) => (
          <tr key={i}>
            <td className={`${styles.num} ${styles.missingNo}`}>
              {(album.discCount ?? 1) > 1 ? `${m.disc}-` : ''}
              {m.position}
            </td>
            <td className={styles.missingTitle}>{m.title}</td>
            <td className={`${styles.num} ${styles.missingLen}`}>{dur(m.lengthMs)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function DuplicatesList({
  duplicates,
  maintenance,
  deleteAction,
}: {
  duplicates: DuplicateAlbum[];
  maintenance: boolean;
  deleteAction: { label: string; album: (id: string, title: string) => void } | null;
}) {
  if (duplicates.length === 0) return null;
  return (
    <ul className={styles.plainList}>
      {duplicates.map((d) => (
        <li key={d.id} className={deleteAction && maintenance ? styles.copyRow : undefined}>
          <div>
            <Link to="/albums/$albumId" params={{ albumId: d.id }}>{d.title ?? 'Untitled'}</Link>
            <span className={styles.muted}> · {[d.formats?.join('/'), `${d.trackCount} tracks`, STATE_LABEL[d.state] ?? d.state].filter(Boolean).join(' · ')}</span>
            {d.dirPaths?.[0] && <span className={styles.pathLine}>{d.dirPaths[0]}</span>}
          </div>
          {deleteAction && maintenance && (
            <Menu
              label={`More for ${d.title ?? 'this copy'}${d.dirPaths?.[0] ? ` (${d.dirPaths[0]})` : ''}`}
              items={[{ key: 'delete', label: deleteAction.label, tone: 'danger', onSelect: () => deleteAction.album(d.id, d.title ?? 'Untitled') }]}
              triggerClassName={embossClassName('page', styles.copyMore)}
              icon={<KebabIcon />}
            />
          )}
        </li>
      ))}
    </ul>
  );
}

export interface AlbumAttentionBodyProps {
  item: AttentionItem;
  album: AlbumDetail;
  request: IdentifyRequestView | null;
  requestLive: boolean;
  gapById: Map<string, Gap>;
  openFlags: Record<string, unknown>;
  duplicates: DuplicateAlbum[];
  maintenance: boolean;
  canSplit: boolean;
  showExcluded: boolean;
  onToggleExcluded: () => void;
  onAcceptCandidate: (id: string) => void;
  onExcludeCandidate: (id: string) => void;
  candidateBusy: boolean;
  onCancelRequest: () => void;
  cancellingRequest: boolean;
  cancelRequestError: string | null;
  onDismissRequest: (key: string | null) => void;
  onSwitchEdition: (mbid: string) => void;
  switchingMbid: string | null;
  switchError: string | null;
  onEditTags: () => void;
  onOpenSection: (tab: AlbumTab) => void;
  onOpenTag: () => void;
  onReidentify: () => void;
  reidentifyPending: boolean;
  onFetchArt: () => void;
  fetchArtPending: boolean;
  onRefresh: () => void;
  embedReady: boolean;
  embedPending: boolean;
  embedError: string | null;
  onEmbedCover: () => void;
  onSplitFormat: (keep: 'lossless' | 'lossy') => void;
  folderBusy: boolean;
  deleteAction: { label: string; album: (id: string, title: string) => void } | null;
  manualMatchForm: ReactNode;
}

export function AlbumAttentionBody({
  item,
  album,
  request,
  requestLive,
  gapById,
  openFlags,
  duplicates,
  maintenance,
  canSplit,
  showExcluded,
  onToggleExcluded,
  onAcceptCandidate,
  onExcludeCandidate,
  candidateBusy,
  onCancelRequest,
  cancellingRequest,
  cancelRequestError,
  onDismissRequest,
  onSwitchEdition,
  switchingMbid,
  switchError,
  onEditTags,
  onOpenSection,
  onOpenTag,
  onReidentify,
  reidentifyPending,
  onFetchArt,
  fetchArtPending,
  onRefresh,
  embedReady,
  embedPending,
  embedError,
  onEmbedCover,
  onSplitFormat,
  folderBusy,
  deleteAction,
  manualMatchForm,
}: AlbumAttentionBodyProps) {
  const gaps = (item.gapIds ?? []).map((id) => gapById.get(id)).filter((g): g is Gap => !!g);
  const g = gaps[0];
  const taskSubject = { title: album.release?.title ?? album.title, folder: album.dirPaths?.[0] ?? null };
  const shortDate = (iso: string | null | undefined) =>
    (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '');
  const qualityIssue = (gap: Gap): QualityIssue | null => {
    const f = qualityFlagOf(gap);
    return f ? describeQualityFlag(f.key, f.value, openFlags, { mixed: album.mixed }) : null;
  };
  const wrongFixAction = (fix: WrongFix) => {
    if (fix.action === 'editions') return <Button variant="quiet" size="sm" onClick={() => onOpenSection('editions')}>{fix.actionLabel}</Button>;
    if (fix.action === 'reidentify') {
      return (
        <Button variant="quiet" size="sm" onClick={onReidentify} disabled={reidentifyPending || requestLive}>
          {reidentifyPending ? 'Queued…' : fix.actionLabel}
        </Button>
      );
    }
    if (fix.action === 'follow-rules') return <LinkButton variant="quiet" size="sm" to="/settings/$section" params={{ section: 'follow-rules' }}>{fix.actionLabel}</LinkButton>;
    return null;
  };

  switch (item.kind) {
    case 'request':
      return request ? (
        <IdentifyRequestPanel
          request={request}
          onCancel={onCancelRequest}
          cancelling={cancellingRequest}
          cancelError={cancelRequestError}
          onPick={onSwitchEdition}
          picking={switchingMbid}
          pickError={switchError}
          {...(requestLive ? {} : { onDismiss: () => onDismissRequest(requestKeyOf(request)) })}
        />
      ) : null;
    case 'review':
    case 'unmatched':
      return (
        <div className={styles.stack}>
          <CandidateTable
            candidates={album.candidates}
            localTrackCount={album.trackCount}
            localTracks={album.tracks}
            showExcluded={showExcluded}
            onToggleExcluded={onToggleExcluded}
            onAccept={onAcceptCandidate}
            onExclude={onExcludeCandidate}
            busy={candidateBusy}
          />
          <div>
            <p className={styles.hint}>Not listed? Paste the release you have.</p>
            {manualMatchForm}
          </div>
        </div>
      );
    case 'merge':
      return (
        <div className={styles.stack}>
          <p className={styles.bodyText}>
            {(album.mergeCandidates?.length ?? 0) === 1 ? 'Another album is' : 'Other albums are'} called “{album.title}” with tracks that fit this one: no track number twice.
            Treating them as one album moves nothing on disk, survives rescans and can be split back.
          </p>
          <ul className={styles.plainList}>
            {(album.mergeCandidates ?? []).map((c) => (
              <li key={c.id}>
                <Link to="/albums/$albumId" params={{ albumId: c.id }}>{c.artist ?? 'Unknown artist'}</Link>
                <span className={styles.muted}> · {c.trackCount ?? 0} track{c.trackCount === 1 ? '' : 's'}</span>
                {c.dirPaths[0] && <span className={styles.pathLine}>{c.dirPaths[0]}</span>}
              </li>
            ))}
          </ul>
          <div className={styles.inlineActions}>
            <Button variant="quiet" size="sm" onClick={onEditTags}>Set album values instead</Button>
          </div>
        </div>
      );
    case 'merged':
      return (
        <div className={styles.stack}>
          <p className={styles.bodyText}>These tracks were treated as one album; the files stay where they are.</p>
          <div className={styles.inlineActions}><Button variant="quiet" size="sm" onClick={onEditTags}>Set album values</Button></div>
        </div>
      );
    case 'task-done':
      return (
        <ul className={styles.plainList}>
          {gaps.map((t) => (
            <li key={t.id}>
              <span className={styles.taskDoneText}>{taskText(t, taskSubject)}</span>
              <span className={styles.muted}> · {doneLabel({ resolvedAt: t.resolvedAt ?? null, subjectGone: false })}</span>
            </li>
          ))}
        </ul>
      );
    case 'gap':
      if (!g) return null;
      return (
        <div className={`${styles.stack} ${styles.gapBody}`}>
          <p className={styles.bodyText}>{gapLine(g, { all: openFlags, mixed: album.mixed })}.</p>
          {g.kind === 'incomplete_album' && <MissingTracksTable album={album} />}
          {g.kind === 'duplicate' && <DuplicatesList duplicates={duplicates} maintenance={maintenance} deleteAction={deleteAction} />}
          <GapChoices compact gapId={g.id} subject={GAP_KIND_LABEL[g.kind] ?? g.kind} onDecided={onRefresh} />
        </div>
      );
    case 'missing':
      return (
        <div className={`${styles.stack} ${styles.gapBody}`}>
          <p className={styles.bodyText}>The choices appear after the next gap check, which runs after a scan finds new files and every night.</p>
          <MissingTracksTable album={album} />
        </div>
      );
    case 'quality': {
      if (!g) return null;
      const f = qualityIssue(g);
      if (!f) return null;
      return (
        <div className={`${styles.stack} ${styles.gapBody}`}>
          <p className={styles.bodyText}>{f.explain}{f.guidance && <> {f.guidance}</>}</p>
          {f.affected?.map((line) => <div key={line} className={styles.affected}>{line}</div>)}
          {f.key === 'noEmbeddedArt' && canSplit && embedReady && (
            <>
              <Button variant="secondary" size="sm" disabled={embedPending} onClick={onEmbedCover}>
                {embedPending ? 'Queuing cover embedding…' : 'Embed local cover'}
              </Button>
              {embedError && <p role="alert">{embedError}</p>}
            </>
          )}
          {f.action === 'split' && (
            <div className={styles.inlineActions}>
              <Button variant="secondary" size="sm" onClick={() => onSplitFormat('lossless')} disabled={folderBusy}>Split off lossy copies</Button>
              <Button variant="quiet" size="sm" onClick={() => onSplitFormat('lossy')} disabled={folderBusy}>…or split off lossless</Button>
            </div>
          )}
          <GapChoices compact gapId={g.id} subject={f.title} onDecided={onRefresh} />
        </div>
      );
    }
    case 'duplicates':
      return <DuplicatesList duplicates={duplicates} maintenance={maintenance} deleteAction={deleteAction} />;
    case 'lengths':
      return <TrackComparison tracks={album.tracks} onlyDifferences />;
    case 'tasks':
      return (
        <ul className={styles.taskList}>
          {gaps.map((t) => {
            const f = t.kind === 'quality' ? qualityIssue(t) : null;
            return (
              <li key={t.id}>
                <div>
                  <span className={styles.taskText}>{taskText(t, taskSubject)}</span>
                  <span className={styles.muted}> · added {shortDate(t.acceptedAt)}{t.note ? ` · ${t.note}` : ''}</span>
                </div>
                <div className={styles.inlineActions}>
                  {f?.action === 'tags' && <Button variant="quiet" size="sm" onClick={onOpenTag}>Fix tags</Button>}
                  {f?.action === 'art' && <Button variant="quiet" size="sm" onClick={onFetchArt} disabled={fetchArtPending}>Fetch art</Button>}
                  <ReopenGapButton gapId={t.id} onDecided={onRefresh} title="Take it off your task list; it shows as an issue again">Remove from tasks</ReopenGapButton>
                </div>
              </li>
            );
          })}
          <li className={styles.taskFoot}><LinkButton variant="quiet" size="sm" to="/work" search={{ tab: 'tasks' }}>All tasks</LinkButton></li>
        </ul>
      );
    case 'hidden':
      return (
        <ul className={styles.taskList}>
          {gaps.map((h) => {
            const wrong = h.dismissReason === 'wrong_data';
            const fix = wrong ? wrongFix(h) : null;
            const f = h.kind === 'quality' ? qualityFlagOf(h) : null;
            const label = f ? describeQualityFlag(f.key, f.value).title : GAP_KIND_LABEL[h.kind] ?? h.kind;
            return (
              <li key={h.id}>
                <div>
                  <span className={styles.taskText}>{label}</span>
                  <span className={styles.muted}> · {wrong ? 'you marked this as wrong' : 'not a problem, hidden by you'}</span>
                  {fix && <p className={styles.hint}>{fix.text}</p>}
                </div>
                <div className={styles.inlineActions}>
                  {fix && wrongFixAction(fix)}
                  <ReopenGapButton gapId={h.id} onDecided={onRefresh}>Show again</ReopenGapButton>
                </div>
              </li>
            );
          })}
        </ul>
      );
    default:
      return null;
  }
}
