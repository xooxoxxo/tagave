/**
 * Settings: the section list stays put while a section scrolls, under a
 * sticky header; on a phone the list and each section are pages of their
 * own and the top bar names the page instead of showing the wordmark.
 */
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PageShell } from '../components/ui/PageShell';

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '');
const read = (rel: string) => stripComments(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const source = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const block = (css: string, selector: string) => {
  const i = css.indexOf(`${selector} {`);
  if (i < 0) throw new Error(`no ${selector}`);
  return css.slice(i, css.indexOf('}', i));
};
/** The body of the first `@media (max-width: 720px)` block holding `needle`. */
const phoneBlock = (css: string, needle: string) => {
  const parts = css.split('@media (max-width: 720px)').slice(1);
  const hit = parts.find((p) => p.includes(needle));
  if (!hit) throw new Error(`no phone rule with ${needle}`);
  return hit;
};

describe('settings: sticky header and section list', () => {
  it('the page asks for a sticky header and marks which view it shows', () => {
    const tsx = source('./SettingsPage.tsx');
    expect(tsx).toMatch(/<PageShell title="Settings" sticky>/);
    expect(tsx).toMatch(/data-view=\{view\}/);
    expect(tsx).toMatch(/usePhoneSubpage\(/);
  });

  it('a sticky shell header sticks to the top of the pane, frosted', () => {
    const css = read('../components/ui/PageShell.module.css');
    const sticky = block(css, '.headerSticky');
    expect(sticky).toMatch(/composes:\s*header/);
    expect(sticky).toMatch(/position:\s*sticky/);
    expect(sticky).toMatch(/top:\s*0/);
    expect(sticky).toMatch(/background:/);
  });

  it('no rule under the sticky header, at rest or scrolled (owner: "what is that weird bar there?")', () => {
    const css = read('../components/ui/PageShell.module.css');
    expect(block(css, '.headerSticky')).not.toMatch(/border|box-shadow|animation/);
    expect(css).not.toMatch(/stuckEdge|animation-timeline/);
  });

  it('the shell renders the sticky header and marks a heading-only header', () => {
    const html = renderToStaticMarkup(createElement(PageShell, { title: 'Settings', sticky: true, children: 'x' }));
    // a top bar: an auto-hide sidebar opens under it (sidebarPeek.ts)
    expect(html).toMatch(/<header class="[^"]*headerSticky[^"]*" data-top-bar="" data-title-only="">/);
    expect(html).toMatch(/<h1 class="[^"]*" data-page-title="">Settings<\/h1>/);
    const plain = renderToStaticMarkup(createElement(PageShell, { title: 'Albums', aside: '12', children: 'x' }));
    expect(plain).not.toMatch(/headerSticky/);
    expect(plain).not.toMatch(/data-title-only|data-top-bar/);
    const detail = renderToStaticMarkup(createElement(PageShell, { title: 'Plan', back: true, children: 'x' }));
    expect(detail).not.toMatch(/data-page-title/);
  });

  it('the section list sticks under the header and scrolls on its own', () => {
    const css = read('./SettingsPage.module.css');
    const nav = block(css, '.sectionNav');
    expect(nav).toMatch(/position:\s*sticky/);
    expect(nav).toMatch(/top:\s*calc\(var\(--shell-header-h, 0px\) \+ 1\.5rem\)/);
    expect(nav).toMatch(/max-height:\s*calc\(var\(--pane-h, 100dvh\)/);
    expect(nav).toMatch(/overflow-y:\s*auto/);
  });

  it('phone: the list or the section, never both; the section heading left to screen readers', () => {
    const phone = phoneBlock(read('./SettingsPage.module.css'), 'data-view');
    expect(phone).toMatch(/\.layout\[data-view="list"\] > \.content \{ display: none; \}/);
    expect(phone).toMatch(/\.layout\[data-view="section"\] > \.sectionNav \{ display: none; \}/);
    expect(phone).toMatch(/\.sectionNav \{ position: static;/);
  });
});

describe('<=900px top bar: unified 56px bar with page name and back key', () => {
  it('the bar renders the page title, wordmark inside sidebarHeader, and back key for sub-pages', () => {
    const tsx = source('../components/Layout.tsx');
    expect(tsx).toMatch(/const title = pageTitle\(pathname\)/);
    expect(tsx).toMatch(/<span className=\{styles\.pageTitle\} aria-hidden="true">\{title\}<\/span>/);
    expect(tsx).toMatch(/<span className=\{styles\.wordmark\}>tagave<\/span>/);
    expect(tsx).toMatch(/navigate\(\{ to: subpage\.up \}\)/);
  });

  it('at <=900px the 56px top bar names the page and leaves the page heading to screen readers', () => {
    const css = read('../components/Layout.module.css');
    const mobileStart = css.indexOf('@media (max-width: 900px)');
    expect(mobileStart).toBeGreaterThan(-1);
    const mobile = css.slice(mobileStart);
    expect(mobile).toMatch(/height:\s*56px/);
    expect(mobile).toMatch(/\.pageTitle,\s*\.mobileBarTitle\s*\{[\s\S]*display:\s*block/);
    expect(mobile).toMatch(/\.page \[data-page-title\]\s*\{\s*position:\s*absolute;/);
    expect(mobile).toMatch(/\.page \[data-title-only\]\s*\{\s*padding:\s*0\.5rem 0 0;/);
    expect(mobile).toMatch(/\.mobileBackSlot\s*\{/);
  });
});
