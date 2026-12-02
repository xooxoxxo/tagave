/**
 * Settings › Account & security › Profile: this person's link to the login
 * service, rendered cleanly as a row inside Profile (`OidcLinkRow`) or standalone
 * (`OidcLinkPanel`). Linking is explicit (never by a matching email) and asks for
 * a fresh confirmation first; unlinking is refused while it is the only way in.
 */
import { useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { OidcLinkView } from '@tagave/shared';
import { Button, SaveStatus, SettingsGroup, SettingsRow, confirmDialog } from '../../../ui/primitives';
import { OIDC_LINK_KEY, startOidcLink, unlinkOidc, useOidcLink } from '../../../lib/auth/oidc';
import { shortDate } from '../../../lib/format/time';
import { useStepUpAction } from './useStepUpAction';
import styles from '../SettingsSecurityPage.module.css';

const errorText = (err: unknown, fallback: string) => {
  const e = err as { detail?: string } | null;
  return e?.detail ?? fallback;
};

export interface OidcLinkViewProps {
  view: OidcLinkView;
  busy?: boolean;
  /** Back from the service: 'linked' or 'failed'. */
  returned?: string | null;
  error?: string | null;
  onLink: () => void;
  onUnlink: () => void;
}

/** Single hairline row inside Profile: `Authentik | Linked · 3 Nov 2026 | Unlink`. */
export function OidcLinkRow({ view, busy = false, returned = null, error = null, onLink, onUnlink }: OidcLinkViewProps) {
  const name = view.name ?? 'Login service';
  const failed = error ?? (returned === 'failed' ? `Couldn’t link ${name}.` : null);
  const statusText = view.linked
    ? (view.linkedAt ? `Linked · ${shortDate(view.linkedAt, { time: false })}` : 'Linked')
    : 'Not linked';
  return (
    <SettingsRow
      as="div"
      label={name}
      value={
        failed
          ? <SaveStatus state="failed" detail={failed} />
          : <span className={styles.value}>{statusText}</span>
      }
    >
      {view.linked
        ? <Button type="button" size="sm" variant="secondary" onClick={onUnlink} disabled={busy || !view.canUnlink}>Unlink</Button>
        : view.name && <Button type="button" size="sm" onClick={onLink} loading={busy}>Link</Button>}
    </SettingsRow>
  );
}

/** Standalone group wrapper (kept for SignInService stories/tests). */
export function OidcLinkPanel({ view, busy = false, returned = null, error = null, onLink, onUnlink }: OidcLinkViewProps) {
  const name = view.name ?? 'Login service';
  const failed = error ?? (returned === 'failed' ? `Couldn’t link ${name}.` : null);
  return (
    <SettingsGroup title={name} status={failed && <SaveStatus state="failed" detail={failed} />}>
      <SettingsRow
        as="div"
        label={view.linked ? 'Linked' : 'Not linked'}
        value={view.linked && view.linkedAt ? <span className={styles.value}>{shortDate(view.linkedAt, { time: false })}</span> : null}
      >
        {view.linked
          ? <Button type="button" size="sm" variant="secondary" onClick={onUnlink} disabled={busy || !view.canUnlink}>Unlink</Button>
          : view.name && <Button type="button" size="sm" onClick={onLink} loading={busy}>Link</Button>}
      </SettingsRow>
    </SettingsGroup>
  );
}

/** Connected OIDC link state for embedding `OidcLinkRow` inside the Profile group. */
export function useOidcLinkRow(): { row: ReactNode; dialog: ReactNode } {
  const link = useOidcLink();
  const queryClient = useQueryClient();
  const { run, dialog } = useStepUpAction();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [returned] = useState(() => (typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('oidc')));

  const view = link.data;
  if (!view || (!view.name && !view.linked)) return { row: null, dialog };

  const onLink = async () => {
    setError(null);
    setBusy(true);
    try {
      const res = await run(`Link ${view.name}`, () => startOidcLink());
      if (res) {
        window.location.assign(res.url);
        return;
      }
    } catch (err) {
      setError(errorText(err, 'Could not start the link.'));
    }
    setBusy(false);
  };

  const onUnlink = async () => {
    const name = view.name ?? 'the login service';
    const ok = await confirmDialog({ title: `Unlink ${name}?`, confirmLabel: 'Unlink', tone: 'danger' });
    if (!ok) return;
    setError(null);
    setBusy(true);
    try {
      // like linking, unlinking asks for a fresh confirmation
      await run(`Unlink ${name}`, () => unlinkOidc());
      await queryClient.invalidateQueries({ queryKey: OIDC_LINK_KEY });
    } catch (err) {
      setError(errorText(err, 'Could not unlink.'));
    }
    setBusy(false);
  };

  return {
    row: <OidcLinkRow view={view} busy={busy} returned={returned} error={error} onLink={() => void onLink()} onUnlink={() => void onUnlink()} />,
    dialog,
  };
}

export function OidcLinkSection() {
  const { row, dialog } = useOidcLinkRow();
  if (!row) return null;
  return (
    <>
      {row}
      {dialog}
    </>
  );
}
