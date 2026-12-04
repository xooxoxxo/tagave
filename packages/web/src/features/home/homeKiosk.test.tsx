import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { HomeView } from '@tagave/shared';
import { CoverArt, coverHue } from '../../ui/primitives/CoverArt';
import { DashboardView, formatReleaseMonthDay } from './DashboardPage';

const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '');
const read = (rel: string) => stripComments(readFileSync(new URL(rel, import.meta.url), 'utf8'));

describe('cover placeholder: a hue of its own, from the title', () => {
  it('is deterministic and in range', () => {
    for (const title of ['The Drift', 'Road Salt One (Limited Edition)', 'Z103.5 Summer Rush 2008', '', 'ﺪﻟÊ ﺎﻬﻨﻴﺋèé']) {
      const h = coverHue(title);
      expect(h).toBe(coverHue(title));
      expect(Number.isInteger(h)).toBe(true);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(360);
    }
  });

  it('the same title in either Unicode normalisation gets the same hue', () => {
    expect(coverHue('Pokémon')).toBe(coverHue('Pokémon'));
  });

  it('neighbouring titles land on clearly different hues', () => {
    const a = coverHue('Skull Bundle Vol. 1');
    const b = coverHue('Skull Bundle Vol. 2');
    const d = Math.abs(a - b);
    expect(Math.min(d, 360 - d)).toBeGreaterThan(10);
    const hues = new Set(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L'].map((t) => Math.floor(coverHue(`Album ${t}`) / 60)));
    expect(hues.size).toBeGreaterThanOrEqual(4);
  });

  it('renders the hue as a custom property; rings drawn in close; large initials', () => {
    const html = renderToStaticMarkup(<CoverArt title="The Drift" />);
    expect(html).toContain(`--cover-hue:${coverHue('The Drift')}`);
    const radii = [...html.matchAll(/r="(\d+)"/g)].map((m) => Number(m[1]));
    expect(radii).toEqual([40, 32, 24]);
    expect(html).toMatch(/>D<\/span>/);
    const css = read('../../ui/primitives/CoverArt.module.css');
    expect(css).toMatch(/\.initials \{[^}]*font-size: 26cqi/);
    expect(css).toMatch(/--cover-tint: oklch\(0\.72 0\.09 var\(--cover-hue, 210\)\)/);
    expect(css).toMatch(/color-mix\(in oklch, var\(--cover-tint\) 26%, var\(--dew-tint\)\)/);
  });
});

describe('cover hover: smooth, inside the clipped square', () => {
  const css = read('../../ui/primitives/CoverArt.module.css');

  it('only interactive covers react; the art scales by transform on its own layer, 250ms ease-out', () => {
    expect(renderToStaticMarkup(<CoverArt title="x" interactive />)).toMatch(/class="[^"]*interactive/);
    expect(renderToStaticMarkup(<CoverArt title="x" />)).not.toMatch(/interactive/);
    expect(css).toMatch(/\.interactive \.art \{[^}]*will-change: transform;[^}]*transition: transform 250ms var\(--ease-out\)/);
    expect(css).toMatch(/:hover > \.interactive \.art,\s*\.interactive:hover \.art \{\s*transform: translateZ\(0\) scale\(1\.04\)/);
  });

  it('the shadow deepens; the hairline sits above the art so it never jumps', () => {
    expect(css).toMatch(/\.interactive \{[^}]*transition: box-shadow 250ms var\(--ease-out\)/);
    expect(css).toMatch(/\.interactive::after \{[^}]*z-index: 1;[^}]*box-shadow: inset 0 0 0 1px/);
  });

  it('reduced motion: no zoom', () => {
    expect(css).toMatch(/prefers-reduced-motion: reduce\)[\s\S]*:hover > \.interactive \.art,\s*\.interactive:hover \.art \{\s*transform: translateZ\(0\);/);
  });

  it('Home uses interactive CoverArt and no longer scales bare img', () => {
    const tsx = readFileSync(new URL('./DashboardPage.tsx', import.meta.url), 'utf8');
    expect(tsx).toMatch(/<CoverArt [^>]*interactive \/>/);
    expect(read('./DashboardPage.module.css')).not.toMatch(/\.album:hover img/);
  });
});

