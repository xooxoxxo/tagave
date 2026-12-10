/**
 * Settings › Remote access (the owner's): a Cloudflare Tunnel, turned on and
 * off by the updater as a run.
 *
 * Off: "In Cloudflare" (1 Create the tunnel, 2 Add the route, with Copy for
 * the Service URL) and "In tagave" (3 the address, the token, the player's
 * port), what changes, and Turn on after a step-up. On: the connection, the
 * address and the token's date, with Replace token, Change address and Turn
 * off (asks for the address to go back to). While a run runs: its steps;
 * once the session ends at the switch, where to sign in next; while a
 * turn-off waits for a sign-in at the return address, how long is left
 * (at the return address the page confirms by itself). Without a usable
 * updater: the Cloudflare steps and the install-tagave.sh commands.
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  TUNNEL_ADDRESS_RE, isLoopbackBind, normalizeTunnelAddress, tunnelDisableSchema, tunnelEnableSchema,
  type TunnelRun, type TunnelView,
} from '@tagave/shared';
import {
  Badge, Banner, Button, ConfirmDialog, SegmentedControl, SettingsGroup, SettingsRow, TextField, buttonClassName, sentence, type BadgeTone,
} from '../../ui/primitives';
import { buttonLabelClassName } from '../../ui/primitives/Button';
import { NotAvailable } from '../../ui/primitives/NotAvailable';
import { shortDate } from '../../lib/format/time';
import { copyText } from '../albums/detail/AlbumFolders';
import { RunLog, StepList, clock, useNow } from './InAppUpdate';
import { useStepUpAction } from './users/useStepUpAction';
import {
  originOf, playerLocalDefault, remoteAccessAt, signInAgain, signedOutAddress, useLastConfirmBy, tunnelBody, tunnelError, confirmAt,
  useAutoConfirm, useSessionBack, useTunnel, useTunnelAction, type TunnelActionInput,
} from './useTunnel';
import runStyles from './InAppUpdate.module.css';
import styles from './SettingsRemoteAccessPage.module.css';

const SERVICE_URL = 'http://app:3000';
const EXAMPLE = 'https://music.example.com';
const DISMISSED_KEY = 'tagave-tunnel-run-dismissed';

export const enableCommand = (address: string) => `./install-tagave.sh enable-tunnel --public-url ${address}`;
export const DISABLE_COMMAND = './install-tagave.sh disable-tunnel';

const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;
const isHttp = (origin: string) => origin.startsWith('http:');

function hostOf(raw: string): string | null {
  try {
    return new URL(raw).hostname;
  } catch {
    return null;
  }
}

/** The address as the api will take it, or null while it is not one. */
function validAddress(raw: string): string | null {
  const a = normalizeTunnelAddress(raw);
  return TUNNEL_ADDRESS_RE.test(a) ? a : null;
}

/** The route's host name, whole: where its domain starts depends on the zone ("example.co.uk"). Null until it is an address. */
export function routeHost(raw: string): string | null {
  const address = validAddress(raw);
  return address ? hostOf(address) : null;
}

/** One line of the Changes list: its words, then a value in mono, then more words. */
export interface ChangeLine { key: string; before: string; value?: string; after?: string }

/** Where the player's port will be published: `choice` is Turn on's; null leaves it as it is. */
function playerPort(playerBind: string | null | undefined, choice: boolean | null): string {
  const bind = (playerBind ?? '').trim();
  const local = isLoopbackBind(bind);
  const changes = choice !== null && choice !== local;
  const open = ['', '0.0.0.0', '::', '[::]'].includes(bind) || changes;
  const where = (choice ?? local) ? 'this computer only' : open ? 'your whole network' : bind;
  return `Player port: ${where}${changes ? '' : ' (no change)'}`;
}

