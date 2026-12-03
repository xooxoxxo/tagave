/**
 * Library care (§5): dedicated 236px Care drilldown rail (Triage / Automation /
 * Files & jobs) + flush header + 2-pane Master-Detail Studio Workbench
 * (Resolve gaps, Identify, Autotagger Step 1 & 3, Tag plan detail, Genre
 * mapping) and <=900px mobile view-switcher + List -> Detail stack.
 * Pure views with static fixtures: nothing asks the server.
 */
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState, type ReactNode } from 'react';
import { AccountFooter } from '../app/shell/AccountFooter';
import { CareShell } from '../features/care/CareShell';
import { MaintenanceControlView } from '../features/care/MaintenanceControl';
import { Badge, Banner, Button, Input, SegmentedControl, Select } from '../ui/primitives';
import { AttentionView, type AttentionGapItem } from '../features/care/AttentionPage';
import { IdentifyView } from '../features/care/IdentifyPage';
import { GenreMappingView } from '../features/settings/SettingsGenresPage';
import { AutotaggerView } from '../features/care/review/AutotaggerPanel';
import { AutotaggerSetupView } from '../features/care/review/AutotaggerSetup';
import { draftOf } from '../features/care/review/autotaggerDraft';
import { careNavGroups, isSplitCareView, type CareViewId, type WorkTabsInput } from '../features/care/workTabs';
import type { IdentifyStatsResponse, TriageItem } from '../features/care/useIdentify';
import { COVER_SRC } from './fixtures';
import { AGREEMENT, BANDS, CHECK, LIBRARY_JEV, LIBRARY_LOCAL, MODELS, MODULE, RUN_DONE } from './autotaggerFixtures';
import planStyles from '../features/plans/PlanPage.module.css';
import { LabWorkbench } from './integrityLab';

const noop = () => undefined;
const counts = { queue: 42, identify: 98, attention: 12, tasks: 5, inbox: 3 };
const EDITOR: WorkTabsInput = { owner: false, editor: true, lidarrOn: false, autotaggerOn: true, counts };
const OWNER: WorkTabsInput = { owner: true, editor: true, lidarrOn: true, autotaggerOn: true, counts };

const storyFooter = (owner: boolean) => (
  <AccountFooter
    name="Robin"
    email="robin@example.com"
    role={owner ? 'owner' : 'editor'}
    dot={null}
    onNavigate={noop}
    onSignOut={noop}
  />
);

const GAP_FIXTURES: AttentionGapItem[] = [
  {
    id: 'gap-1',
    kind: 'incomplete_album',
    subjectType: 'local_album',
    subjectId: 'alb-1',
    subjectTitle: 'OK Computer',
    subjectArtist: 'Radiohead',
    folder: 'Radiohead/1997 - OK Computer',
    firstSeenAt: '2026-11-12T10:00:00Z',
    coverUrl: COVER_SRC,
    details: {
      have: 10,
      want: 12,
      missing: [
        { disc: 1, position: 1, title: 'Airbag', lengthMs: 284_000 },
        { disc: 1, position: 4, title: 'Exit Music (For a Film)', lengthMs: 264_000 },
      ],
    },
  },
  {
    id: 'gap-2',
    kind: 'one_file_album',
    subjectType: 'local_album',
    subjectId: 'alb-2',
    subjectTitle: 'Selected Ambient Works 85–92',
    subjectArtist: 'Aphex Twin',
    folder: 'Aphex Twin/1992 - Selected Ambient Works 85-92',
    firstSeenAt: '2026-11-14T18:20:00Z',
    coverUrl: COVER_SRC,
    details: { tracks: 13, fileMs: 4_473_000, releaseMs: 4_472_000 },
  },
  {
    id: 'gap-3',
    kind: 'quality',
    flag: 'noCover',
    subjectType: 'local_album',
    subjectId: 'alb-3',
    subjectTitle: 'Untrue',
    subjectArtist: 'Burial',
    folder: 'Burial/2007 - Untrue',
    firstSeenAt: '2026-11-18T09:15:00Z',
    coverUrl: null,
    details: { flags: { noCover: true } },
  },
  {
    id: 'gap-4',
    kind: 'duplicate',
    subjectType: 'local_album',
    subjectId: 'alb-4',
    subjectTitle: 'Ambient 1: Music for Airports',
    subjectArtist: 'Brian Eno',
    folder: 'Brian Eno/1978 - Ambient 1',
    firstSeenAt: '2026-11-20T14:40:00Z',
    coverUrl: COVER_SRC,
    details: { count: 2 },
  },
];

