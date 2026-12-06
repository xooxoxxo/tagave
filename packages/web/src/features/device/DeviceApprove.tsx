/**
 * /device: a terminal (the tagave CLI) asks to sign in to this account with
 * a device code. Presentational only: DeviceApprovePage owns the requests
 * (useDeviceApproval) and passes the step in.
 *
 * One step, code first: a prefilled code goes straight to the confirm view,
 * with the code as the large line; manual entry sits behind "Different code".
 * It shows the terminal name as the terminal sent it, asks the person to
 * check the code against the terminal, and says the terminal gets this
 * account's access. Inside another site's frame it offers nothing to approve.
 */
import type { ReactNode } from 'react';
import { Button, Input } from '../../ui/primitives';
import styles from './DeviceApprove.module.css';

export interface DeviceRequestView {
  /** "WDJB-MJHT" */
  userCode: string;
  /** the client, "tagave CLI" */
  clientName: string;
  /** what the terminal called itself, "tagave on studio" */
  terminalName: string;
}

export type DeviceStep =
  | { step: 'enter'; code: string; error?: string | null }
  | { step: 'confirm'; request: DeviceRequestView; account: string }
  | { step: 'approved'; terminalName: string }
  | { step: 'denied'; terminalName: string }
  | { step: 'expired'; code: string }
  | { step: 'signed-out'; code: string | null };

export type DevicePending = 'continue' | 'approve' | 'deny' | null;

export interface DeviceApproveProps {
  state: DeviceStep;
  pending?: DevicePending;
  error?: string | null;
  onCodeChange?: (code: string) => void;
  onContinue?: () => void;
  onDecide?: (decision: 'approve' | 'deny') => void;
  onSignIn?: () => void;
  /** Leave the prefilled code for manual entry. */
  onDifferentCode?: () => void;
  /** Shown inside another page's frame: no buttons, only a notice (clickjacking). */
  framed?: boolean;
}

const noop = () => undefined;

export function DeviceShell({ children }: { children: ReactNode }) {
  return (
    <main className={styles.container}>
      <div className={styles.card}>{children}</div>
    </main>
  );
}

function Facts({ rows }: { rows: Array<{ label: string; sub?: string; value: ReactNode }> }) {
  return (
    <dl className={styles.facts}>
      {rows.map((r) => (
        <div key={r.label} className={styles.fact}>
          <dt>
            {r.label}
            {r.sub && <span className={styles.sub}>{r.sub}</span>}
          </dt>
          <dd>{r.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function ErrorLine({ error }: { error: string | null | undefined }) {
  return error ? <div className={styles.error} role="alert">{error}</div> : null;
}

function Decide({ pending, onDecide }: { pending: DevicePending; onDecide: (d: 'approve' | 'deny') => void }) {
  return (
    <div className={styles.actions}>
      <Button onClick={() => onDecide('approve')} loading={pending === 'approve'} disabled={pending !== null}>Approve</Button>
      <Button variant="secondary" onClick={() => onDecide('deny')} loading={pending === 'deny'} disabled={pending !== null}>Deny</Button>
    </div>
  );
}

/** The page's one card: the code is the large line, entry behind "Different code". */
export function DeviceApprove({ state, pending = null, error = null, onCodeChange = noop, onContinue = noop, onDecide = noop, onSignIn = noop, onDifferentCode = noop, framed = false }: DeviceApproveProps) {
  if (framed) {
    return (
      <div className={styles.centre}>
        <h1 className={styles.eyebrow}>Terminal sign-in</h1>
        <p className={styles.error} role="alert">Shown inside another site. Open tagave directly.</p>
      </div>
    );
  }
  switch (state.step) {
    case 'enter':
      return (
        <div className={styles.centre}>
          <h1 className={styles.eyebrow}>Terminal code</h1>
          <form className={styles.form} onSubmit={(e) => { e.preventDefault(); onContinue(); }}>
            <Input
              aria-label="Terminal code"
              className={styles.bigInput}
              value={state.code}
              onChange={(e) => onCodeChange(e.target.value)}
              placeholder="XXXX-XXXX"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              aria-invalid={state.error ? true : undefined}
            />
            {state.error && <div className={styles.error} role="alert">{state.error}</div>}
            <Button type="submit" loading={pending === 'continue'} disabled={!state.code.trim()}>Continue</Button>
          </form>
        </div>
      );
    case 'confirm':
      return (
        <>
          <div className={`${styles.centre} ${styles.lead}`}>
            <h1 className={styles.eyebrow}>Approve terminal</h1>
            <p className={styles.bigCode} aria-label={`Code ${state.request.userCode}`}>{state.request.userCode}</p>
            <p className={styles.match}>Same code as in your terminal?</p>
          </div>
          <Facts
            rows={[
              { label: 'Terminal', sub: 'Name it sent', value: state.request.terminalName },
              { label: 'App', value: state.request.clientName },
              { label: 'Signs in as', value: state.account },
              { label: 'Access', value: 'Same as yours' },
            ]}
          />
          <ErrorLine error={error} />
          <Decide pending={pending} onDecide={onDecide} />
          <div className={styles.different}>
            <Button variant="quiet" size="sm" onClick={onDifferentCode} disabled={pending !== null}>Different code</Button>
          </div>
        </>
      );
    case 'approved':
      return (
        <div className={styles.centre}>
          <p className={styles.eyebrow}>Approved</p>
          <h1 className={styles.headline}>{state.terminalName}</h1>
          <p className={styles.match}>Go back to the terminal.</p>
        </div>
      );
    case 'denied':
      return (
        <div className={styles.centre}>
          <p className={styles.eyebrow}>Denied</p>
          <h1 className={styles.headline}>{state.terminalName}</h1>
        </div>
      );
    case 'expired':
      return (
        <div className={styles.centre}>
          <h1 className={styles.eyebrow}>Code expired</h1>
          <p className={styles.bigCode}>{state.code}</p>
          <p className={styles.match}>Run <code className={styles.mono}>tagave login</code> again.</p>
        </div>
      );
    case 'signed-out':
      return (
        <div className={styles.centre}>
          <h1 className={styles.eyebrow}>Sign in to approve</h1>
          {state.code && <p className={styles.bigCode}>{state.code}</p>}
          <div className={`${styles.actions} ${styles.spaced}`}>
            <Button onClick={onSignIn}>Sign in</Button>
          </div>
        </div>
      );
  }
}
