import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { StepUpMethod } from '@tagave/shared';
import { StepUpDialog } from './StepUpDialog';

const html = (methods: StepUpMethod[], reprove?: boolean) => renderToStaticMarkup(
  <StepUpDialog action="Turn on the tunnel" methods={methods} {...(reprove === undefined ? {} : { reprove })} onDone={() => undefined} onCancel={() => undefined} />,
);

describe('why the dialog asks', () => {
  it('names the old sign-in when a recent one would have been enough', () => {
    expect(html(['password'])).toContain('Turn on the tunnel needs a fresh confirmation: your last sign-in was more than five minutes ago.');
    expect(html([])).toContain('Sign out and sign in again, then retry within five minutes.');
  });

  it('says nothing about the last sign-in when no sign-in counts', () => {
    const out = html(['password'], true);
    expect(out).toContain('Turn on the tunnel needs a fresh confirmation.');
    expect(out).not.toContain('sign-in');
  });

  it('does not send an account with no method to sign in again when no sign-in counts', () => {
    const out = html([], true);
    expect(out).toContain('This account has no way to confirm here.');
    expect(out).not.toContain('sign in again');
  });
});
