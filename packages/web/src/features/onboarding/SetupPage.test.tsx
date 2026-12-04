/**
 * The Owner account step asks for the setup code only when the server does.
 */
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AccountScreen } from './SetupPage';

const render = (props: { setupCodeRequired: boolean; setupCodeError?: string }) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <AccountScreen onBack={() => undefined} onDone={() => undefined} {...props} />
    </QueryClientProvider>,
  );

describe('AccountScreen setup code', () => {
  it('has no code field when the server does not ask', () => {
    const html = render({ setupCodeRequired: false });
    expect(html).not.toContain('Setup code');
    expect(html).not.toContain('one-time-code');
  });

  it('shows one Setup code field after the password when the server asks', () => {
    const html = render({ setupCodeRequired: true });
    expect(html.match(/Setup code/g)).toHaveLength(1);
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).toContain('autoCapitalize="characters"');
    expect(html.indexOf('Setup code')).toBeGreaterThan(html.indexOf('Password'));
    expect(html.indexOf('Setup code')).toBeLessThan(html.indexOf('Contact'));
  });

  it('shows a rejected code on the field', () => {
    const html = render({ setupCodeRequired: true, setupCodeError: 'Enter the setup code' });
    expect(html).toContain('Enter the setup code');
    expect(html).toContain('aria-invalid="true"');
  });
});