/** What Turn on changes and whom it touches (R8), for this address from this page; `playerLocalOnly` null: the player's port stays. */
export function tunnelChanges({ view, address, origin, newToken, playerLocalOnly }: { view: TunnelView; address: string; origin: string; newToken: boolean; playerLocalOnly: boolean | null }): ChangeLine[] {
  const lines: ChangeLine[] = [];
  const http = isHttp(origin);
  const current = view.publicUrl ?? origin;
  const moved = originOf(address) !== originOf(current);
  // passkeys belong to the host name, so a new scheme or port keeps them
  const newHost = hostOf(address) !== hostOf(current);
  if (moved) lines.push({ key: 'address', before: "tagave's address: ", value: address });
  if (http) lines.push({ key: 'sign-in', before: 'Sign-in at ', value: origin, after: ': ends' });
  if (newHost) lines.push({ key: 'passkeys', before: 'Passkeys: add again at the new address' });
  if (newHost && view.passkeyOnlyPeople > 0) lines.push({ key: 'passkey-only', before: `${people(view.passkeyOnlyPeople)} ${view.passkeyOnlyPeople === 1 ? 'signs' : 'sign'} in with passkeys only` });
  if (moved && view.oidcOnlyPeople > 0) lines.push({ key: 'oidc-only', before: `${people(view.oidcOnlyPeople)} ${view.oidcOnlyPeople === 1 ? 'signs' : 'sign'} in through the login service only` });
  if (view.oidc && moved) lines.push({ key: 'oidc', before: 'Login service redirect URI: ', value: `${address}/api/auth/callback/oidc` });
  if (view.phonePeople > 0) lines.push({ key: 'phone', before: `Phone apps: ${people(view.phonePeople)} can sign in at `, value: address });
  if (view.openJoining) lines.push({ key: 'joining', before: view.joinGroup ? `Login service: people in ${view.joinGroup} can join` : 'Login service: anyone it lets in joins' });
  if (view.playerOn) lines.push({ key: 'player-port', before: playerPort(view.playerBind, playerLocalOnly) });
  if (http && newToken) lines.push({ key: 'token', before: 'Tunnel token: sent over http on your network' });
  return lines;
}

/* ---------- the form ---------- */

const OFF_ON = [{ value: 'off' as const, label: 'Off' }, { value: 'on' as const, label: 'On' }];

/** A choice on this page: its label, then Off | On (Settings' one control shape, never a checkbox). */
export function OffOn({ label, on, onChange }: { label: string; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <div className={styles.choice}>
      <span className={styles.choiceLabel} aria-hidden="true">{label}</span>
      <SegmentedControl size="sm" label={label} value={on ? 'on' : 'off'} onChange={(v) => onChange(v === 'on')} options={OFF_ON} />
    </div>
  );
}

export interface FormState { address: string; token: string; playerLocalOnly: boolean }
export type FormMode = 'new' | 'token' | 'address';
export type FieldErrors = Partial<Record<'publicUrl' | 'token', string>>;

/**
 * Turn on: the action to send (null when a field is not right, with why
 * under it), and the form after it: the token field is empty either way.
 * Replace token keeps the address; Change address keeps the saved token;
 * both keep the player's port as it is.
 */
export function submitForm(form: FormState, view: TunnelView, mode: FormMode): { input: TunnelActionInput | null; errors: FieldErrors; next: FormState } {
  const next = { ...form, token: '' };
  const publicUrl = mode === 'token' ? view.publicUrl ?? '' : form.address;
  const token = mode === 'address' ? '' : form.token;
  // new: the owner's choice (or the default when the player is off); Replace token, Change address send none
  const choice = mode === 'new' ? { playerLocalOnly: view.playerOn ? form.playerLocalOnly : playerLocalDefault(view.playerBind) } : {};
  const input: TunnelActionInput = { action: 'enable', publicUrl, ...(token.trim() ? { token } : {}), ...choice };
  const errors: FieldErrors = {};
  const parsed = tunnelEnableSchema.safeParse(tunnelBody(input));
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const f = issue.path[0];
      if ((f === 'publicUrl' || f === 'token') && !errors[f]) errors[f] = issue.message;
    }
  }
  const needsToken = mode === 'token' || (mode === 'new' && !view.tokenSavedAt);
  if (needsToken && !token.trim()) errors.token = 'Paste the tunnel token or the install command from Cloudflare';
  return Object.keys(errors).length ? { input: null, errors, next } : { input, errors, next };
}

