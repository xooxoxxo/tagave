/**
 * /device: a terminal (the tagave CLI) asks to sign in to this account with
 * a device code. Presentational only: the page (S5) owns the requests and
 * passes the step in. Two directions are drawn for the owner to pick from:
 *
 * - A: two steps in the consent card. Enter the code, then confirm it.
 * - B: one step. A prefilled code goes straight to the confirm view, with
 *   the code as the large line; manual entry sits behind "Different code".
 *
 * Both show the terminal name as the terminal sent it, ask the person to
 * check the code against the terminal, and say the terminal gets this
 * account's access.
 */
import type { ReactNode } from 'react';
import { Button, Input, TextField } from '../../ui/primitives';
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
  /** B only: leave the prefilled code for manual entry. */
  onDifferentCode?: () => void;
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

/** Direction A: the consent card, code first, then a confirm step. */
export function DeviceApproveA({ state, pending = null, error = null, onCodeChange = noop, onContinue = noop, onDecide = noop, onSignIn = noop }: DeviceApproveProps) {
  switch (state.step) {
    case 'enter':
      return (
        <>
          <h1 className={styles.title}>Connect a terminal</h1>
          <form className={styles.form} onSubmit={(e) => { e.preventDefault(); onContinue(); }}>
            <TextField
              label="Code"
              className={styles.codeInput}
              value={state.code}
              onChange={(e) => onCodeChange(e.target.value)}
              placeholder="XXXX-XXXX"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              error={state.error ?? undefined}
            />
            <Button type="submit" loading={pending === 'continue'} disabled={!state.code.trim()}>Continue</Button>
          </form>
        </>
      );
    case 'confirm':
      return (
        <>
          <h1 className={styles.title}>Approve this terminal?</h1>
          <Facts
            rows={[
              { label: 'App', value: state.request.clientName },
              { label: 'Terminal', sub: 'Name it sent', value: state.request.terminalName },
              { label: 'Code', value: <span className={styles.mono}>{state.request.userCode}</span> },
              { label: 'Signs in as', value: state.account },
              { label: 'Access', value: 'Same as yours' },
            ]}
          />
          <p className={styles.note}>Check this code matches the one in your terminal.</p>
          <ErrorLine error={error} />
          <Decide pending={pending} onDecide={onDecide} />
        </>
      );
    case 'approved':
      return (
        <>
          <h1 className={styles.title}>Terminal approved</h1>
          <Facts rows={[{ label: 'Terminal', value: state.terminalName }]} />
          <p className={styles.note}>Go back to the terminal.</p>
        </>
      );
    case 'denied':
      return (
        <>
          <h1 className={styles.title}>Denied</h1>
          <Facts rows={[{ label: 'Terminal', value: state.terminalName }]} />
        </>
      );
    case 'expired':
      return (
        <>
          <h1 className={styles.title}>Code expired</h1>
          <Facts rows={[{ label: 'Code', value: <span className={styles.mono}>{state.code}</span> }]} />
          <p className={styles.note}>Run <code className={styles.mono}>tagave login</code> again.</p>
        </>
      );
    case 'signed-out':
      return (
        <>
          <h1 className={styles.title}>Sign in to approve</h1>
          {state.code && <Facts rows={[{ label: 'Code', value: <span className={styles.mono}>{state.code}</span> }]} />}
          <div className={styles.actions}>
            <Button onClick={onSignIn}>Sign in</Button>
          </div>
        </>
      );
  }
}

/** Direction B: one step; the code is the large line, entry behind "Different code". */
export function DeviceApproveB({ state, pending = null, error = null, onCodeChange = noop, onContinue = noop, onDecide = noop, onSignIn = noop, onDifferentCode = noop }: DeviceApproveProps) {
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
          <div className={styles.centre}>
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
