/**
 * Bottom circular account footer (AccountFooter.tsx):
 * - 30px circular avatar with owner's 6px accent update dot
 * - Name + role subtitle + chevron on desktop; centered avatar only in 60px rail
 * - 232px popover anchored right-end above PlayerBar
 * - Inline account header + actions inside <=900px slide-over drawer (no nested sheet)
 */
import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { MenuItem, MenuProps } from '../../ui/primitives/Menu';
import type { IdentityDot } from './navModel';
import { AccountFooter } from './AccountFooter';

let lastItems: MenuItem[] = [];

vi.mock('../../ui/primitives/Menu', () => ({
  Menu: ({ label, icon, heading, items, placement, triggerClassName }: MenuProps) => {
    lastItems = items;
    return createElement('div', { 'data-placement': placement },
      createElement('button', { type: 'button', 'aria-label': label, className: triggerClassName }, icon),
      heading,
      createElement('ul', { role: 'menu' }, items.map((item) => createElement('li', { key: item.key, role: 'menuitem', 'data-key': item.key, 'data-tone': item.tone }, item.label))));
  },
}));

const noop = () => undefined;
const props = {
  name: 'Robin',
  email: 'robin@example.com',
  role: 'owner' as const,
  dot: null as IdentityDot | null,
  onNavigate: noop,
  onSignOut: noop,
};
const render = (over: Partial<Parameters<typeof AccountFooter>[0]> = {}) =>
  renderToStaticMarkup(createElement(AccountFooter, { ...props, ...over }));
const css = readFileSync(new URL('./AccountFooter.module.css', import.meta.url), 'utf8');

describe('AccountFooter', () => {
  it('renders circular 30px avatar, name, role subtitle, and right-end popover placement', () => {
    const html = render();
    expect(html).toContain('data-placement="right-end"');
    expect(html).toContain('aria-label="Account: Robin"');
    expect(html).toContain('>R</span>');
    expect(html).toContain('>Owner</span>');
    expect(css).toMatch(/\.avatar\s*\{[^}]*width:\s*30px;[^}]*height:\s*30px;[^}]*border-radius:\s*var\(--r-avatar\)/);
    expect(css).toMatch(/\.popover\s*\{[^}]*width:\s*232px/);
  });

  it('includes owner update dot in accessible label and on Settings item', () => {
    const html = render({ dot: { tone: 'info', label: 'a new version is available' } });
    expect(html).toContain('aria-label="Account: Robin, a new version is available"');
    expect(html).toContain('menuDot');
    const plain = render();
    expect(plain).not.toContain('a new version');
    expect(plain).not.toContain('menuDot');
  });

  it('shows quiet disk status dot and menu row linking to /settings/status for warn and danger', () => {
    const onNavigate = vi.fn();
    const warnHtml = render({
      dot: { tone: 'warning', label: 'disk filling up' },
      diskNotice: { tone: 'warning', text: 'Disk 85% full · 25.0 GB free' },
      onNavigate,
    });
    expect(warnHtml).toContain('aria-label="Account: Robin, disk filling up"');
    expect(warnHtml).toContain('dotWarning');
    expect(warnHtml).toContain('Disk 85% full · 25.0 GB free');
    // Both desktop popover and mobile drawer include the quiet status row
    const desktopPart = warnHtml.slice(0, warnHtml.indexOf('drawerOnly'));
    const drawerPart = warnHtml.slice(warnHtml.indexOf('drawerOnly'));
    expect(desktopPart).toContain('data-key="disk-status"');
    expect(desktopPart).toContain('Disk 85% full · 25.0 GB free');
    expect(drawerPart).toContain('Disk 85% full · 25.0 GB free');
    // Clicking the menu row navigates to /settings/status
    lastItems.find((i) => i.key === 'disk-status')?.onSelect?.();
    expect(onNavigate).toHaveBeenCalledWith('/settings/status');

    // Danger tone elevates avatar and status row styling
    const dangerHtml = render({
      dot: { tone: 'danger', label: 'disk almost full' },
      diskNotice: { tone: 'danger', text: 'Disk 97% full · 3.0 GB free' },
      updateAvailable: true,
    });
    expect(dangerHtml).toContain('aria-label="Account: Robin, disk almost full"');
    expect(dangerHtml).toContain('dotDanger');
    expect(dangerHtml).toContain('statusRowDanger');
    expect(dangerHtml).toContain('Disk 97% full · 3.0 GB free');
    // Settings still keeps its accent update dot when an update is also available
    expect(dangerHtml).toContain('menuDot');
  });

  it('blank name falls back to the email', () => {
    expect(render({ name: '  ' })).toContain('aria-label="Account: robin@example.com"');
  });

  it('shows Editor and Listener role labels', () => {
    expect(render({ role: 'editor' })).toContain('>Editor</span>');
    expect(render({ role: 'listener' })).toContain('>Listener</span>');
  });

  it('collapsed rail mode hides name/role text on desktop trigger', () => {
    const html = render({ collapsed: true });
    expect(html).toContain('data-collapsed=""');
    expect(html).toContain('triggerRail');
    // Desktop button has only the avatar, not the role subtitle
    const desktopPart = html.slice(0, html.indexOf('drawerOnly'));
    expect(desktopPart).not.toContain('>Owner</span>');
  });

  it('renders one unified Settings entry for every role and quiet-danger Sign out', () => {
    const ownerHtml = render();
    expect(ownerHtml).toContain('>Settings<');
    expect(ownerHtml).not.toContain('>Your settings<');
    expect(ownerHtml).toContain('data-tone="quiet-danger"');
    const listenerHtml = render({ role: 'listener' });
    expect(listenerHtml).toContain('>Settings<');
    expect(listenerHtml).not.toContain('>Your settings<');
    expect(listenerHtml).toContain('>Sign out<');
  });

  it('renders inline drawer actions for <=900px without a nested menu', () => {
    const html = render();
    const drawer = html.slice(html.indexOf('drawerOnly'));
    expect(drawer).toContain('robin@example.com');
    expect(drawer).not.toContain('>Your settings<');
    expect(drawer).toContain('>Settings<');
    expect(drawer).toContain('>Sign out<');
    expect(css).toMatch(/@media \(max-width: 900px\)\s*\{\s*\.desktopOnly\s*\{\s*display:\s*none;\s*\}\s*\.drawerOnly\s*\{\s*display:\s*flex;/);
  });

  it('announces sign-out failure and pending state', () => {
    expect(render()).not.toContain('role="alert"');
    expect(render({ signOutFailed: true })).toMatch(/<p role="alert"[^>]*>Could not sign out\. Please try again\.<\/p>/);
    expect(render({ signingOut: true })).toContain('>Signing out<');
  });
});