const GAP_COUNTS: Record<string, number> = {
  incomplete_album: 4,
  duplicate: 2,
  quality: 4,
  one_file_album: 2,
};

const IDENTIFY_STATS: IdentifyStatsResponse = {
  total: 2418,
  identifiedShare: 0.9421,
  target: { share: 0.95, day: 10, days: 30, deadline: '2026-12-20', daysLeft: 20, needed: 19, requiredPerDay: 1, matched24h: 4, onTrack: true },
  states: { matched: 2278, needsReview: 42, unidentified: 98, pending: 0 },
  rate: { perMin: 0, perHour: 0 },
  etaSeconds: null,
  queue: { queued: 0, active: 0, retry: 0, failed: 0 },
  reasons: { no_tags: 14, no_candidates: 31, weak_candidates: 38, provider_errors: 11, job_failed: 4 },
  sources: { mbid: 1420, mb_search: 682, discogs_search: 134, user_mbid: 42, unknown: 0 },
  fastPath: { eligible: 1500, viaMbid: 1420, viaOther: 62, undecided: 18, pending: 0 },
  series: [],
  sweep: null,
};

const IDENTIFY_ITEMS: TriageItem[] = [
  {
    id: 'id-1',
    title: 'Untrue',
    artist: 'Burial',
    year: 2007,
    trackCount: 13,
    formats: ['FLAC'],
    dirPath: '/music/Burial/2007 - Untrue (Vinyl Rip)',
    state: 'unidentified',
    reason: 'weak_candidates',
    error: null,
    attempts: 3,
    lastIdentifyAt: '2026-11-29T18:00:00Z',
    best: { title: 'Untrue', year: 2007, distance: 0.31, source: 'musicbrainz' },
  },
  {
    id: 'id-2',
    title: 'Music Has the Right to Children',
    artist: 'Boards of Canada',
    year: 1998,
    trackCount: 18,
    formats: ['FLAC'],
    dirPath: '/music/Boards of Canada/MHTRTC',
    state: 'unidentified',
    reason: 'provider_errors',
    error: 'MusicBrainz HTTP 503 Service Unavailable after 3 retries',
    attempts: 4,
    lastIdentifyAt: '2026-11-30T11:30:00Z',
    best: null,
  },
  {
    id: 'id-3',
    title: 'Dummy',
    artist: 'Portishead',
    year: 1994,
    trackCount: 11,
    formats: ['MP3'],
    dirPath: '/music/Portishead/Dummy',
    state: 'unidentified',
    reason: 'no_tags',
    error: null,
    attempts: 1,
    lastIdentifyAt: '2026-11-28T08:15:00Z',
    best: null,
  },
];

function ResolveGapsWorkbench({ initialMobileDetail = false }: { initialMobileDetail?: boolean }) {
  const [kind, setKind] = useState('all');
  const [selectedId, setSelectedId] = useState<string | null>('gap-1');
  const items = kind === 'all' ? GAP_FIXTURES : GAP_FIXTURES.filter((g) => g.kind === kind);
  return (
    <AttentionView
      items={items}
      counts={GAP_COUNTS}
      kind={kind}
      onKind={(k) => { setKind(k); setSelectedId(null); }}
      selectedId={selectedId}
      onSelect={setSelectedId}
      canSplit
      onSplit={noop}
      onDecide={noop}
      keyboard={false}
      initialMobileDetail={initialMobileDetail}
    />
  );
}

function IdentifyWorkbench() {
  const [reason, setReason] = useState<string | null>(null);
  const [searchQ, setSearchQ] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>('id-1');
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const items = IDENTIFY_ITEMS.filter((i) => (!reason || i.reason === reason));
  return (
    <IdentifyView
      stats={IDENTIFY_STATS}
      items={items}
      totalItems={items.length}
      reason={reason}
      onReason={(r) => { setReason(r); setSelectedId(null); }}
      searchQ={searchQ}
      onSearchQ={setSearchQ}
      selectedId={selectedId}
      onSelect={setSelectedId}
      checkedIds={checked}
      onToggleItem={(id, on) => setChecked((prev) => { const next = new Set(prev); if (on) next.add(id); else next.delete(id); return next; })}
      onToggleAll={(on) => setChecked(on ? new Set(items.map((i) => i.id)) : new Set())}
      page={0}
      limit={100}
      onPage={noop}
      onRetryOne={noop}
      onRetrySelected={noop}
      coverUrlOf={() => COVER_SRC}
      keyboard={false}
    />
  );
}

