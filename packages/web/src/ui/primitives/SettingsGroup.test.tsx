import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SettingsGroup, SettingsRow } from './SettingsGroup';
import { HelpToggle } from './HelpToggle';

const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '');
const css = stripComments(readFileSync(new URL('./SettingsGroup.module.css', import.meta.url), 'utf8'));
const tsx = readFileSync(new URL('./SettingsGroup.tsx', import.meta.url), 'utf8');

describe('SettingsGroup', () => {
  it('renders a cardless labelled section with a sentence-case h3 title and data-setting-group', () => {
    const html = renderToStaticMarkup(<SettingsGroup title="Weekly"><SettingsRow label="Keep"><select /></SettingsRow></SettingsGroup>);
    expect(html).toMatch(/^<section aria-label="Weekly" data-setting-group="Weekly"/);
    expect(html).toMatch(/<h3[^>]*>Weekly<\/h3>/);
    // Cardless: no Surface box, no drop shadow
    expect(stripComments(tsx)).not.toContain('<Surface');
    expect(css).not.toContain('--shadow-card');
    expect(css).not.toMatch(/text-transform:\s*uppercase/);
  });

  it('shows no help button without help', () => {
    const html = renderToStaticMarkup(<SettingsGroup title="Weekly"><SettingsRow label="Keep"><select /></SettingsRow></SettingsGroup>);
    expect(html).not.toContain('aria-expanded');
  });

  it('shows a help button beside the title when there is help', () => {
    const html = renderToStaticMarkup(<SettingsGroup title="Weekly" help="Kept for a week">rows</SettingsGroup>);
    expect(html).toContain('aria-label="Help: Weekly"');
    expect(html.indexOf('</h3>')).toBeLessThan(html.indexOf('aria-label="Help: Weekly"'));
  });
});

describe('SettingsRow', () => {
  it('defaults to a label element and puts the label first with data-setting-label', () => {
    const html = renderToStaticMarkup(<SettingsRow label="Keep"><select /></SettingsRow>);
    expect(html).toMatch(/^<label[^>]*data-setting-label="Keep"/);
    expect(html.indexOf('Keep')).toBeLessThan(html.indexOf('<select'));
  });

  it('renders a div when the control is a group', () => {
    const html = renderToStaticMarkup(<SettingsRow label="Keep" as="div"><div role="radiogroup" /></SettingsRow>);
    expect(html).toMatch(/^<div[^>]*data-setting-label="Keep"/);
  });

  it('always wraps [value, children] together inside one right-aligned rowControl slot regardless of help', () => {
    const noHelp = renderToStaticMarkup(
      <SettingsRow as="div" label="Backup codes" value={<span>7 of 10 left</span>}><button type="button">Make new codes</button></SettingsRow>,
    );
    expect(noHelp).toMatch(/class="[^"]*rowControl[^"]*"><span>7 of 10 left<\/span><button[^>]*>Make new codes<\/button><\/span>/);

    const withHelp = renderToStaticMarkup(
      <SettingsRow as="div" label="Authenticator app" help="TOTP" value={<span>On</span>}><button type="button">Turn off</button></SettingsRow>,
    );
    expect(withHelp).toMatch(/class="[^"]*rowControl[^"]*"><span>On<\/span><button[^>]*>Turn off<\/button><\/span>/);
  });

  it('keeps the help button out of the label, so the label still names the control', () => {
    const html = renderToStaticMarkup(<SettingsRow label="Time" help="UTC"><select /></SettingsRow>);
    const label = html.match(/<label[\s\S]*?<\/label>/)?.[0] ?? '';
    expect(label).toContain('<select');
    expect(label).not.toContain('<button');
    expect(html).toContain('aria-label="Help: Time"');
  });
});

describe('HelpToggle', () => {
  it('starts closed', () => {
    const html = renderToStaticMarkup(<HelpToggle label="Keep">How many to keep</HelpToggle>);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="Help: Keep"');
    const controls = html.match(/aria-controls="([^"]+)"/)?.[1];
    expect(controls).toBeTruthy();
    expect(html).toMatch(new RegExp(`<div[^>]*id="${controls}"[^>]*hidden=""`));
    expect(html).toContain('How many to keep');
  });
});

describe('SettingsGroup CSS', () => {
  it('uses a spacious 2-column editorial grid collapsing at <=1080px, hairline rows, and right-aligned rowControl', () => {
    expect(css).toMatch(/grid-template-columns:\s*220px minmax\(0, 620px\)/);
    expect(css).toMatch(/column-gap:\s*48px/);
    expect(css).toMatch(/@media \(max-width: 1080px\)/);
    expect(css).toMatch(/\.row \+ \.row\s*\{[^}]*border-top:\s*1px solid var\(--line\)/);
    expect(css).toMatch(/\.rowControl\s*\{[^}]*justify-content:\s*flex-end;[^}]*gap:\s*12px;/);
  });
});
