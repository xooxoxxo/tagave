/**
 * What the sidebar and the account footer menu list for a role. Pure: the
 * sidebar and AccountFooter only render what these return.
 *
 * - Browse, for everyone: the places to browse, the optional ones while
 *   their module is on.
 * - Care, for those who look after the library (`library.edit`): Library
 *   care (with its open tasks) and Tag changes. A listener gets none.
 * - The account menu: Your settings, Settings (only with a server section,
 *   settingsSections.ts), Sign out.
 */
import type { Role } from '@tagave/shared';
import { pageTitles } from '../utils/pageTitles';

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

export type IdentityItem = { key: 'you' | 'settings' | 'signout'; label: string; to?: string };

/** The person menu: `settings` for anyone with a server section (`settingsNav(role).length > 0`). */
export function identityMenu(o: { hasSettings: boolean }): IdentityItem[] {
  return [
    { key: 'you', label: pageTitles['/you'], to: '/you' },
    ...(o.hasSettings ? [{ key: 'settings' as const, label: pageTitles['/settings'], to: '/settings' }] : []),
    { key: 'signout', label: 'Sign out' },
  ];
}

/** The monogram's dot, as words for its accessible name: the owner's update, else none. */
export function identityDot(o: { owner: boolean; updateAvailable: boolean }): string | null {
  return o.owner && o.updateAvailable ? 'a new version is available' : null;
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
