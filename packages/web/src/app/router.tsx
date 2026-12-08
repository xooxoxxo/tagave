import { RootRoute, Router, Route, redirect, lazyRouteComponent, type ParsedLocation } from '@tanstack/react-router';
import { App } from './shell/App';
import { Layout } from './shell/Layout';
import { NotFoundPage } from './shell/NotFound';
import { DashboardPage } from '../features/home/DashboardPage';

// Every page but Home is its own chunk, fetched on first visit (and on hover
// or focus of a link to it: defaultPreload 'intent'). Before, all 27 routes
// shipped in one 1 MB bundle to every page (audit 2026-10-10).
const SetupPage = lazyRouteComponent(() => import('../features/onboarding/SetupPage'), 'SetupPage');
const LoginPage = lazyRouteComponent(() => import('../features/onboarding/LoginPage'), 'LoginPage');
const TwoFactorPage = lazyRouteComponent(() => import('../features/onboarding/TwoFactorPage'), 'TwoFactorPage');
const OnboardingPage = lazyRouteComponent(() => import('../features/onboarding/OnboardingPage'), 'OnboardingPage');
const ProtectAccountPage = lazyRouteComponent(() => import('../features/onboarding/ProtectAccountPage'), 'ProtectAccountPage');
const AlbumsPage = lazyRouteComponent(() => import('../features/albums/AlbumsPage'), 'AlbumsPage');
const ArtistsPage = lazyRouteComponent(() => import('../features/artists/ArtistsPage'), 'ArtistsPage');
const ArtistPage = lazyRouteComponent(() => import('../features/artists/ArtistPage'), 'ArtistPage');
const LabelsIndexPage = lazyRouteComponent(() => import('../features/labels/LabelsIndexPage'), 'LabelsIndexPage');
const LabelPage = lazyRouteComponent(() => import('../features/labels/LabelPage'), 'LabelPage');
const AlbumDetailPage = lazyRouteComponent(() => import('../features/albums/detail/AlbumDetailPage'), 'AlbumDetailPage');
const PlansPage = lazyRouteComponent(() => import('../features/plans/PlansPage'), 'PlansPage');
const PlanPage = lazyRouteComponent(() => import('../features/plans/PlanPage'), 'PlanPage');
const WorkPage = lazyRouteComponent(() => import('../features/care/WorkPage'), 'WorkPage');
const SettingsPage = lazyRouteComponent(() => import('../features/settings/SettingsPage'), 'SettingsPage');
const InvitePage = lazyRouteComponent(() => import('../features/onboarding/InvitePage'), 'InvitePage');
const OidcDonePage = lazyRouteComponent(() => import('../features/onboarding/OidcDonePage'), 'OidcDonePage');
const CollectionPage = lazyRouteComponent(() => import('../features/collection/CollectionPage'), 'CollectionPage');
const ConnectConsentPage = lazyRouteComponent(() => import('../features/onboarding/ConnectConsentPage'), 'ConnectConsentPage');
const PlaylistsPage = lazyRouteComponent(() => import('../features/playlists/PlaylistsPage'), 'PlaylistsPage');
const BooksPage = lazyRouteComponent(() => import('../features/books/BooksPage'), 'BooksPage');
const PlaylistPage = lazyRouteComponent(() => import('../features/playlists/PlaylistPage'), 'PlaylistPage');
const LikedSongsPage = lazyRouteComponent(() => import('../features/playlists/LikedSongsPage'), 'LikedSongsPage');
const DjPage = lazyRouteComponent(() => import('../features/player/DjPage'), 'DjPage');
const ListeningLedgerPage = lazyRouteComponent(() => import('../features/listening/ListeningLedgerPage'), 'ListeningLedgerPage');
const DeviceApprovePage = lazyRouteComponent(() => import('../features/device/DeviceApprovePage'), 'DeviceApprovePage');
import { signOut } from '../lib/auth/useAuth';
import { guarded } from './access/RequirePermission';
import { parseAlbumsSearch } from '../features/albums/albumsSearch';
import { parseArtistsSearch } from '../features/artists/artistsView';
import { albumSearchRedirect, parseAlbumSearch } from '../features/albums/albumAttention';
import { redirectFor, WORK_OTHERWISE } from './routing/redirects';
import { parseWorkSearch } from '../features/care/workTabs';
import { parseListeningSearch } from '../features/listening/listeningSearch';

/**
 * A moved settings address (routing/redirects.ts, spec §8) goes to its new
 * home before anything loads: one hop, the query and hash kept, the old
 * address replaced so Back does not loop. The rows that depend on the role
 * redirect from SettingsPage once the role is known.
 */
function redirectMoved({ location }: { location: ParsedLocation }) {
  const r = redirectFor(location.pathname, location.search as Record<string, unknown>);
  if (r) throw redirect({ to: r.to as never, search: r.search as never, hash: location.hash, replace: true });
}