function TagPlanDetailFixture() {
  const [organize, setOrganize] = useState<'off' | 'on'>('on');
  return (
    <div className={planStyles.workbench}>
      <div className={planStyles.mainCol}>
        <Banner tone="warning">
          <strong>Preflight checklist</strong>
          <ul className={planStyles.checklist}>
            <li className={planStyles.checkItem}>
              <div className={planStyles.checkRow}>
                <span className={planStyles.checkLine}>3 files · 1 album not identified</span>
                <span className={planStyles.reasonActions}>
                  <Button variant="secondary" size="sm" onClick={noop}>Identify</Button>
                  <Button variant="primary" size="sm" onClick={noop}>Set values</Button>
                </span>
              </div>
            </li>
            <li className={planStyles.checkItem}>4 changes · kept by field locks</li>
          </ul>
        </Banner>

        <div className={planStyles.tools}>
          <Select dense aria-label="Filter by write status" className={planStyles.select} value="" onChange={noop}>
            <option value="">all files</option>
          </Select>
          <Input dense className={planStyles.input} type="search" placeholder="Filter this page by path…" value="" onChange={noop} />
          <Button variant="ghost" size="sm" onClick={noop}>Collapse all</Button>
          <span className={planStyles.count}>1–3 of 48 files</span>
        </div>

        <div className={planStyles.files}>
          <div className={planStyles.file}>
            <button type="button" className={planStyles.fileRow} aria-expanded={true} onClick={noop}>
              <span className={`${planStyles.caret} ${planStyles.caretOpen}`}>▶</span>
              <span><Badge variant="dot" tone="info">pending</Badge></span>
              <span className={planStyles.path}>
                <span className={planStyles.pathDir}>Radiohead/1997 - OK Computer</span>
                <span className={planStyles.pathFile}>01 - Airbag.flac</span>
              </span>
              <span className={planStyles.pair}>
                <span className={planStyles.pairPos}>1</span>
                <span className={planStyles.pairTitle}>Airbag</span>
                <span className={planStyles.pairPct}>99%</span>
              </span>
              <span className={planStyles.fileFields}><span className={planStyles.nChanges}>2 changes</span></span>
            </button>
            <table className={planStyles.diff}>
              <colgroup><col className={planStyles.colField} /><col /><col /><col className={planStyles.colWhy} /></colgroup>
              <thead><tr><th>Field</th><th>Before</th><th>After</th><th>Why</th></tr></thead>
              <tbody>
                <tr>
                  <td className={planStyles.cellField}>albumartist</td>
                  <td className={planStyles.cellBefore} data-label="Before">(empty)</td>
                  <td className={planStyles.cellAfter} data-label="After">Radiohead</td>
                  <td className={planStyles.cellWhy} data-label="Why">fill</td>
                </tr>
                <tr>
                  <td className={planStyles.cellField}>musicbrainz_albumid</td>
                  <td className={planStyles.cellBefore} data-label="Before">(empty)</td>
                  <td className={planStyles.cellAfter} data-label="After">f1afec0b-26dd-3db5-9aa1-c91229a746c4</td>
                  <td className={planStyles.cellWhy} data-label="Why">id</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div className={planStyles.file}>
            <button type="button" className={planStyles.fileRow} aria-expanded={false} onClick={noop}>
              <span className={planStyles.caret}>▶</span>
              <span />
              <span className={planStyles.path}>
                <span className={planStyles.pathFile}>02 - Paranoid Android.flac</span>
              </span>
              <span className={planStyles.pair}>
                <span className={planStyles.pairPos}>2</span>
                <span className={planStyles.pairTitle}>Paranoid Android</span>
                <span className={planStyles.pairPct}>99%</span>
              </span>
              <span className={planStyles.fileFields}><span className={planStyles.nChanges}>2 changes</span></span>
            </button>
          </div>
        </div>
      </div>

      <aside className={planStyles.sideRail} aria-label="Plan summary and actions">
        <div className={planStyles.railActions}>
          <Button variant="primary" size="sm" onClick={noop}>Apply now</Button>
          <Button variant="secondary" size="sm" onClick={noop}>Preview again</Button>
          <Button variant="quiet-danger" size="sm" onClick={noop}>Delete</Button>
        </div>

        <div className={planStyles.railSection}>
          <h3 className={planStyles.railTitle}>Summary</h3>
          <dl className={planStyles.railFacts}>
            <div><dt>Files</dt><dd>48</dd></div>
            <div><dt>Changes</dt><dd>142</dd></div>
            <div><dt>Locked kept</dt><dd>4</dd></div>
            <div><dt>Skipped</dt><dd>3</dd></div>
            <div><dt>To move</dt><dd>12</dd></div>
          </dl>
        </div>

        <div className={planStyles.railSection}>
          <div className={planStyles.organize}>
            <span className={planStyles.organizeLabel}>Organize files</span>
            <SegmentedControl
              size="sm"
              label="Organize files"
              value={organize}
              onChange={(v) => setOrganize(v as 'off' | 'on')}
              options={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }]}
            />
          </div>
        </div>

        <div className={planStyles.railSection}>
          <h3 className={planStyles.railTitle}>Details</h3>
          <dl className={planStyles.railDetails}>
            <div><dt>Scope</dt><dd>4 albums</dd></div>
            <div><dt>Policy</dt><dd>Canonical IDs + fill</dd></div>
            <div><dt>Created</dt><dd>12 min ago</dd></div>
          </dl>
        </div>
      </aside>
    </div>
  );
}

