/**
 * Library care › Organize (§5.2, owner, 0081): 2-pane Master-Detail studio
 * workbench for albums whose folder or file names differ from the naming rules.
 * - Top: compact 1-line summary bar (In place · Left alone · Default rules)
 *   + Organize N primary CTA.
 * - Left: flat 6px filter chips (All / Wrong folder / Wrong names) + Select all
 *   + checkbox 2-line queue rows.
 * - Right: 64px cover, Open album ↗, exact from -> to folder diff & sample
 *   filename diff, and queue selection toggle.
 */
import { useMemo, useState } from 'react';
import { Link } from '@tanstack/react-router';
import type { OrganizeAlbum } from '@tagave/shared';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import { useOrganize, useRunOrganize } from '../settings/naming/useNaming';
import { Button, CoverArt, EmptyState, showToast } from '../../ui/primitives';
import { CareDetailPane, CareFilterBar, CareQueueRow, CareSplitPane } from './CareSplitPane';
import own from './OrganizePage.module.css';

type OrganizeKind = 'wrongFolder' | 'wrongNames';
interface OrganizeEntry {
  album: OrganizeAlbum;
  kind: OrganizeKind;
}

const songs = (n: number) => (n === 1 ? '1 song' : `${n} songs`);

export function OrganizePanel() {
  const { libraryId } = useCurrentLibrary();
  const { data, isLoading, isError, refetch } = useOrganize(libraryId);
  const run = useRunOrganize(libraryId);
  const [filter, setFilter] = useState<'all' | OrganizeKind>('all');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [activeId, setActiveId] = useState<string | null>(null);

  const allEntries = useMemo<OrganizeEntry[]>(() => {
    if (!data) return [];
    return [
      ...data.wrongFolder.map((album) => ({ album, kind: 'wrongFolder' as const })),
      ...data.wrongNames.map((album) => ({ album, kind: 'wrongNames' as const })),
    ];
  }, [data]);

  const visible = useMemo(
    () => (filter === 'all' ? allEntries : allEntries.filter((e) => e.kind === filter)),
    [allEntries, filter],
  );

  if (isLoading) return <p className={own.stateText}>Loading…</p>;
  if (isError || !data) {
    return (
      <p role="alert" className={own.errorState}>
        Couldn’t load. <Button variant="quiet" size="sm" onClick={() => void refetch()}>Try again</Button>
      </p>
    );
  }

  const toggle = (id: string, on: boolean) => setSelected((prev) => {
    const next = new Set(prev);
    if (on) next.add(id); else next.delete(id);
    return next;
  });
  const toggleAllVisible = (on: boolean) => setSelected((prev) => {
    const next = new Set(prev);
    for (const entry of visible) {
      if (on) next.add(entry.album.albumId); else next.delete(entry.album.albumId);
    }
    return next;
  });

  const listed = new Set(allEntries.map((e) => e.album.albumId));
  const chosen = [...selected].filter((id) => listed.has(id));
  const allVisibleChecked = visible.length > 0 && visible.every((e) => selected.has(e.album.albumId));

  const organize = () => run.mutate(chosen, {
    onSuccess: ({ queued }) => {
      setSelected(new Set());
      showToast({ message: `${queued.toLocaleString()} queued` });
    },
    onError: (err) => showToast({ message: (err as { detail?: string })?.detail ?? 'Not organized. Try again.', tone: 'danger' }),
  });

  return (
    <div className={own.splitContainer}>
      <div className={own.summaryBar}>
        <dl className={own.values}>
          <div><dt>In place</dt><dd>{data.inPlace.toLocaleString()}</dd></div>
          <div><dt>Left alone</dt><dd>{data.leftAlone.toLocaleString()}</dd></div>
          {!data.saved && (
            <div>
              <dt>Rules</dt>
              <dd><Link to="/settings/$section" params={{ section: 'library' }} className={own.inlineLink}>Default rules</Link></dd>
            </div>
          )}
        </dl>
        <Button size="sm" onClick={organize} loading={run.isPending} disabled={chosen.length === 0 || run.isPending}>
          {chosen.length > 0 ? `Organize ${chosen.length.toLocaleString()}` : 'Organize'}
        </Button>
      </div>

      {allEntries.length === 0 ? (
        <div className={own.emptyWrap}><EmptyState title="All in place" /></div>
      ) : (
        <CareSplitPane
          items={visible}
          getId={(e) => e.album.albumId}
          selectedId={activeId}
          onSelect={setActiveId}
          listLabel="Albums to organize"
          mobileBackLabel="Organize"
          toolbar={
            <>
              <CareFilterBar
                label="Organize filter"
                value={filter}
                onChange={(v) => { setFilter(v as 'all' | OrganizeKind); setActiveId(null); }}
                options={[
                  { value: 'all', label: 'All', count: allEntries.length },
                  { value: 'wrongFolder', label: 'Wrong folder', count: data.wrongFolder.length },
                  { value: 'wrongNames', label: 'Wrong names', count: data.wrongNames.length },
                ]}
              />
              {visible.length > 0 && (
                <label className={own.selectAll}>
                  <input type="checkbox" checked={allVisibleChecked} onChange={(e) => toggleAllVisible(e.target.checked)} />
                  <span>{chosen.length > 0 ? `${chosen.length} selected` : 'Select all'}</span>
                </label>
              )}
            </>
          }
          emptyList={<EmptyState title="Nothing in this filter" />}
          renderRow={({ album: a, kind }, { selected: isActive, open }) => {
            const subParts = [
              kind === 'wrongFolder' ? 'Wrong folder' : 'Wrong names',
              songs(a.files),
              a.renamed > 0 ? `${a.renamed.toLocaleString()} renamed` : null,
            ].filter(Boolean).join(' · ');
            return (
              <CareQueueRow
                itemId={a.albumId}
                selected={isActive}
                onSelect={open}
                leading={
                  <input
                    type="checkbox"
                    className={own.checkbox}
                    aria-label={a.title}
                    checked={selected.has(a.albumId)}
                    onChange={(e) => toggle(a.albumId, e.target.checked)}
                  />
                }
                primary={`${a.artist ? `${a.artist} · ` : ''}${a.title}`}
                secondary={subParts}
              />
            );
          }}
          renderDetail={({ album: a, kind }) => {
            const isChecked = selected.has(a.albumId);
            return (
              <CareDetailPane
                cover={<CoverArt src={`/api/v1/images/album/${a.albumId}`} title={a.title} compact />}
                title={a.title}
                subtitle={a.artist ?? undefined}
                meta={[
                  kind === 'wrongFolder' ? 'Wrong folder' : 'Wrong names',
                  songs(a.files),
                  a.renamed > 0 ? `${a.renamed.toLocaleString()} renamed` : null,
                ].filter(Boolean).join(' · ')}
                headerAction={
                  <Link to="/albums/$albumId" params={{ albumId: a.albumId }} className={own.openLink}>
                    Open album ↗
                  </Link>
                }
                actions={
                  <Button
                    variant={isChecked ? 'secondary' : 'primary'}
                    size="sm"
                    onClick={() => toggle(a.albumId, !isChecked)}
                  >
                    {isChecked ? 'Remove from batch' : 'Select for organize'}
                  </Button>
                }
              >
                {a.fromDir !== a.toDir && (
                  <div className={own.section}>
                    <h3 className={own.sectionLabel}>Folder path</h3>
                    <div className={own.diffBox}>
                      <div className={own.diffLine}><span className={own.diffTag}>From</span><span className={own.monoText}>{a.fromDir || '/'}</span></div>
                      <div className={own.diffLine}><span className={own.diffTag}>To</span><span className={own.monoTo}>{a.toDir}</span></div>
                    </div>
                  </div>
                )}

                {a.sample && (
                  <div className={own.section}>
                    <h3 className={own.sectionLabel}>Sample file rename</h3>
                    <div className={own.diffBox}>
                      <div className={own.diffLine}><span className={own.diffTag}>From</span><span className={own.monoText}>{a.sample.from}</span></div>
                      <div className={own.diffLine}><span className={own.diffTag}>To</span><span className={own.monoTo}>{a.sample.to}</span></div>
                    </div>
                  </div>
                )}
              </CareDetailPane>
            );
          }}
        />
      )}
    </div>
  );
}