function CopyValue({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return (
    <Button
      size="sm"
      variant="secondary"
      onClick={() => {
        void copyText(text).then((ok) => {
          if (!ok) return;
          setCopied(true);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? 'Copied' : label}
    </Button>
  );
}

function CommandLine({ command }: { command: string }) {
  return (
    <div className={styles.command}>
      <code>{command}</code>
      <CopyValue text={command} />
    </div>
  );
}

function Changes({ lines }: { lines: ChangeLine[] }) {
  if (lines.length === 0) return null;
  return (
    <div className={styles.changes}>
      <p className={styles.kicker}>Changes</p>
      <ul className={styles.changeList}>
        {lines.map((l) => (
          <li key={l.key}>{l.before}{l.value && <span className={styles.mono}>{l.value}</span>}{l.after}</li>
        ))}
      </ul>
    </div>
  );
}

/** Step 1 and 2, in the Cloudflare dashboard. */
export function CloudflareGuide({ address }: { address: string }) {
  const host = routeHost(address);
  return (
    <SettingsGroup title="In Cloudflare">
      <ol className={styles.steps}>
        <li className={styles.step}>
          <span className={styles.num} aria-hidden="true">1</span>
          <div className={styles.stepBody}>
            <p className={styles.stepTitle}>Create the tunnel</p>
            <p className={styles.stepText}>Networking › Tunnels › Create a tunnel. Copy only the token at the end of the install command; don't run the command.</p>
          </div>
        </li>
        <li className={styles.step}>
          <span className={styles.num} aria-hidden="true">2</span>
          <div className={styles.stepBody}>
            <p className={styles.stepTitle}>Add the route</p>
            <p className={styles.stepText}>Back in Networking › Tunnels, click the tunnel's name, then its Routes tab › Add route › Published application. Not Networking › Routes.</p>
            <dl className={styles.route}>
              {host && <><dt>Subdomain + Domain</dt><dd className={styles.mono}>{host}</dd></>}
              <dt>Path</dt><dd className={styles.quiet}>empty</dd>
              <dt>Service URL</dt>
              <dd className={styles.copyRow}><code className={styles.code}>{SERVICE_URL}</code><CopyValue text={SERVICE_URL} /></dd>
            </dl>
          </div>
        </li>
      </ol>
    </SettingsGroup>
  );
}

interface TunnelFormProps {
  view: TunnelView;
  origin: string;
  mode: FormMode;
  initial?: Partial<FormState> | undefined;
  errors?: FieldErrors | undefined;
  refusal?: string | null | undefined;
  pending?: boolean | undefined;
  onEnable: (input: TunnelActionInput) => void;
  onCancel?: (() => void) | undefined;
  /** The address, held by the page when the Cloudflare guide reads it as it is typed. */
  address?: string | undefined;
  onAddress?: ((address: string) => void) | undefined;
}

/** Step 3, or one field of it (Replace token, Change address), what changes, and Turn on. */
function TunnelForm({ view, origin, mode, initial, errors = {}, refusal = null, pending = false, onEnable, onCancel, address: held, onAddress }: TunnelFormProps) {
  const [form, setForm] = useState<FormState>(() => ({
    address: initial?.address ?? '',
    token: initial?.token ?? '',
    playerLocalOnly: initial?.playerLocalOnly ?? playerLocalDefault(view.playerBind),
  }));
  const [local, setLocal] = useState<FieldErrors>({});
  const tokenRef = useRef<HTMLInputElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // Replace token, Change address: the field they open takes the focus
    if (mode === 'token') tokenRef.current?.focus();
    if (mode === 'address') addressRef.current?.focus();
    // the token leaves nothing behind when the form goes away
    const input = tokenRef.current;
    return () => { if (input) input.value = ''; };
  }, [mode]);

  const typed = held ?? form.address;
  const setAddress = onAddress ?? ((a: string) => setForm((f) => ({ ...f, address: a })));
  const shown = { ...errors, ...local };
  const address = mode === 'token' ? view.publicUrl ?? '' : validAddress(typed);
  const lines = address ? tunnelChanges({ view, address, origin, newToken: mode !== 'address' && form.token.trim() !== '', playerLocalOnly: mode === 'new' ? form.playerLocalOnly : null }) : [];

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const out = submitForm({ ...form, address: typed }, view, mode);
    setForm(out.next);
    setLocal(out.errors);
    if (out.input) onEnable(out.input);
  };

  return (
    <form className={styles.form} onSubmit={submit} noValidate>
      {mode !== 'token' && (
        <TextField
          ref={addressRef}
          label="Address"
          type="url"
          inputMode="url"
          autoCapitalize="off"
          spellCheck={false}
          placeholder={EXAMPLE}
          value={typed}
          error={shown.publicUrl}
          onChange={(e) => setAddress(e.target.value)}
        />
      )}
      {mode !== 'address' && (
        <TextField
          ref={tokenRef}
          label="Tunnel token"
          type="password"
          autoComplete="new-password"
          autoCapitalize="off"
          spellCheck={false}
          value={form.token}
          error={shown.token}
          onChange={(e) => setForm((f) => ({ ...f, token: e.target.value }))}
        />
      )}
      {mode === 'new' && view.playerOn && (
        <OffOn label="Player port on this computer only" on={form.playerLocalOnly} onChange={(on) => setForm((f) => ({ ...f, playerLocalOnly: on }))} />
      )}
      <Changes lines={lines} />
      <div className={styles.actions}>
        <Button type="submit" className={styles.primary} loading={pending}>Turn on</Button>
        {onCancel && <Button variant="quiet" onClick={onCancel} disabled={pending}>Cancel</Button>}
        {refusal && <p className={styles.error} role="alert">{refusal}</p>}
      </div>
      {isHttp(origin) && mode === 'new' && address && <CommandLine command={enableCommand(address)} />}
    </form>
  );
}

/* ---------- on ---------- */

const CONNECTION: Record<TunnelView['connection'], { label: string; tone: BadgeTone }> = {
  connected: { label: 'Connected', tone: 'success' },
  not_connected: { label: 'Not connected', tone: 'warning' },
  off: { label: 'Tunnel off', tone: 'neutral' },
};

/** On with no check to ask (a turn-off clears its address at the switch, while cloudflared still runs): on, and nothing about the connection. */
const connectionOf = (view: TunnelView): { label: string; tone: BadgeTone } =>
  view.on && view.connection === 'off' ? { label: 'Tunnel on', tone: 'neutral' } : CONNECTION[view.on ? view.connection : 'off'];

function Connection({ view }: { view: TunnelView }) {
  const c = connectionOf(view);
  return (
    <span className={styles.connection}>
      <Badge dot tone={c.tone}>{c.label}</Badge>
      {view.connectionDetail && <span className={styles.quiet}>{view.connectionDetail}</span>}
    </span>
  );
}

/** The status under the title: the dot and the state, then the address. */
function StatusLine({ view, origin }: { view: TunnelView; origin: string }) {
  const c = connectionOf(view);
  return (
    <p className={styles.status}>
      <Badge dot tone={c.tone}>{c.label}</Badge>
      <span className={styles.statusAddress}>{view.publicUrl ?? origin}</span>
    </p>
  );
}

/* ---------- turning off ---------- */

export interface TurnOffValue { address: string; deleteToken: boolean }

/** Turn off's fields start at the address from before the tunnel (empty when the installer turned it on), the token kept. */
export function turnOffInitial(view: TunnelView): TurnOffValue {
  return { address: view.preTunnelUrl ?? '', deleteToken: false };
}

/** Turn off's choices: the address after (required) and Delete the saved token. */
export function TurnOffFields({ value, error, onChange }: { value: TurnOffValue; error: string | null; onChange: (v: TurnOffValue) => void }) {
  return (
    <div className={styles.form}>
      <TextField
        label="Address after"
        type="url"
        inputMode="url"
        autoCapitalize="off"
        spellCheck={false}
        required
        placeholder="http://192.168.1.10:3100"
        value={value.address}
        error={error ?? undefined}
        onChange={(e) => onChange({ ...value, address: e.target.value })}
      />
      <OffOn label="Delete the saved token" on={value.deleteToken} onChange={(on) => onChange({ ...value, deleteToken: on })} />
    </div>
  );
}

/** The check before a turn-off is sent: the address error, or null. */
export function turnOffError(value: TurnOffValue): string | null {
  const parsed = tunnelDisableSchema.safeParse({ publicUrl: value.address, deleteToken: value.deleteToken });
  return parsed.success ? null : parsed.error.issues[0]?.message ?? 'Not valid';
}

/** After a refused Turn off: the dialog again with what was typed when the api names the address, else the reason beside Turn off. */
export function turnOffAfter(value: TurnOffValue, refused: ReturnType<typeof tunnelError>): { open: TurnOffValue | null; error: string | null; refusal: string | null } {
  return refused.field === 'publicUrl' ? { open: value, error: refused.text, refusal: null } : { open: null, error: null, refusal: refused.text };
}

export function TurnOffDialog({ initial, error: refused = null, onResult }: { initial: TurnOffValue; error?: string | null; onResult: (v: TurnOffValue | null) => void }) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string | null>(refused);
  return (
    <ConfirmDialog
      title="Turn off the tunnel?"
      message={<TurnOffFields value={value} error={error} onChange={(v) => { setValue(v); setError(null); }} />}
      confirmLabel="Turn off"
      tone="danger"
      onResult={(ok) => {
        if (!ok) return onResult(null);
        const err = turnOffError(value);
        if (err) return setError(err);
        onResult(value);
      }}
    />
  );
}