// Root route - handles auth redirection
const rootRoute = new RootRoute({
  component: App,
});

// Setup (first-run onboarding)
const setupRoute = new Route({
  getParentRoute: () => rootRoute,
  path: '/setup',
  component: SetupPage,
});

// Login
const loginRoute = new Route({
  getParentRoute: () => rootRoute,
  path: '/login',
  component: LoginPage,
});

// Second sign-in step: authenticator or backup code
const loginTwoFactorRoute = new Route({
  getParentRoute: () => rootRoute,
  path: '/login/2fa',
  component: TwoFactorPage,
});

// An invite or set-password link (Settings › People): opened signed out
const inviteRoute = new Route({
  getParentRoute: () => rootRoute,
  path: '/invite/$token',
  component: InvitePage,
});

// The login service sends a re-verification back here (the step-up popup)
const oidcDoneRoute = new Route({
  getParentRoute: () => rootRoute,
  path: '/auth/oidc-done',
  component: OidcDonePage,
});

// Music Connections consent: another app asks to read this person's data.
// Outside the app frame, like sign-in; needs a session (App sends to /login
// and back).
const connectConsentRoute = new Route({
  getParentRoute: () => rootRoute,
  path: '/connect/consent',
  // only this exact path: the server's frame headers cover every page, this keeps the address canonical too
  caseSensitive: true,
  component: ConnectConsentPage,
  validateSearch: (search: Record<string, unknown>): { request?: string } =>
    typeof search['request'] === 'string' && search['request'] ? { request: search['request'] } : {},
});

// A terminal (the tagave CLI) asks to sign in: approve or deny its code.
// Outside the app frame, like the consent page; needs a session (App sends
// to /login and back with the code).
const deviceRoute = new Route({
  getParentRoute: () => rootRoute,
  path: '/device',
  caseSensitive: true,
  component: DeviceApprovePage,
  // an all-digit code reaches here parsed as a number
  validateSearch: (search: Record<string, unknown>): { user_code?: string } => {
    const code = search['user_code'];
    return (typeof code === 'string' && code) || typeof code === 'number' ? { user_code: String(code) } : {};
  },
});

// Protected routes (require auth)
const layoutRoute = new Route({
  getParentRoute: () => rootRoute,
  id: 'layout',
  component: Layout,
});

const dashboardRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/',
  component: DashboardPage,
});

const onboardingRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/onboarding',
  component: guarded('system.manage', OnboardingPage),
});

// Setup wizard, last step: passkey / authenticator (skippable)
const protectAccountRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/onboarding/protect',
  component: ProtectAccountPage,
  // ?from=invite: the last step after accepting an invite (no setup steps shown)
  validateSearch: (search: Record<string, unknown>): { from?: 'invite' } => (search['from'] === 'invite' ? { from: 'invite' } : {}),
});

const albumsRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/albums',
  component: AlbumsPage,
  // Filters/sort/view/page live in the URL (spec BRW-1: bookmarkable views).
  validateSearch: (search: Record<string, unknown>) => parseAlbumsSearch(search),
});

const artistsRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/artists',
  component: ArtistsPage,
  // the words the header's search narrowed the list to ("In artists"), the
  // sort and the letter: in the URL so Back from an artist returns to them
  validateSearch: (search: Record<string, unknown>) => parseArtistsSearch(search),
});

const artistDetailRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/artists/$artistId',
  component: ArtistPage,
  validateSearch: (search: Record<string, unknown>): { tab?: 'credits' } =>
    search['tab'] === 'credits' ? { tab: 'credits' } : {},
});

const labelsRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/labels',
  component: LabelsIndexPage,
});

const labelDetailRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/labels/$labelId',
  component: LabelPage,
});

// Playlists (the playlists module): each person's own lists
const playlistsRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/playlists',
  component: PlaylistsPage,
});

const playlistRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/playlists/$playlistId',
  component: PlaylistPage,
});

// Books (the books app, the spike behind TAGAVE_DEV_APPS): read-only works
const booksRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/books',
  component: BooksPage,
});

// Liked songs: each person's hearted songs, a built-in list (0085)
const likedRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/liked',
  component: LikedSongsPage,
});

// The DJ view (the dj module's Advanced mode): two decks over the player's elements
const djRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/dj',
  component: DjPage,
});

const plansRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/plans',
  component: guarded('library.edit', PlansPage),
  // ?album=<localAlbumId> opens the Tag sheet for that album (older "Fix tags" links).
  validateSearch: (search: Record<string, unknown>): { album?: string } =>
    typeof search['album'] === 'string' && search['album'] ? { album: search['album'] } : {},
});

const planRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/plans/$planId',
  component: guarded('library.edit', PlanPage),
});

const albumDetailRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/albums/$albumId',
  component: AlbumDetailPage,
  // ?tab=tracks|editions|about|activity; old ids (?tab=care, album, reviews)
  // redirect to their new home, and ?issues opens the attention strip.
  validateSearch: (search: Record<string, unknown>) => parseAlbumSearch(search),
  beforeLoad: ({ location, params }) => {
    const next = albumSearchRedirect(location.search as Record<string, unknown>);
    if (next) throw redirect({ to: '/albums/$albumId', params, search: next, replace: true });
  },
});

// New unified routes
const workRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/work',
  // a role without library.edit that follows an old link here (/jobs,
  // Genre mapping) goes to Your settings, never Not available
  component: guarded('library.edit', WorkPage, WORK_OTHERWISE),
  validateSearch: (search: Record<string, unknown>) => parseWorkSearch(search),
});

const settingsRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/settings',
  component: SettingsPage,
  beforeLoad: redirectMoved,
});

const settingsSectionRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/settings/$section',
  component: SettingsPage,
  // an old address (/settings/account, /settings/users, Background activity, ...)
  // goes to its new home (routing/redirects.ts), its query kept (?job=)
  beforeLoad: redirectMoved,
});

// Legacy /you/* addresses redirect in one hop to unified /settings/* (query strings preserved)
const youRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/you',
  beforeLoad: redirectMoved,
});

const youSectionRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/you/$section',
  beforeLoad: redirectMoved,
});

// Settings › Modules › <module> (moduleSettings.ts): each module's own page
const settingsModuleRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/settings/modules/$module',
  component: SettingsPage,
  // a switch-only module page goes to Modules; a Music Connections or
  // Last.fm return to Your settings (routing/redirects.ts)
  beforeLoad: redirectMoved,
});

const settingsLibraryRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/settings/library',
  component: SettingsPage,
});

// Redirects for old routes
const queueRedirect = new Route({
  getParentRoute: () => layoutRoute,
  path: '/queue',
  beforeLoad: () => redirect({ to: '/work', search: { tab: 'review' } }),
});

const identifyRedirect = new Route({
  getParentRoute: () => layoutRoute,
  path: '/identify',
  beforeLoad: () => redirect({ to: '/work', search: { tab: 'identify' } }),
});

const attentionRedirect = new Route({
  getParentRoute: () => layoutRoute,
  path: '/attention',
  beforeLoad: () => redirect({ to: '/work', search: { tab: 'attention' } }),
});

// Collection is the physical archive: a main surface, not a setting.
const collectionRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/collection',
  component: CollectionPage,
  // the tab (All, Unmapped, Duplicates): in the URL so Back returns to it
  validateSearch: (search: Record<string, unknown>): { view?: 'unmapped' | 'duplicates' } =>
    (search['view'] === 'unmapped' || search['view'] === 'duplicates' ? { view: search['view'] } : {}),
});

const jobsOldRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/jobs',
  // Library care › Background activity, ?job=<id> kept (routing/redirects.ts)
  beforeLoad: redirectMoved,
});

const settingsUpdatesRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/settings/updates',
  component: SettingsPage,
});

const logoutRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/logout',
  beforeLoad: async () => {
    // this device is cleared either way (signOutLocally); the server's answer does not hold the redirect
    await signOut().catch(() => undefined);
    window.location.replace('/login');
  },
});

// Any other address: "Not found" in the app frame, with a way home
const notFoundRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '$',
  component: () => <NotFoundPage />,
});

// The Listening ledger: each person's own listening; ?window= (month, year,
// all or a year) and ?view=timeline (the timeline sheet) in the URL
const listeningRoute = new Route({
  getParentRoute: () => layoutRoute,
  path: '/listening',
  component: ListeningLedgerPage,
  validateSearch: (search: Record<string, unknown>) => parseListeningSearch(search),
});

// Build route tree
const routeTree = rootRoute.addChildren([
  setupRoute,
  loginRoute,
  loginTwoFactorRoute,
  inviteRoute,
  oidcDoneRoute,
  connectConsentRoute,
  deviceRoute,
  layoutRoute.addChildren([
    dashboardRoute,
    onboardingRoute,
    protectAccountRoute,
    albumsRoute,
    artistsRoute,
    artistDetailRoute,
    labelsRoute,
    labelDetailRoute,
    playlistsRoute,
    playlistRoute,
    booksRoute,
    likedRoute,
    djRoute,
    plansRoute,
    planRoute,
    albumDetailRoute,
    // New unified routes
    workRoute,
    settingsRoute,
    settingsSectionRoute,
    settingsModuleRoute,
    youRoute,
    youSectionRoute,
    settingsLibraryRoute,
    // Redirects for old routes
    queueRedirect,
    identifyRedirect,
    attentionRedirect,
    collectionRoute,
    jobsOldRoute,
    settingsUpdatesRoute,
    listeningRoute,
    logoutRoute,
    notFoundRoute,
  ]),
]);

export const router = new Router({
  routeTree,
  defaultPreload: 'intent',
  defaultNotFoundComponent: () => <NotFoundPage />,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
