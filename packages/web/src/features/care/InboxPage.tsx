/**
 * Library care › Inbox (§5.2, owner, 0081): 2-pane Master-Detail studio
 * workbench for albums dropped in the drop pool.
 * - Left: buttonless 2-line queue rows (folder + status / song count / match %).
 * - Right: exact from -> to path diff, existing album link, track pairing
 *   table, release picker, and unclipped bottom action bar (Accept, Replace,
 *   Keep both, Pick release, Skip).
 */
import { useEffect, useState, type FormEvent } from 'react';
import { Link } from '@tanstack/react-router';
import type { InboxAction, InboxItem, PoolCandidate } from '@tagave/shared';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import { releaseMbidOf, useInbox, useInboxAction } from '../settings/naming/useNaming';
import { Badge, Button, EmptyState, Input, showToast, type BadgeTone } from '../../ui/primitives';
import { CareDetailPane, CareQueueRow, CareSplitPane } from './CareSplitPane';
import own from './OrganizePage.module.css';

const REASON: Record<NonNullable<InboxItem['reason']>, string> = {
  unsure: 'Unsure',
  unidentified: 'Unidentified',
  in_library: 'Already in library',
  failed: 'Failed',
  undone: 'Undone',
};

const STATE: Record<InboxItem['state'], string> = {
  waiting: 'Waiting',
  identifying: 'Identifying',
  inbox: 'Inbox',
  importing: 'Importing',
  imported: 'Imported',
  skipped: 'Skipped',
};

export function inboxLabel(item: Pick<InboxItem, 'state' | 'reason'>): string {
  return item.state === 'inbox' && item.reason ? REASON[item.reason] : STATE[item.state];
}

function inboxTone(item: Pick<InboxItem, 'state' | 'reason'>): BadgeTone {
  if (item.reason === 'failed') return 'danger';
  if (item.reason === 'unsure' || item.reason === 'in_library') return 'warning';
  if (item.state === 'imported') return 'success';
  if (item.state === 'identifying' || item.state === 'importing') return 'info';
  return 'neutral';
}

const releaseText = (c: PoolCandidate) => [c.title, c.artist, c.year ? String(c.year) : null].filter(Boolean).join(' · ');

