/**
 * What the sidebar and the account footer menu list for a role. Pure: the
 * sidebar and AccountFooter only render what these return.
 *
 * - Browse, for everyone: the places to browse, the optional ones while
 *   their module is on.
 * - Care, for those who look after the library (`library.edit`): Library
 *   care (with its open tasks) and Tag changes. A listener gets none.
 * - The account menu: one unified Settings entry (role-gated inside Settings)
 *   and Sign out.
 */
import type { Role } from '@tagave/shared';
import { pageTitles } from '../../lib/format/pageTitles';

export type NavIconKey = 'home' | 'albums' | 'artists' | 'collection' | 'playlists' | 'liked' | 'books' | 'work' | 'plans';

export type NavItem = {
  key: NavIconKey;
  label: string;
  to: string;
  search?: Record<string, string>;
  current: boolean;
  count?: number;
  countLabel?: string;
};

export type NavModules = { playlists: boolean; likes: boolean; books: boolean };

/** Desktop sidebar breakpoint: unified >=901px desktop vs <=900px tablet/phone drawer. */
export const DESKTOP_SHELL_QUERY = '(min-width: 901px)';

/** Paths that open inside Library care (its tabs and the older pages). */
const carePaths = ['/work', '/queue', '/identify', '/attention'];

const under = (pathname: string, path: string) => pathname === path || pathname.startsWith(`${path}/`);

export function sidebarNav(o: { pathname: string; canCare: boolean; taskCount: number; modules: NavModules }): { browse: NavItem[]; care: NavItem[] } {
  const { pathname } = o;
  const page = (key: NavIconKey, to: keyof typeof pageTitles): NavItem => ({
    key,
    label: pageTitles[to],
    to,
    current: to === '/' ? pathname === '/' : under(pathname, to),
  });
  const browse: NavItem[] = [
    page('home', '/'),
    page('albums', '/albums'),
    page('artists', '/artists'),
    page('collection', '/collection'),
    ...(o.modules.playlists ? [page('playlists', '/playlists')] : []),
    ...(o.modules.likes ? [page('liked', '/liked')] : []),
    ...(o.modules.books ? [page('books', '/books')] : []),
  ];
  const care: NavItem[] = o.canCare
    ? [
        {
          key: 'work',
          label: pageTitles['/work'],
          to: '/work',
          search: { tab: 'review' },
          current: carePaths.some((p) => under(pathname, p)),
          count: o.taskCount,
          countLabel: `open ${o.taskCount === 1 ? 'task' : 'tasks'}`,
        },
        page('plans', '/plans'),
      ]
    : [];
  return { browse, care };
}

export type IdentityItem = { key: 'settings' | 'signout'; label: string; to?: string };

/** The account menu: one unified Settings entry for every role, plus Sign out. */
export function identityMenu(): IdentityItem[] {
  return [
    { key: 'settings', label: pageTitles['/settings'], to: '/settings' },
    { key: 'signout', label: 'Sign out' },
  ];
}

export type IdentityDotTone = 'info' | 'warning' | 'danger';

export interface IdentityDot {
  tone: IdentityDotTone;
  label: string;
}

/**
 * The monogram's dot, with tone and words for its accessible name:
 * owner-only, prioritised error > warn > update, else none.
 */
export function identityDot(o: {
  owner: boolean;
  updateAvailable: boolean;
  diskStatus?: 'ok' | 'warn' | 'error' | null;
}): IdentityDot | null {
  if (!o.owner) return null;
  if (o.diskStatus === 'error') return { tone: 'danger', label: 'disk almost full' };
  if (o.diskStatus === 'warn') return { tone: 'warning', label: 'disk filling up' };
  if (o.updateAvailable) return { tone: 'info', label: 'a new version is available' };
  return null;
}

/** Quiet role subtitle in the bottom account footer. */
export function roleLabel(role: Role | null | undefined): string {
  if (role === 'owner') return 'Owner';
  if (role === 'editor') return 'Editor';
  if (role === 'listener') return 'Listener';
  return '';
}

/** True when a keyboard event is ⌘\ (macOS) or Ctrl+\ (other OS) to toggle the desktop sidebar rail. */
export function isSidebarToggleShortcut(e: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'key' | 'code'>): boolean {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return false;
  return e.key === '\\' || e.code === 'Backslash';
}

/** Detects Apple platforms for shortcut hints (defaults to Mac glyph when unknown). */
export function isMacPlatform(platform?: string): boolean {
  const p = platform ?? (typeof navigator !== 'undefined' ? navigator.platform : '');
  if (!p) return true;
  return /mac|iphone|ipad|ipod/i.test(p);
}

/** Accessible label & tooltip for the desktop sidebar collapse/expand toggle. */
export function sidebarToggleLabel(collapsed: boolean, mac = isMacPlatform()): string {
  const key = mac ? '⌘\\' : 'Ctrl+\\';
  return `${collapsed ? 'Expand sidebar' : 'Collapse sidebar'} · ${key}`;
}