interface Args {
  who: WorkTabsInput;
  tab: CareViewId;
  maintenance: boolean;
  itemCount?: number | null;
  titleNode?: ReactNode;
  breadcrumb?: { label: string; to: string } | null;
  hideMaintenance?: boolean;
  body?: ReactNode;
}

function LibraryCareStoryShell({ who, tab, maintenance, itemCount, titleNode, breadcrumb, hideMaintenance = false, body }: Args) {
  const groups = careNavGroups(who);
  return (
    <CareShell
      groups={groups}
      active={tab}
      itemCount={itemCount ?? null}
      titleNode={titleNode}
      breadcrumb={breadcrumb ?? null}
      layout={body && isSplitCareView(tab) ? 'split' : 'scroll'}
      actions={hideMaintenance ? null : <MaintenanceControlView on={maintenance} onChange={noop} />}
      footer={storyFooter(who.owner)}
      onSelect={noop}
      onBack={noop}
    >
      {body ?? <p style={{ margin: 0, color: 'var(--ink-3)', fontSize: '0.875rem' }}>Care workspace body</p>}
    </CareShell>
  );
}

const meta = {
  title: 'Library care/Shell',
  component: LibraryCareStoryShell,
  tags: ['!autodocs'],
  args: { who: OWNER, tab: 'attention', maintenance: false },
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: 'Dedicated 236px Library Care drilldown rail (Triage, Automation, Files & jobs) paired with a flush header and 2-pane Master-Detail Studio Workbench.',
      },
    },
  },
} satisfies Meta<typeof LibraryCareStoryShell>;
export default meta;
type Story = StoryObj<typeof meta>;

const phone = { globals: { viewport: { value: 'phone' } } } satisfies Story;

const genreMapping = (
  <GenreMappingView
    whitelistText={'Rock\nElectronic\nJazz'}
    aliasesText={'metal = Rock\nidm = Electronic\nnot a line'}
    maxGenres={3}
    ignored={1}
    dirty
    preview={{
      map: { whitelist: ['Rock', 'Electronic', 'Jazz'], aliases: { metal: 'Rock', idm: 'Electronic' }, maxGenres: 3 },
      histogram: [{ genre: 'Rock', albums: 412 }, { genre: 'Electronic', albums: 268 }, { genre: 'Jazz', albums: 91 }],
      tags: [
        { tag: 'rock', kind: 'genre', source: 'file', weight: null, count: 380, mappedTo: 'Rock' },
        { tag: 'idm', kind: 'style', source: 'discogs', weight: null, count: 44, mappedTo: 'Electronic' },
        { tag: 'field recording', kind: 'tag', source: 'lastfm', weight: 12, count: 0, mappedTo: null },
      ],
    }}
    onWhitelist={noop}
    onAliases={noop}
    onMaxGenres={noop}
    onSave={noop}
    onReset={noop}
  />
);