function Pairing({ item }: { item: InboxItem }) {
  return (
    <div className={own.pairing}>
      <span className={own.pairHead}>File</span>
      <span className={own.pairHead}>Matched track</span>
      <span className={`${own.pairHead} ${own.pct}`}>Match</span>
      {item.pairing.map((p) => {
        const pos = p.position !== null ? `${p.disc !== null ? `${p.disc}-` : ''}${p.position}` : null;
        return (
          <div key={p.relPath} className={own.pairRow}>
            <span className={own.file}>{p.relPath.split('/').pop()}</span>
            <span>{pos ? `${pos} ${p.title ?? ''}` : 'Unknown'}</span>
            <span className={`${own.pct} ${p.confidence !== null && p.confidence < 60 ? own.low : ''}`}>
              {p.confidence !== null ? `${p.confidence}%` : 'Unknown'}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function PickRelease({ item, busy, onPick }: { item: InboxItem; busy: boolean; onPick: (mbid: string) => void }) {
  const [text, setText] = useState('');
  const mbid = releaseMbidOf(text);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (mbid) onPick(mbid);
  };
  return (
    <div className={own.pick}>
      {item.candidates.filter((c) => c.mbid).map((c) => (
        <div key={c.releaseId} className={own.candidateRow}>
          <span className={own.candidateText}>{releaseText(c)} · {c.percent}%</span>
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => onPick(c.mbid!)}>
            Use
          </Button>
        </div>
      ))}
      <form className={own.pickForm} onSubmit={submit}>
        <Input dense aria-label="MusicBrainz release" placeholder="MusicBrainz URL or MBID" value={text} spellCheck={false} autoComplete="off" onChange={(e) => setText(e.target.value)} />
        <Button type="submit" variant="secondary" size="sm" disabled={!mbid || busy}>Pick</Button>
      </form>
    </div>
  );
}

export function InboxPanel() {
  const { libraryId } = useCurrentLibrary();
  const { data, isLoading, isError, refetch } = useInbox(libraryId);
  const action = useInboxAction(libraryId);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pickingFor, setPickingFor] = useState<string | null>(null);

  useEffect(() => {
    setPickingFor(null);
  }, [selectedId]);

  if (isLoading) return <p className={own.stateText}>Loading…</p>;
  if (isError || !data) {
    return (
      <p role="alert" className={own.errorState}>
        Couldn’t load. <Button variant="quiet" size="sm" onClick={() => void refetch()}>Try again</Button>
      </p>
    );
  }
  if (data.items.length === 0) {
    return <div className={own.emptyWrap}><EmptyState title="Inbox empty" /></div>;
  }

  const runAction = (itemId: string, a: InboxAction) => {
    action.mutate({ itemId, action: a }, {
      onError: (err) => showToast({ message: (err as { detail?: string })?.detail ?? 'Not done. Try again.', tone: 'danger' }),
    });
  };

  return (
    <div className={own.splitContainer}>
      <CareSplitPane
        items={data.items}
        getId={(i) => i.id}
        selectedId={selectedId}
        onSelect={setSelectedId}
        listLabel="Drop pool inbox"
        mobileBackLabel="Inbox"
        renderRow={(item, { selected, open }) => {
          const songsText = item.files === 1 ? '1 song' : `${item.files} songs`;
          const secondary = [
            inboxLabel(item),
            songsText,
            item.best ? `${item.best.percent}%` : null,
          ].filter(Boolean).join(' · ');
          return (
            <CareQueueRow
              itemId={item.id}
              selected={selected}
              onSelect={open}
              primary={item.folder}
              secondary={secondary}
            />
          );
        }}
        renderDetail={(item) => {
          const busy = action.isPending && action.variables?.itemId === item.id;
          const decide = item.state === 'inbox' || item.state === 'skipped';
          const inLibrary = item.reason === 'in_library';
          const picking = pickingFor === item.id;

          return (
            <CareDetailPane
              title={item.folder}
              subtitle={item.best ? `${releaseText(item.best)} · ${item.best.percent}%` : undefined}
              meta={
                <span className={own.metaInline}>
                  <Badge variant="dot" tone={inboxTone(item)}>{inboxLabel(item)}</Badge>
                  <span>{item.files === 1 ? '1 song' : `${item.files} songs`}</span>
                </span>
              }
              headerAction={
                inLibrary && item.existing ? (
                  <Link to="/albums/$albumId" params={{ albumId: item.existing.albumId }} className={own.openLink}>
                    Open existing ↗
                  </Link>
                ) : undefined
              }
              actions={
                <>
                  {decide && inLibrary && (
                    <>
                      <Button variant="primary" size="sm" disabled={busy} onClick={() => runAction(item.id, { action: 'replace' })}>Replace</Button>
                      <Button variant="secondary" size="sm" disabled={busy} onClick={() => runAction(item.id, { action: 'keepBoth' })}>Keep both</Button>
                    </>
                  )}
                  {decide && !inLibrary && (
                    <>
                      {item.best && (
                        <Button variant="primary" size="sm" disabled={busy} onClick={() => runAction(item.id, { action: 'accept' })}>Accept</Button>
                      )}
                      <Button variant="secondary" size="sm" aria-expanded={picking} onClick={() => setPickingFor(picking ? null : item.id)}>
                        {picking ? 'Hide release picker' : 'Pick release…'}
                      </Button>
                    </>
                  )}
                  {(item.state === 'inbox' || item.state === 'waiting') && (
                    <Button variant="quiet" size="sm" disabled={busy} onClick={() => runAction(item.id, { action: 'skip' })}>Skip</Button>
                  )}
                </>
              }
            >
              {item.toDir && (
                <div className={own.section}>
                  <h3 className={own.sectionLabel}>Destination</h3>
                  <div className={own.diffBox}>
                    <div className={own.diffLine}><span className={own.diffTag}>From</span><span className={own.monoText}>{item.folder}</span></div>
                    <div className={own.diffLine}><span className={own.diffTag}>To</span><span className={own.monoTo}>{item.toDir}</span></div>
                  </div>
                </div>
              )}

              {inLibrary && item.existing && (
                <div className={own.section}>
                  <h3 className={own.sectionLabel}>Existing album</h3>
                  <p className={own.detailText}>
                    <Link to="/albums/$albumId" params={{ albumId: item.existing.albumId }} className={own.inlineLink}>
                      {item.existing.title}
                    </Link>
                    {item.existing.artist ? ` · ${item.existing.artist}` : ''}
                  </p>
                </div>
              )}

              {item.error && (
                <div className={own.section}>
                  <h3 className={own.sectionLabel}>Error</h3>
                  <p className={own.errorInline}>{item.error}</p>
                </div>
              )}

              {picking && (
                <div className={own.section}>
                  <h3 className={own.sectionLabel}>Pick release</h3>
                  <PickRelease item={item} busy={busy} onPick={(releaseMbid) => runAction(item.id, { action: 'pick', releaseMbid })} />
                </div>
              )}

              {item.pairing.length > 0 && (
                <div className={own.section}>
                  <h3 className={own.sectionLabel}>Track pairing</h3>
                  <Pairing item={item} />
                </div>
              )}
            </CareDetailPane>
          );
        }}
      />
    </div>
  );
}
