/**
 * Your settings › Account (spec §6): one group, Name typed with its one
 * Save, Email and Role as values.
 */
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AccountView, type AccountViewProps } from './SettingsAccountPage';
import { OidcLinkRow } from '../components/users/OidcLinkSection';

const noop = () => {};
const props = (over: Partial<AccountViewProps> = {}): AccountViewProps => ({
  name: 'Robin', email: 'robin@example.com', role: 'editor', draft: 'Robin', onDraft: noop, onSave: noop, pending: false, state: null, detail: null, ...over,
});
const render = (over: Partial<AccountViewProps> = {}) => renderToStaticMarkup(<AccountView {...props(over)} />);
const saveButton = (html: string) => /<button[^>]*>(?:(?!<\/button>)[\s\S])*Save(<\/span>)?<\/button>/.exec(html)?.[0] ?? '';

describe('Your settings › Account', () => {
  it('Profile merges Name, Email, Role (dot badge) and sign-in service link into one group', () => {
    const html = render({
      oidc: <OidcLinkRow view={{ name: 'Authentik', linked: true, linkedAt: '2026-11-03T10:00:00Z', canUnlink: true }} onLink={noop} onUnlink={noop} />,
    });
    expect(html).toMatch(/<section aria-label="Profile"/);
    expect(html).toMatch(/<h3[^>]*>Profile<\/h3>/);
    expect(html).toContain('Identity and sign-in link');
    // Only one SettingsGroup section (Authentik is a row inside Profile, not a second card/group)
    expect(html.match(/<section aria-label=/g)).toHaveLength(1);
    const name = html.indexOf('>Name<');
    const email = html.indexOf('>Email<');
    const role = html.indexOf('>Role<');
    const auth = html.indexOf('>Authentik<');
    expect(name).toBeGreaterThan(-1);
    expect(name).toBeLessThan(email);
    expect(email).toBeLessThan(role);
    expect(role).toBeLessThan(auth);
    expect(html).toContain('robin@example.com');
    expect(html).toContain('Editor');
    expect(html).toMatch(/_dot_/);
    expect(html).toContain('Linked ·');
    expect(html).toContain('Unlink');
    expect(html).toMatch(/<input[^>]*maxLength="255"/);
    expect(html).toMatch(/<input[^>]*autoComplete="name"/);
    expect(html).not.toMatch(/<h2/);
  });

  it('Save appears only when the name changes (dirty-only footer bar)', () => {
    expect(saveButton(render())).toBe('');
    expect(saveButton(render({ draft: '  ' }))).toBe('');
    const dirtyBtn = saveButton(render({ draft: 'Robin Doe' }));
    expect(dirtyBtn).not.toBe('');
    expect(dirtyBtn).not.toMatch(/disabled/);
  });

  it('saved and failed', () => {
    expect(render({ state: 'saved' })).toMatch(/role="status"[^>]*>✓ Saved</);
    expect(render({ state: 'failed' })).toMatch(/role="alert"[^>]*>Not saved</);
  });
});