/** Resolve gaps 2-pane studio workbench (desktop 1440px, Light & Dark). */
export const ResolveGaps: Story = {
  name: 'Resolve gaps (split pane)',
  tags: ['viewport-1440'],
  args: { who: OWNER, tab: 'attention', itemCount: 12, maintenance: true, body: <ResolveGapsWorkbench /> },
};

/** Identify compact 1-row KPI strip + 2-pane unmatched inspector (desktop 1440px). */
export const Identify: Story = {
  tags: ['viewport-1440'],
  args: { who: OWNER, tab: 'identify', itemCount: 98, maintenance: false, body: <IdentifyWorkbench /> },
};

/** Autotagger Step 1: slim 40px stepper + cardless 2-column hairline setup. */
export const AutotaggerStep1: Story = {
  name: 'Autotagger Step 1',
  tags: ['viewport-1440'],
  args: {
    who: OWNER,
    tab: 'autotagger',
    body: (
      <AutotaggerView
        owner
        library={LIBRARY_JEV}
        models={MODELS}
        run={RUN_DONE}
        runs={[RUN_DONE]}
        bands={BANDS}
        band="p97"
        onBand={noop}
        check={CHECK}
        coverUrl={COVER_SRC}
        step="decider"
        onStep={noop}
        history={false}
        onHistory={noop}
        population="needs_review"
        onPopulation={noop}
        batches={[]}
        onAcceptBand={noop}
        onConfirmAccept={noop}
        onCancelAccept={noop}
        onRun={noop}
        onResume={noop}
        onCancel={noop}
        onTrain={noop}
        onVerdict={noop}
        onDraw={noop}
        onUndo={noop}
        onPickRun={noop}
        agreement={null}
        keys={false}
        setup={
          <AutotaggerSetupView
            library={LIBRARY_JEV}
            module={MODULE}
            models={MODELS}
            draft={draftOf(LIBRARY_JEV)}
            onDraft={noop}
            onSave={noop}
            onKey={noop}
            onPrice={noop}
            onDeletePrice={noop}
            onTrain={noop}
            advancedOpen={false}
            onAdvanced={noop}
          />
        }
      />
    ),
  },
};

/** Autotagger Step 3: slim 40px stepper + 2-pane Spot check & Gates rail. */
export const AutotaggerStep3: Story = {
  name: 'Autotagger Step 3',
  tags: ['viewport-1440'],
  args: {
    who: OWNER,
    tab: 'autotagger',
    body: (
      <AutotaggerView
        owner
        library={LIBRARY_LOCAL}
        models={MODELS}
        run={RUN_DONE}
        runs={[RUN_DONE]}
        bands={BANDS}
        band="p97"
        onBand={noop}
        check={CHECK}
        coverUrl={COVER_SRC}
        step="check"
        onStep={noop}
        history={false}
        onHistory={noop}
        population="needs_review"
        onPopulation={noop}
        batches={[]}
        onAcceptBand={noop}
        onConfirmAccept={noop}
        onCancelAccept={noop}
        onRun={noop}
        onResume={noop}
        onCancel={noop}
        onTrain={noop}
        onVerdict={noop}
        onDraw={noop}
        onUndo={noop}
        onPickRun={noop}
        agreement={AGREEMENT}
        keys={false}
      />
    ),
  },
};

/** Tag plan detail: 260px summary/options/Apply right rail beside flat hairline file diff table. */
export const TagPlanDetail: Story = {
  name: 'Tag plan detail',
  tags: ['viewport-1440'],
  args: {
    who: OWNER,
    tab: 'plans',
    hideMaintenance: true,
    breadcrumb: { label: 'Tag changes', to: '/plans' },
    titleNode: (
      <>
        <h1 style={{ margin: 0, fontFamily: 'var(--font-display)', fontSize: '1.75rem', fontWeight: 300 }}>Radiohead canonical tags</h1>
        <Badge variant="dot" tone="info">Previewed</Badge>
      </>
    ),
    body: <TagPlanDetailFixture />,
  },
};

