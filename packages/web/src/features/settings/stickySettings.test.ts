/**
 * Unified Settings drilldown layout & <=900px responsive bar contract:
 * - Desktop (>=901px): Settings replaces main sidebar with a 240px --rail
 *   SettingsRail via DrilldownRailPortal (no sticky PageShell header, no
 *   double-sidebar).
 * - <=900px: unified 56px top bar names the page and shows a back key on
 *   Settings sub-pages; /settings renders ONLY the index list (no hidden-DOM
 *   mounting of section components).
 */
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PageShell } from '../../ui/primitives/PageShell';

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '');
const read = (rel: string) => stripComments(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const source = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const block = (css: string, selector: string) => {
  const i = css.indexOf(`${selector} {`);
  if (i < 0) throw new Error(`no ${selector}`);
  return css.slice(i, css.indexOf('}', i));
};

describe('settings: dedicated drilldown rail and spacious editorial canvas', () => {
  it('SettingsPage uses DrilldownRailPortal and does not render a sticky PageShell banner', () => {
    const tsx = source('./SettingsPage.tsx');
    expect(tsx).not.toMatch(/<PageShell\b/);
    expect(tsx).toMatch(/<DrilldownRailPortal kind="settings">/);
    expect(tsx).toMatch(/usePhoneSubpage\(/);
    expect(tsx).toMatch(/data-view="list"/);
    expect(tsx).toMatch(/data-view="section"/);
  });

  it('PageShell sticky header remains available and borderless for other pages', () => {
    const css = read('../../ui/primitives/PageShell.module.css');
    const sticky = block(css, '.headerSticky');
    expect(sticky).toMatch(/composes:\s*header/);
    expect(sticky).toMatch(/position:\s*sticky/);
    expect(sticky).toMatch(/top:\s*0/);
    expect(sticky).not.toMatch(/border|box-shadow|animation/);
    const html = renderToStaticMarkup(createElement(PageShell, { title: 'Settings', sticky: true, children: 'x' }));
    expect(html).toMatch(/<header class="[^"]*headerSticky[^"]*" data-top-bar="" data-title-only="">/);
  });

  it('Settings canvas uses spacious padding and hides redundant h1 on <=900px section view', () => {
    const css = read('./SettingsPage.module.css');
    expect(block(css, '.canvas')).toMatch(/max-width:\s*980px/);
    expect(block(css, '.canvas')).toMatch(/padding:\s*44px clamp\(32px, 5vw, 72px\) 64px/);
    const mobile = css.slice(css.indexOf('@media (max-width: 900px)'));
    expect(mobile).toMatch(/\.canvas\[data-view='section'\] \.title/);
  });
});

describe('<=900px top bar: unified 56px bar with page name and back key', () => {
  it('the bar renders the page title, wordmark inside sidebarHeader, and back key for sub-pages', () => {
    const tsx = source('../../app/shell/Layout.tsx');
    expect(tsx).toMatch(/const title = pageTitle\(pathname\)/);
    expect(tsx).toMatch(/<span className=\{styles\.pageTitle\} aria-hidden="true">\{title\}<\/span>/);
    expect(tsx).toMatch(/<span className=\{styles\.wordmark\}>tagave<\/span>/);
    expect(tsx).toMatch(/navigate\(\{ to: subpage\.up \}\)/);
  });

  it('at <=900px the 56px top bar names the page and leaves the page heading to screen readers', () => {
    const css = read('../../app/shell/Layout.module.css');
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
