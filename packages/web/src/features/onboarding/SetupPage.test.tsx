/**
 * The Owner account step asks for the setup code only when the server does,
 * or once the server has answered that it needs one.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const mutation: { error: unknown; reset: () => void } = { error: null, reset: () => undefined };
vi.mock('../../lib/auth/useAuth', () => ({
  useSetup: () => ({ mutate: () => undefined, isPending: false, error: mutation.error, reset: mutation.reset }),
}));

import { AccountScreen } from './SetupPage';

const codeRejected = { status: 403, title: 'Setup code required', detail: 'Enter the setup code' };

const render = (setupCodeRequired: boolean) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <AccountScreen onBack={() => undefined} onDone={() => undefined} setupCodeRequired={setupCodeRequired} />
    </QueryClientProvider>,
  );

beforeEach(() => {
  mutation.error = null;
});

describe('AccountScreen setup code', () => {
  it('has no code field when the server does not ask', () => {
    const html = render(false);
    expect(html).not.toContain('Setup code');
    expect(html).not.toContain('one-time-code');
  });

  it('shows one Setup code field after the password when the server asks', () => {
    const html = render(true);
    expect(html.match(/Setup code/g)).toHaveLength(1);
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).toContain('autoCapitalize="characters"');
    expect(html.indexOf('Setup code')).toBeGreaterThan(html.indexOf('Password'));
    expect(html.indexOf('Setup code')).toBeLessThan(html.indexOf('Contact'));
  });

  it('shows a rejected code on the field', () => {
    mutation.error = codeRejected;
    const html = render(true);
    expect(html).toContain('Enter the setup code');
    expect(html).toContain('aria-invalid="true"');
  });

  it('shows the field and the error when the 403 arrives while the status query has not said', () => {
    mutation.error = codeRejected;
    const html = render(false);
    expect(html).toContain('Setup code');
    expect(html).toContain('Enter the setup code');
    expect(html).not.toContain('role="alert"');
  });

  it('keeps other server errors in the banner', () => {
    mutation.error = { status: 409 };
    const html = render(false);
    expect(html).not.toContain('Setup code');
    expect(html).toContain('An owner account already exists');
  });
});
