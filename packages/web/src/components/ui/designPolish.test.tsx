import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Button } from './Button';
import { COVER_RETRY_DELAYS_MS, CoverArt, CoverChip, coverInitials, coverRetrySrc, isRebuildPlaceholder } from './CoverArt';

const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '');
const read = (rel: string) => stripComments(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const rule = (css: string, selector: RegExp) => css.match(new RegExp(`${selector.source}\\s*\\{([^}]*)\\}`))?.[1] ?? '';

describe('button motion', () => {
  const css = read('./Button.module.css');

  it('never moves the button on hover: no transform, no scale, no filter', () => {
    const hovers = [...css.matchAll(/\n\.[\w-]+:hover:not\([^)]*\)[^{]*\{([^}]*)\}/g)].map((m) => m[1] ?? '');
    expect(hovers.length).toBeGreaterThan(0);
    for (const hover of hovers) expect(hover).not.toMatch(/transform|scale|filter|translate/);
    expect(rule(css, /\n\.button:hover:not\([^)]*\)/)).toMatch(/background-color:\s*var\(--accent-hover\)/);
  });

  it('keeps buttons flat matte with no gradients, specular sheen, backdrop-filter, or heavy shadows', () => {
    expect(css).not.toMatch(/linear-gradient|radial-gradient|backdrop-filter|::before/);
    expect(rule(css, /\n\.secondary/)).toMatch(/background-color:\s*var\(--surface\)/);
    expect(rule(css, /\n\.secondary/)).toMatch(/border-color:\s*var\(--line-strong\)/);
    expect(rule(css, /\n\.button/)).toMatch(/border-radius:\s*var\(--r-control\)/);
    expect(rule(css, /\n\.button:disabled:not\(\[aria-busy="true"\]\),\s*\.button\[aria-disabled="true"\]/)).not.toMatch(/grayscale/);
  });

  it('presses in place: the element stays put, the label sinks and comes straight back', () => {
    const active = rule(css, /\n\.button:active:not\([^)]*\)/);
    expect(active).not.toMatch(/transform/);
    expect(active).toMatch(/background-color:\s*var\(--dew-press\)/);
    for (const m of css.slice(0, css.indexOf('prefers-reduced-motion')).matchAll(/\n[^{]*:active[^{]*\{([^}]*)\}/g)) {
      const block = m[0];
      if (/>\s*\.label/.test(block)) expect(block).toMatch(/transform:\s*translateY\(1px\)/);
      else expect(m[1]).not.toMatch(/transform|scale/);
    }
    expect(rule(css, /\n\.button/)).toMatch(/transform:\s*none/);
    // a fast release with no overshoot: the springy pop read as a wobble
    expect(rule(css, /\n\.label/)).toMatch(/transition:\s*transform 140ms var\(--ease-out\)/);
    expect(css).not.toMatch(/--ease-pop/);
  });

  it('keeps an icon-only button unpadded at every size and variant, after the quiet small padding', () => {
    // the quiet small padding (three classes) once beat .button.icon and pushed small quiet icons 4px right
    const quietSm = css.indexOf('.button.quiet.size-sm');
    const iconRule = css.search(/\n\.button\.icon,\s*\.button\.icon\.size-md,\s*\.button\.icon\.size-sm\s*\{[^}]*padding:\s*0;/);
    expect(quietSm).toBeGreaterThan(0);
    expect(iconRule).toBeGreaterThan(quietSm);
    expect(rule(css, /\n\.label svg,\s*\.button > svg/)).toMatch(/display:\s*block/);
  });

  it('drops every transform under reduced motion', () => {
    const reduced = css.slice(css.indexOf('prefers-reduced-motion'));
    expect(reduced).toMatch(/\.button:active:not\(:disabled\) > \.label\s*\{\s*transform:\s*none/);
  });

  it('has a quiet danger variant with no fill, in the danger ink', () => {
    expect(rule(css, /\n\.quiet-danger/)).toMatch(/--b-ink:\s*var\(--danger\)/);
    const html = renderToStaticMarkup(<Button variant="quiet-danger">Delete</Button>);
    expect(html).toMatch(/class="[^"]*quiet-danger/);
  });
});

describe('no danger drop at rest on a page', () => {
  const src = fileURLToPath(new URL('../../', import.meta.url));
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.tsx$/.test(name) && !/\.test\.tsx$/.test(name)) files.push(full);
    }
  };
  walk(src);

  it('uses variant="danger" only in the confirm dialog (and its stories)', () => {
    const offenders = files
      .filter((f) => !/ConfirmDialog\.tsx$|\.stories\.tsx$/.test(f))
      .filter((f) => /variant=(\{[^}]*'danger'|"danger")/.test(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => f.slice(src.length))).toEqual([]);
  });
});

describe('CoverArt', () => {
  it('takes initials from the title, skipping a leading article', () => {
    expect(coverInitials('Drums and Wires')).toBe('DA');
    expect(coverInitials('The Big Express')).toBe('BE');
    expect(coverInitials('Skylarking')).toBe('S');
    expect(coverInitials('ägaetis byrjun')).toBe('ÄB');
    expect(coverInitials('The')).toBe('T');
    expect(coverInitials('...')).toBe('·');
  });

  it('draws a placeholder without emoji or counts when there is no art', () => {
    const html = renderToStaticMarkup(<CoverArt title="Black Sea" />);
    expect(html).not.toMatch(/🎵|♫|♪/u);
    expect(html).toContain('>BS<');
    expect(html).not.toContain('<img');
  });

  it('keeps overlays outside the faded art', () => {
    const html = renderToStaticMarkup(
      <CoverArt title="Black Sea" src="/x.jpg" dimmed="missing"><CoverChip tone="warn">Missing</CoverChip></CoverArt>,
    );
    expect(html).toMatch(/<img[^>]*src="\/x\.jpg"/);
    expect(html).toMatch(/class="[^"]*missing[^"]*"/);
    expect(html).toContain('Missing</span>');
  });
});

describe('CoverArt while a thumbnail is being rebuilt', () => {
  it('tells the 1 px stand-in the api serves from a real cover', () => {
    expect(isRebuildPlaceholder({ naturalWidth: 1 })).toBe(true);
    expect(isRebuildPlaceholder({ naturalWidth: 300 })).toBe(false);
    expect(isRebuildPlaceholder({ naturalWidth: 0 })).toBe(false); // not decoded: not a signal
  });

  it('asks again twice, after 30 s and 2 min, past the browser\'s copy', () => {
    expect(COVER_RETRY_DELAYS_MS).toEqual([30_000, 120_000]);
    expect(coverRetrySrc('/api/v1/images/album/a', 0)).toBe('/api/v1/images/album/a');
    expect(coverRetrySrc('/api/v1/images/album/a', 1)).toBe('/api/v1/images/album/a?retry=1');
    expect(coverRetrySrc('/x?v=2', 2)).toBe('/x?v=2&retry=2');
  });

  it('renders the image first, with its own URL', () => {
    const html = renderToStaticMarkup(<CoverArt src="/api/v1/images/album/a" title="Album" />);
    expect(html).toContain('src="/api/v1/images/album/a"');
  });
});
