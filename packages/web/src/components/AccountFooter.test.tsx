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
import type { MenuProps } from './ui/Menu';
import { AccountFooter } from './AccountFooter';

vi.mock('./ui/Menu', () => ({
  Menu: ({ label, icon, heading, items, placement, triggerClassName }: MenuProps) =>
    createElement('div', { 'data-placement': placement },
      createElement('button', { type: 'button', 'aria-label': label, className: triggerClassName }, icon),
      heading,
      createElement('ul', { role: 'menu' }, items.map((item) => createElement('li', { key: item.key, role: 'menuitem', 'data-tone': item.tone }, item.label)))),
}));

const noop = () => undefined;
const props = {
  name: 'Robin',
  email: 'robin@example.com',
  role: 'owner' as const,
  dot: null as string | null,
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
    const html = render({ dot: 'a new version is available' });
    expect(html).toContain('aria-label="Account: Robin, a new version is available"');
    expect(html).toContain('menuDot');
    const plain = render();
    expect(plain).not.toContain('a new version');
    expect(plain).not.toContain('menuDot');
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
