/**
 * Library care (/work): dedicated 236px Care drilldown rail (§5.1) replacing
 * the main sidebar on desktop (with grouped Triage / Automation / Files & jobs
 * navigation) and a clean view-switcher sheet on <=900px, paired with a flush
 * header and either the 2-pane studio workbench or flat scrollable workspace.
 *
 * All ?tab=<slug> URLs and module gates (workTabs.ts) are preserved verbatim.
 */
import { lazy, Suspense, useMemo } from 'react';
import { Navigate, useSearch } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { useCan } from '../../lib/auth/usePermissions';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import { useIdentifyStats } from './useIdentify';
import { useGapCounts } from './useGaps';
import { useInbox } from '../settings/naming/useNaming';
import { useFacets } from '../../lib/hooks/useFacets';
import { api } from '../../lib/api/api';
import { CareWorkspace } from './CareShell';
import { identifyTodoCount } from './identifyCounts';
import { allowedTab, careNavGroups, isSplitCareView, workModules, workTabGate, workTabs, type WorkTab } from './workTabs';

// Lazy-load each Library Care view so owner-only and optional-module panels
// stay out of the main WorkPage chunk.
const DeletingPanel = lazy(() => import('./DeletingPage').then((m) => ({ default: m.DeletingPanel })));
const MovedPanel = lazy(() => import('./MovedPage').then((m) => ({ default: m.MovedPanel })));
const OrganizePanel = lazy(() => import('./OrganizePage').then((m) => ({ default: m.OrganizePanel })));
const InboxPanel = lazy(() => import('./InboxPage').then((m) => ({ default: m.InboxPanel })));
const GettingPanel = lazy(() => import('./GettingPage').then((m) => ({ default: m.GettingPanel })));
const ReviewPanel = lazy(() => import('./QueuePage').then((m) => ({ default: m.ReviewPanel })));
const IdentifyPanel = lazy(() => import('./IdentifyPage').then((m) => ({ default: m.IdentifyPanel })));
const AttentionPanel = lazy(() => import('./AttentionPage').then((m) => ({ default: m.AttentionPanel })));
const TasksPanel = lazy(() => import('./TasksPage').then((m) => ({ default: m.TasksPanel })));
const AutotaggerPanel = lazy(() => import('./review/AutotaggerPanel').then((m) => ({ default: m.AutotaggerPanel })));
const SettingsGenresContent = lazy(() => import('../settings/SettingsGenresPage').then((m) => ({ default: m.SettingsGenresContent })));
const JobsPage = lazy(() => import('./JobsPage').then((m) => ({ default: m.JobsPage })));

interface QueueData {
  items: unknown[];
  total?: number;
}

export function WorkPage() {
  const { libraryId } = useCurrentLibrary();
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  const tab = typeof search['tab'] === 'string' ? search['tab'] : undefined;
  const owner = useCan('system.manage');
  const editor = useCan('library.edit');
  // Getting and Autotagger show while their module is on (workTabs.ts)
  // GET /facets failed: every module counts as off, so the gate still redirects
  const facets = useFacets();
  const modules = workModules(facets.data?.modules, facets.isError);
  const lidarrOn = modules['lidarr'] ?? null;
  const autotaggerOn = modules['autotagger'] ?? null;

  const { data: queueData } = useQuery({
    queryKey: ['queue', libraryId],
    queryFn: () => api.get<QueueData>(`/libraries/${libraryId}/queue?limit=1`),
    enabled: !!libraryId,
  });

  const { data: stats } = useIdentifyStats(libraryId);
  const { data: gapsData } = useGapCounts(libraryId);
  const taskCount = gapsData?.tasks?.todo ?? 0;

  const { data: inboxData } = useInbox(owner ? libraryId : undefined);
  const inboxCount = inboxData?.items.filter((i) => i.state === 'inbox').length ?? 0;

  const queueCount = queueData?.total ?? 0;
  const identifyCount = identifyTodoCount(stats) ?? 0;
  const attentionTotal = useMemo(() => {
    const c = gapsData?.counts;
    if (!c) return 0;
    return (c['incomplete_album'] ?? 0) + (c['duplicate'] ?? 0) + (c['missing_album'] ?? 0) + (c['one_file_album'] ?? 0) + (c['quality'] ?? 0);
  }, [gapsData]);

  const tabInput = useMemo(
    () => ({
      owner,
      editor,
      lidarrOn,
      autotaggerOn,
      counts: { queue: queueCount, identify: identifyCount, attention: attentionTotal, tasks: taskCount, inbox: inboxCount },
    }),
    [owner, editor, lidarrOn, autotaggerOn, queueCount, identifyCount, attentionTotal, taskCount, inboxCount],
  );

  const tabs = useMemo(() => workTabs(tabInput), [tabInput]);
  const groups = useMemo(() => careNavGroups(tabInput), [tabInput]);

  // a tab mapped to a module that is off goes elsewhere (the modules rule)
  const gate = workTabGate({ tab, search, owner, modules });
  if (gate && 'to' in gate) return <Navigate to={gate.to as never} search={gate.search as never} replace />;
  const activeTab = gate ? (tab as WorkTab) : allowedTab(tab, tabs);

  const activeCount = (() => {
    switch (activeTab) {
      case 'review': return queueCount > 0 ? queueCount : null;
      case 'attention': return attentionTotal > 0 ? attentionTotal : null;
      case 'identify': return identifyCount > 0 ? identifyCount : null;
      case 'tasks': return taskCount > 0 ? taskCount : null;
      case 'inbox': return inboxCount > 0 ? inboxCount : null;
      default: return null;
    }
  })();

  const renderPanel = () => {
    // the module's state is still loading: hold the tab's place, never another tab
    if (gate) return null;
    switch (activeTab) {
      case 'identify':
        return <IdentifyPanel />;
      case 'attention':
        return <AttentionPanel />;
      case 'tasks':
        return <TasksPanel />;
      case 'deleting':
        return <DeletingPanel />;
      case 'moved':
        return <MovedPanel />;
      case 'organize':
        return <OrganizePanel />;
      case 'inbox':
        return <InboxPanel />;
      case 'getting':
        return <GettingPanel />;
      case 'autotagger':
        return <AutotaggerPanel />;
      case 'genres':
        return <SettingsGenresContent />;
      case 'activity':
        return <JobsPage />;
      default:
        return <ReviewPanel />;
    }
  };

  return (
    <CareWorkspace
      active={activeTab}
      itemCount={activeCount}
      layout={isSplitCareView(activeTab) ? 'split' : 'scroll'}
      groups={groups}
    >
      <Suspense fallback={null}>
        {renderPanel()}
      </Suspense>
    </CareWorkspace>
  );
}