/* ---------- a run ---------- */

/** A reason as a sentence; one that starts with an address keeps the address as it is ("https://…", never "Https://…"). */
export function reasonText(reason: string | null | undefined): string {
  const r = (reason ?? '').trim();
  if (!/^https?:\/\//.test(r)) return sentence(r);
  return /[.!?]$/.test(r) ? r : `${r}.`;
}

function runHead(run: TunnelRun): { tone: 'info' | 'ok' | 'warn' | 'error'; title: string; body?: string } {
  const on = run.action === 'enable';
  const current = run.steps.find((s) => s.status === 'running');
  switch (run.status) {
    case 'running': return { tone: 'info', title: on ? 'Turning on the tunnel' : 'Turning off the tunnel', body: current ? current.label : 'Starting' };
    case 'succeeded': return { tone: 'ok', title: on ? 'Tunnel on' : 'Tunnel off', ...(run.reason ? { body: reasonText(run.reason) } : {}) };
    // the reason says what stayed changed when not everything is as it was
    case 'rolled_back': return { tone: 'warn', title: `Turning ${on ? 'on' : 'off'} the tunnel failed${run.leftChanged ? '' : '; everything is as it was'}`, body: reasonText(run.reason) };
    case 'rollback_failed': return { tone: 'error', title: `Turning ${on ? 'on' : 'off'} the tunnel failed, and so did the roll back`, body: reasonText(run.reason) };
    default: return { tone: 'warn', title: `The tunnel was not turned ${on ? 'on' : 'off'}`, body: reasonText(run.reason) };
  }
}

/** Settings › Remote access at another address, labelled with the address, as a secondary button (a new origin: not the router's). */
function AddressLink({ address }: { address: string }) {
  return <a className={buttonClassName({ variant: 'secondary', className: styles.addressLink })} href={remoteAccessAt(address)}><span className={buttonLabelClassName}>{address}</span></a>;
}

export function TunnelRunView({ run, origin, now, signedOut = null, confirmBy = null, confirmError = null, onSignInAgain, onDismiss }: {
  run: TunnelRun;
  origin: string;
  now: number;
  signedOut?: string | null;
  /** The last sign-in deadline seen for this run (polls stop once the session ends). */
  confirmBy?: string | null;
  confirmError?: string | null;
  /** The session here is older than the switch: Sign in again. */
  onSignInAgain?: (() => void) | undefined;
  onDismiss: () => void;
}) {
  const running = run.status === 'running';
  const head = runHead(run);
  const end = run.finishedAt ? Date.parse(run.finishedAt) : now;
  const at = confirmAt({ run } as TunnelView, origin);
  const deadline = run.confirmBy ?? confirmBy;
  const left = deadline ? clock(Math.max(0, Date.parse(deadline) - now)) : null;
  // R3: turning off, the session at the tunnel address ends at the switch; the run waits for a sign-in at the return address
  const returnSignIn = signedOut && run.action === 'disable' ? signedOut : at === 'tunnel' ? run.publicUrl : null;
  return (
    <div className={`${runStyles.run} ${styles.run}`}>
      <div className={`${runStyles.runHead} ${runStyles[`tone-${head.tone}`] ?? ''}`}>
        <div aria-live="polite">
          <p className={runStyles.runTitle}>{head.title}</p>
          {/* the sign-in below says what the run waits for */}
          {head.body && !signedOut && at !== 'tunnel' && <p className={runStyles.runBody}>{head.body}</p>}
        </div>
        <span className={runStyles.elapsed} title="Elapsed">{clock(end - Date.parse(run.startedAt))}</span>
      </div>
      <StepList run={run} {...(running ? { now } : {})} />
      <RunLog log={run.log} />
      {returnSignIn ? (
        <div className={styles.next}>
          <p className={styles.nextText} role="status">{`Sign in at ${returnSignIn} within 10 minutes`}</p>
          <div className={styles.nextRow}>
            <AddressLink address={returnSignIn} />
            {left && <span className={styles.left}>{`${left} left`}</span>}
          </div>
        </div>
      ) : signedOut && (
        <div className={styles.next}>
          <p className={styles.nextText} role="status">Next: sign in at</p>
          <AddressLink address={signedOut} />
        </div>
      )}
      {confirmError && (onSignInAgain ? (
        <div className={styles.next}>
          <p className={styles.nextText} role="alert">{confirmError}</p>
          <div className={styles.nextRow}>
            <Button variant="secondary" onClick={onSignInAgain}>Sign in again</Button>
            {left && <span className={styles.left}>{`${left} left`}</span>}
          </div>
        </div>
      ) : <p className={styles.error} role="alert">{confirmError}</p>)}
      {!running && (
        <div className={runStyles.row}>
          <Button size="sm" variant="secondary" onClick={onDismiss}>Done</Button>
        </div>
      )}
    </div>
  );
}

/* ---------- the page ---------- */

function Commands({ address }: { address: string }) {
  return (
    <SettingsGroup title="In the install folder">
      <div className={styles.commands}>
        <CommandLine command={enableCommand(address)} />
        <CommandLine command={DISABLE_COMMAND} />
      </div>
    </SettingsGroup>
  );
}

export interface RemoteAccessViewProps {
  view: TunnelView;
  /** This page's origin (window.location.origin). */
  origin: string;
  /** The clock (ms): the run's elapsed time and the sign-in time left. */
  now: number;
  /** The address to sign in at after the session ended at the switch. */
  signedOut?: string | null;
  /** The last sign-in deadline seen for the run (kept once polls stop). */
  confirmBy?: string | null;
  /** The run Done was pressed on. */
  dismissed?: string | null;
  /** On: the field Replace token or Change address opened. */
  editing?: 'token' | 'address' | null;
  /** The form's first values (stories, tests). */
  initial?: Partial<FormState>;
  errors?: FieldErrors;
  /** Why Turn on or Turn off was refused, beside it. */
  refusal?: string | null;
  pending?: boolean;
  confirmError?: string | null;
  onSignInAgain?: (() => void) | undefined;
  onEnable: (input: TunnelActionInput) => void;
  onEdit?: (field: 'token' | 'address' | null) => void;
  onTurnOff: () => void;
  onDismiss: (runId: string) => void;
}

/** Off: the guide, and step 3; the guide's route line follows the address as it is typed. */
function OffPage(p: RemoteAccessViewProps) {
  const [address, setAddress] = useState(p.initial?.address ?? '');
  return <>
    <CloudflareGuide address={address} />
    <SettingsGroup title="In tagave">
      <ol className={styles.steps} start={3}>
        <li className={styles.step}>
          <span className={styles.num} aria-hidden="true">3</span>
          <div className={styles.stepBody}>
            <p className={styles.stepTitle}>Paste the token and address</p>
            <TunnelForm
              view={p.view}
              origin={p.origin}
              mode="new"
              initial={p.initial}
              errors={p.errors}
              refusal={p.refusal}
              pending={p.pending}
              onEnable={p.onEnable}
              address={address}
              onAddress={setAddress}
            />
          </div>
        </li>
      </ol>
    </SettingsGroup>
  </>;
}

export function RemoteAccessView(p: RemoteAccessViewProps) {
  const { view, origin, now, signedOut = null, dismissed = null, editing = null, refusal = null, onEdit = () => undefined } = p;
  const run = view.run && view.run.id !== dismissed ? view.run : null;
  const running = run?.status === 'running';
  const runView = run && (
    <TunnelRunView run={run} origin={origin} now={now} signedOut={signedOut} confirmBy={p.confirmBy ?? null} confirmError={p.confirmError ?? null} onSignInAgain={p.onSignInAgain} onDismiss={() => p.onDismiss(run.id)} />
  );
  // the installer's command needs an address: the tunnel's when there is one, else the example; the guide shows only a real one
  const known = view.publicUrl && TUNNEL_ADDRESS_RE.test(view.publicUrl) ? view.publicUrl : '';
  const example = known || EXAMPLE;

  let body: ReactNode;
  if (view.updater === 'unreachable') {
    body = <>
      <Banner tone="danger">{reasonText(view.problem) || 'The updater does not answer.'}</Banner>
      <SettingsGroup title="Tunnel">
        <SettingsRow as="div" label="Tunnel" value={<Connection view={view} />} />
        {view.publicUrl && <SettingsRow as="div" label="Address" value={<span className={styles.mono}>{view.publicUrl}</span>} />}
        <SettingsRow as="div" label="Last run" value="Unknown" />
      </SettingsGroup>
    </>;
  } else if (view.updater !== true) {
    body = <>
      {view.updater === 'old' && <Banner tone="warning">Update tagave to set the tunnel here</Banner>}
      <CloudflareGuide address={known} />
      <Commands address={example} />
    </>;
  } else if (running || (signedOut && run)) {
    // signed out, the actions lead nowhere
    body = runView;
  } else if (view.on) {
    body = <>
      {runView}
      <SettingsGroup
        title="Tunnel"
        after={editing ? (
          <TunnelForm
            key={editing}
            view={view}
            origin={origin}
            mode={editing}
            initial={p.initial}
            errors={p.errors}
            refusal={refusal}
            pending={p.pending}
            onEnable={p.onEnable}
            onCancel={() => onEdit(null)}
          />
        ) : (
          <div className={styles.actions}>
            <Button variant="secondary" onClick={() => onEdit('token')}>Replace token</Button>
            <Button variant="secondary" onClick={() => onEdit('address')}>Change address</Button>
            <Button variant="quiet-danger" onClick={p.onTurnOff} loading={!!p.pending}>Turn off</Button>
            {refusal && <p className={styles.error} role="alert">{refusal}</p>}
          </div>
        )}
      >
        <SettingsRow as="div" label="Tunnel" value={<Connection view={view} />} />
        <SettingsRow as="div" label="Address" value={<span className={styles.mono}>{view.publicUrl}</span>} />
        <SettingsRow as="div" label="Token" value={view.tokenSavedAt ? `Saved ${shortDate(view.tokenSavedAt, { time: false })}` : 'None'} />
      </SettingsGroup>
    </>;
  } else {
    body = <>{runView}<OffPage {...p} /></>;
  }

  return (
    <div className={styles.page}>
      <StatusLine view={view} origin={origin} />
      {body}
    </div>
  );
}

function readDismissed(): string | null {
  try {
    return localStorage.getItem(DISMISSED_KEY);
  } catch {
    return null;
  }
}

function writeDismissed(id: string): void {
  try {
    localStorage.setItem(DISMISSED_KEY, id);
  } catch {
    /* private window: the run stays on screen */
  }
}

export function SettingsRemoteAccessPage() {
  const { data, error, isLoading, dataUpdatedAt } = useTunnel();
  useSessionBack(dataUpdatedAt);
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const signedOut = signedOutAddress(data, error, origin);
  const confirmBy = useLastConfirmBy(data?.run ?? null);
  const confirmError = useAutoConfirm(data, origin);
  const action = useTunnelAction();
  // the tunnel routes take a re-verification in this session, not a fresh sign-in (R5)
  const { run: stepUp, dialog } = useStepUpAction({ reprove: true });
  const [editing, setEditing] = useState<'token' | 'address' | null>(null);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [refusal, setRefusal] = useState<string | null>(null);
  const [turnOff, setTurnOff] = useState<TurnOffValue | null>(null);
  const [turnOffRefused, setTurnOffRefused] = useState<string | null>(null);
  // what Turn off was sent with, until it goes through
  const [turnOffTyped, setTurnOffTyped] = useState<TurnOffValue | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(() => readDismissed());
  const running = data?.run?.status === 'running';
  // the clock stops once signed out, but for a turn-off's time left at the return address
  const now = useNow(running && (!signedOut || data?.run?.action === 'disable'));

  if (isLoading) return <p className={styles.quiet}>Loading…</p>;
  if (!data) {
    if ((error as { status?: number } | null)?.status === 403) return <NotAvailable inline />;
    return <Banner tone="danger">Couldn’t load remote access.</Banner>;
  }

  const go = async (input: TunnelActionInput) => {
    setErrors({});
    setRefusal(null);
    try {
      const res = await stepUp(input.action === 'enable' ? 'Turn on the tunnel' : 'Turn off the tunnel', () => action.mutateAsync(input));
      if (res) {
        setEditing(null);
        setTurnOffTyped(null);
        writeDismissed('');
        setDismissed(null);
      }
    } catch (err) {
      const e = tunnelError(err);
      if (input.action === 'disable') {
        const after = turnOffAfter({ address: input.publicUrl, deleteToken: input.deleteToken }, e);
        setTurnOff(after.open);
        setTurnOffRefused(after.error);
        setRefusal(after.refusal);
      } else if (e.field) setErrors({ [e.field]: e.text });
      else setRefusal(e.text);
    }
  };

  return (
    <>
      <RemoteAccessView
        view={data}
        origin={origin}
        now={now}
        signedOut={signedOut}
        confirmBy={confirmBy}
        dismissed={dismissed}
        editing={editing}
        errors={errors}
        refusal={refusal}
        pending={action.isPending}
        confirmError={confirmError?.text ?? null}
        onSignInAgain={confirmError?.signInAgain ? () => void signInAgain() : undefined}
        onEnable={(input) => void go(input)}
        onEdit={(field) => { setEditing(field); setErrors({}); setRefusal(null); }}
        onTurnOff={() => { setRefusal(null); setTurnOffRefused(null); setTurnOff(turnOffTyped ?? turnOffInitial(data)); }}
        onDismiss={(id) => { writeDismissed(id); setDismissed(id); }}
      />
      {turnOff && (
        <TurnOffDialog
          initial={turnOff}
          error={turnOffRefused}
          onResult={(v) => {
            setTurnOff(null);
            if (!v) return;
            setTurnOffTyped(v);
            void go({ action: 'disable', publicUrl: v.address, deleteToken: v.deleteToken });
          }}
        />
      )}
      {dialog}
    </>
  );
}
