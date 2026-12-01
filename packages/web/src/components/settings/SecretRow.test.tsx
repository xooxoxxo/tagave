/**
 * SecretRow progressive disclosure (§4.3):
 * - Rest state: `Set · ••••a1b2` (or `Not set`) + flat 32px `Replace`/`Set`
 *   + quiet-red `Forget` when set, zero open password inputs.
 * - Edit state: reveals 240px (--field-md) password input + Save + Cancel inline.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SecretRow, secretValue } from './SecretRow';

const css = readFileSync(new URL('./SecretRow.module.css', import.meta.url), 'utf8');

describe('SecretRow', () => {
  it('formats stored hints cleanly', () => {
    expect(secretValue(false, null)).toBe('Not set');
    expect(secretValue(true, null)).toBe('Set');
    expect(secretValue(true, 'a1b2')).toBe('Set · ••••a1b2');
  });

  it('at rest shows Set · ••••hint + Replace + Forget without rendering a password field', () => {
    const html = renderToStaticMarkup(
      <SecretRow label="Discogs token" set hint="a1b2" onSet={vi.fn()} onForget={vi.fn()} />,
    );
    expect(html).toContain('Set · ••••a1b2');
    expect(html).toMatch(/>Replace</);
    expect(html).toMatch(/>Forget</);
    expect(html).not.toContain('type="password"');
  });

  it('at rest when unset shows Not set + Set without Forget or a password field', () => {
    const html = renderToStaticMarkup(
      <SecretRow label="AcoustID key" set={false} onSet={vi.fn()} onForget={vi.fn()} />,
    );
    expect(html).toContain('Not set');
    expect(html).toMatch(/>Set</);
    expect(html).not.toMatch(/>Forget</);
    expect(html).not.toContain('type="password"');
  });

  it('when editing reveals the 240px (--field-md) password field + Save + Cancel inline', () => {
    const html = renderToStaticMarkup(
      <SecretRow label="Discogs token" set hint="a1b2" defaultEditing placeholder="Discogs API token" onSet={vi.fn()} onForget={vi.fn()} />,
    );
    expect(html).toContain('type="password"');
    expect(html).toContain('placeholder="Discogs API token"');
    expect(html).toMatch(/>Save</);
    expect(html).toMatch(/>Cancel</);
    expect(css).toMatch(/\.field\s*\{[^}]*width:\s*var\(--field-md\)/);
  });
});