/** An editor on Background activity: no owner views. */
export const Editor: Story = { tags: ['viewport-1440'], args: { who: EDITOR, tab: 'activity' } };
/** The owner on Genre mapping: every view. */
export const Owner: Story = { tags: ['viewport-1440'], args: { who: OWNER, tab: 'genres', body: genreMapping } };
/** Maintenance on. */
/** Integrity Lab (Track 4 §4.1): a likely transcode, its spectrogram and stacked spectrum comparison (desktop 1280px). */
export const IntegrityTranscode: Story = {
  name: 'Integrity Lab · likely transcode',
  tags: ['viewport-1280'],
  args: { who: OWNER, tab: 'attention', itemCount: 3, maintenance: true, body: <LabWorkbench selected="lab-transcode" /> },
};

/** Integrity Lab: the Duplicate Quality Advisor and its recommendation (desktop 1280px). */
export const IntegrityDuplicate: Story = {
  name: 'Integrity Lab · duplicate advisor',
  tags: ['viewport-1280'],
  args: { who: OWNER, tab: 'attention', itemCount: 3, maintenance: true, body: <LabWorkbench selected="lab-duplicate" /> },
};

/** Integrity Lab: files that fail to decode (desktop 1280px). */
export const IntegrityCorrupt: Story = {
  name: 'Integrity Lab · corrupt audio',
  tags: ['viewport-1280'],
  args: { who: OWNER, tab: 'attention', itemCount: 3, maintenance: true, body: <LabWorkbench selected="lab-corrupt" lidarr={false} /> },
};

export const MaintenanceOn: Story = { name: 'Maintenance on', tags: ['viewport-1440'], args: { who: OWNER, tab: 'review', itemCount: 42, maintenance: true } };
/** Genre mapping on cardless SettingsGroup. */
export const GenreMapping: Story = { name: 'Genre mapping', tags: ['viewport-1440'], args: { who: OWNER, tab: 'genres', body: genreMapping } };

/** Mobile Care (390px): view-switcher trigger + clean 2-line queue list. */
export const PhoneResolveGaps: Story = {
  ...phone,
  name: 'Mobile Care · List',
  tags: ['phone'],
  args: { who: OWNER, tab: 'attention', itemCount: 12, maintenance: false, body: <ResolveGapsWorkbench /> },
};

/** Mobile Care (390px): List -> Detail push stack with Back bar + bottom action bar. */
export const PhoneResolveGapsDetail: Story = {
  ...phone,
  name: 'Mobile Care · Detail',
  tags: ['phone'],
  args: { who: OWNER, tab: 'attention', itemCount: 12, maintenance: false, body: <ResolveGapsWorkbench initialMobileDetail /> },
};

/** Integrity Lab on a phone (390px): the transcode detail, spectrogram and spectrum stack. */
export const PhoneIntegrityTranscode: Story = {
  ...phone,
  name: 'Mobile Care · Integrity Lab transcode',
  tags: ['phone', 'shot-full'],
  args: { who: OWNER, tab: 'attention', itemCount: 3, maintenance: false, body: <LabWorkbench selected="lab-transcode" initialMobileDetail /> },
};

/** Integrity Lab on a phone (390px): the duplicate advisor's three-column table. */
export const PhoneIntegrityDuplicate: Story = {
  ...phone,
  name: 'Mobile Care · Integrity Lab duplicate',
  tags: ['phone', 'shot-full'],
  args: { who: OWNER, tab: 'attention', itemCount: 3, maintenance: false, body: <LabWorkbench selected="lab-duplicate" initialMobileDetail /> },
};

export const PhoneEditor: Story = { ...phone, name: 'Phone, editor', tags: ['phone'], args: { who: EDITOR, tab: 'activity' } };
export const PhoneOwner: Story = { ...phone, name: 'Phone, owner', tags: ['phone'], args: { who: OWNER, tab: 'genres', body: genreMapping } };
export const PhoneMaintenanceOn: Story = { ...phone, name: 'Phone, Maintenance on', tags: ['phone'], args: { who: OWNER, tab: 'review', itemCount: 42, maintenance: true } };
export const PhoneGenreMapping: Story = { ...phone, name: 'Phone, Genre mapping', tags: ['phone'], args: { who: OWNER, tab: 'genres', body: genreMapping } };
