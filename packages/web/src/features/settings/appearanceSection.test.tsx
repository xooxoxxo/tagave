/**
 * Your settings › Appearance on the settings layout (spec §6): a group per
 * subject, each setting a row, no heading per setting.
 */
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppearanceSectionView } from './AppearanceSection';
import { ThemeGroup } from '../../ui/themes/ThemeSetting';

const render = () => renderToStaticMarkup(<AppearanceSectionView theme={<ThemeGroup>gallery</ThemeGroup>} />);
/** One group's markup, from its section to the next. */
const group = (html: string, title: string) => {
  const start = html.search(new RegExp(`<section[^>]* aria-label="${title}"`));
  expect(start, title).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf('</section>', start));
};

describe('Your settings › Appearance', () => {
  it('groups without self-echoing headings and uses compact size="sm" segmented controls', () => {
    const html = render();
    expect(html).not.toMatch(/<h2/);
    const nav = group(html, 'Navigation');
    for (const label of ['Sidebar', 'Search bar']) expect(nav).toContain(`>${label}</span>`);
    expect(nav).toContain('Expanded');
    expect(nav).toContain('Icon rail');
    expect(nav).not.toContain('Search box');
    expect(nav).not.toContain('Wordmark');
    expect(group(html, 'Theme')).toContain('>Light and dark</span>');
    expect(group(html, 'Home')).toContain('>From the vault</span>');
    expect(group(html, 'Albums')).toContain('>Short albums</span>');
    expect(group(html, 'Albums')).toContain('>Genre</span>');
    expect(group(html, 'Artists')).toContain('>Artist page</span>');
    expect(group(html, 'Player')).toContain('>Equalizer glow</span>');
    // Every SegmentedControl on Appearance uses the compact sm track
    const tracks = [...html.matchAll(/role="radiogroup"[^>]*class="([^"]*)"/g)].map((m) => m[1]!);
    expect(tracks.length).toBeGreaterThanOrEqual(6);
    for (const cls of tracks) expect(cls).toMatch(/_small_/);
  });

  it('every control sits in a row', () => {
    const html = render();
    const controls = html.match(/role="radiogroup"|<select/g) ?? [];
    expect(controls.length).toBeGreaterThan(7);
    // each control's nearest row: the count of rows is at least the count of controls
    const rows = html.match(/class="_row_[^"]*"/g) ?? [];
    expect(rows.length).toBeGreaterThanOrEqual(controls.length);
    expect(html).not.toMatch(/<\/section>\s*<div role="radiogroup"/);
  });

  it('the offline pocket index: Off | On, the resolved value (auto, on a desktop: Off)', () => {
    const offline = group(render(), 'Offline');
    expect(offline).toContain('>Offline pocket index</span>');
    expect(offline).toMatch(/role="radiogroup" aria-label="Offline pocket index"/);
    expect(offline.indexOf('>Off<')).toBeLessThan(offline.indexOf('>On<'));
    expect(offline).toMatch(/data-active="true"[^>]*>(?:(?!<\/label>).)*>Off</s);
  });

  it('the album header link still lands', () => {
    expect(render()).toMatch(/<section id="album-widgets" aria-label="Albums"/);
  });
});