describe('Quiet Listener Home (Direction A)', () => {
  const css = read('./DashboardPage.module.css');
  const tsx = readFileSync(new URL('./DashboardPage.tsx', import.meta.url), 'utf8');

  it('replaces the desktop kiosk lock with a calm scrolling editorial canvas, 6-up cover shelves, 2-column hairline followed feed, and mobile scroll-snap carousels', () => {
    expect(tsx).not.toMatch(/data-kiosk-page/);
    expect(tsx).toMatch(/data-quiet-home/);
    expect(css).toMatch(/max-width:\s*1200px/);
    expect(css).toMatch(/\.coverGrid\s*\{[^}]*grid-template-columns:\s*repeat\(6,\s*minmax\(0,\s*1fr\)\)/);
    expect(css).toMatch(/\.followedGrid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
    expect(css).toMatch(/scroll-snap-type:\s*x mandatory/);
    expect(css).toMatch(/flex:\s*0 0 148px/);
  });

  it('renders Jump back in, New from followed artists, Recently added, and From the vault cleanly and hides empty/disabled shelves', () => {
    const sampleHome: HomeView = {
      canGetViaLidarr: true,
      jumpBackIn: [{ id: 'a1', title: 'Promises', artistCredit: 'Floating Points', year: 2021, coverUrl: null, lastPlayedAt: '2026-12-01T12:00:00Z' }],
      newFromFollowed: [{
        releaseGroupId: 'rg1', releaseGroupMbid: 'mb1', title: 'Music for Nine Post Cards', artistId: 'ar1', artistName: 'Hiroshi Yoshimura',
        firstReleaseDate: '2026-11-28', primaryType: 'Album', localAlbumId: null, coverUrl: null, lidarrState: null, lidarrProgress: null, canGetViaLidarr: true,
      }],
      recentlyAdded: [{ id: 'a2', title: 'Spaces', artistCredit: 'Nils Frahm', year: 2013, coverUrl: null, createdAt: '2026-12-02T12:00:00Z' }],
      fromTheVault: [{ id: 'a3', title: 'Pink Moon', artistCredit: 'Nick Drake', year: 1972, coverUrl: null, reason: 'added_anniversary', caption: 'Added 2 years ago' }],
    };

    const full = renderToStaticMarkup(
      <DashboardView home={sampleHome} libraryId="lib1" showVaultShelf onGetFollowed={() => undefined} listenPlatforms={['qobuz', 'bandcamp']} />,
    );
    expect(full).toContain('Jump back in');
    expect(full).toContain('Listening ledger →');
    expect(full).toContain('New from followed artists');
    expect(full).toContain('Hiroshi Yoshimura');
    expect(full).toContain('Nov 28');
    expect(full).toContain('Get Music for Nine Post Cards from Lidarr');
    expect(full).toContain('Recently added');
    expect(full).toContain('From the vault');
    expect(full).toContain('Added 2 years ago');

    // Vault shelf toggled off hides From the vault
    const noVault = renderToStaticMarkup(<DashboardView home={sampleHome} libraryId="lib1" showVaultShelf={false} />);
    expect(noVault).not.toContain('From the vault');

    // Empty history & empty followed hides both optional shelves cleanly
    const emptyHistory = renderToStaticMarkup(
      <DashboardView home={{ ...sampleHome, jumpBackIn: [], newFromFollowed: [] }} libraryId="lib1" showVaultShelf />,
    );
    expect(emptyHistory).not.toContain('Jump back in');
    expect(emptyHistory).not.toContain('New from followed artists');
    expect(emptyHistory).toContain('Recently added');
    expect(emptyHistory).not.toContain('href="/listening"');

    // Listening history with no local album left: a quiet link to the ledger, no empty shelf
    const ledgerOnly = renderToStaticMarkup(
      <DashboardView home={{ ...sampleHome, jumpBackIn: [], hasListening: true }} libraryId="lib1" showVaultShelf />,
    );
    expect(ledgerOnly).not.toContain('Jump back in');
    expect(ledgerOnly).toMatch(/<a[^>]*href="\/listening"[^>]*>Listening →<\/a>/);
    expect(ledgerOnly).not.toContain('jump-heading');
    // the shelf carries its own link: no second one
    const both = renderToStaticMarkup(<DashboardView home={{ ...sampleHome, hasListening: true }} libraryId="lib1" showVaultShelf />);
    expect(both.match(/href="\/listening"/g)).toHaveLength(1);
  });

  it('formats YYYY-MM-DD release dates cleanly without timezone drift', () => {
    expect(formatReleaseMonthDay('2026-11-28')).toBe('Nov 28');
    expect(formatReleaseMonthDay('2026-01-05')).toBe('Jan 5');
  });
});

describe('titles in another script (or mis-decoded tags) keep their own direction', () => {
  it('Home and the album lists render titles and artists with dir="auto"', () => {
    const home = readFileSync(new URL('./DashboardPage.tsx', import.meta.url), 'utf8');
    expect(home).toMatch(/<h3 dir="auto"[^>]*>\{title\}<\/h3><p dir="auto">\{artistCredit \?\? 'Unknown artist'\}<\/p>/);
    const albums = readFileSync(new URL('../albums/AlbumsPage.tsx', import.meta.url), 'utf8');
    const tile = readFileSync(new URL('../albums/AlbumGridCard.tsx', import.meta.url), 'utf8');
    expect(tile).toMatch(/className=\{styles\.albumTitle\} dir="auto">\{album\.title\}/);
    expect(albums).toMatch(/className=\{styles\.listTitle\} dir="auto">\{album\.title\}/);
  });
});
