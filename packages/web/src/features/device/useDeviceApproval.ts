/**
 * The /device flow: claim the code for the signed-in person
 * (GET /api/auth/device?user_code=), then approve or deny it
 * (POST /api/auth/device/approve|deny, { userCode }). Approving needs a fresh
 * step-up: the server answers 403 "Step-up required" and useStepUpAction
 * asks the person to confirm it is them, then sends the approval again.
 *
 * The flow is a small store (createDeviceApproval) so it runs without a DOM
 * in tests; useDeviceApproval wires it to React and the step-up dialog.
 */
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useStepUpAction } from '../settings/users/useStepUpAction';
import type { DevicePending, DeviceStep } from './DeviceApprove';
import { displayUserCode, forgetDeviceCode, isUserCode, leaveDevicePage, normaliseUserCode, showDeviceCode } from './deviceCode';

/** GET /api/auth/device: client_id, client_name and account (whose sign-in claimed it) only for the person who claimed the code. */
export interface DeviceClaim {
  user_code: string;
  status: 'pending' | 'approved' | 'denied';
  client_id?: string;
  client_name?: string | null;
  account?: string;
}

export interface DeviceApi {
  claim: (userCode: string) => Promise<DeviceClaim>;
  decide: (userCode: string, decision: 'approve' | 'deny') => Promise<unknown>;
}

/** useStepUpAction's run. */
export type StepUpRun = <T>(action: string, fn: () => Promise<T>, signal?: AbortSignal) => Promise<T | undefined>;

/** A failed /api/auth answer: Better Auth's { error, error_description } or tagave's problem details, with the status. */
export interface DeviceApiError {
  status: number;
  title?: string;
  detail?: string;
  error?: string;
  error_description?: string;
  message?: string;
  /** A 429's wait, when the answer says. */
  retryAfterS?: number;
}

async function authRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api/auth${path}`, { ...init, credentials: 'include' });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = text ? JSON.parse(text) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    // tagave's own limit, or Better Auth's
    const wait = Number(res.headers.get('retry-after') ?? res.headers.get('x-retry-after'));
    throw { ...body, status: res.status, ...(wait > 0 ? { retryAfterS: wait } : {}) } as DeviceApiError;
  }
  return body as T;
}

export const deviceApi: DeviceApi = {
  claim: (userCode) => authRequest<DeviceClaim>(`/device?user_code=${encodeURIComponent(userCode)}`),
  decide: (userCode, decision) =>
    authRequest(`/device/${decision}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userCode }),
    }),
};

/** The client a code was asked for, by its id. */
const CLIENT_NAMES: Record<string, string> = { 'tagave-cli': 'tagave CLI' };

// Every line the page shows is one of these: never the server's or a library's own text.
const GENERIC = 'That did not work. Try again.';
const NO_SUCH_CODE = 'No such code.';
const SOMEONE_ELSE = 'This code belongs to another person.';
const ALREADY_ANSWERED = 'This code was already answered.';
const IN_A_BROWSER = 'Approve a sign-in on tagave in a browser.';

function tooMany(waitS: number | undefined): string {
  if (!waitS) return 'Too many tries. Try again later.';
  const [n, unit] = waitS < 60 ? [Math.ceil(waitS), 'second'] : [Math.ceil(waitS / 60), 'minute'];
  return `Too many tries. Wait ${n} ${unit}${n === 1 ? '' : 's'} and try again.`;
}

function asError(err: unknown): DeviceApiError | null {
  return err && typeof err === 'object' && typeof (err as { status?: unknown }).status === 'number' ? (err as DeviceApiError) : null;
}

function isExpired(err: unknown): boolean {
  return asError(err)?.error === 'expired_token';
}

function isUnknownCode(err: unknown): boolean {
  const e = asError(err);
  return e?.status === 400 && e.error === 'invalid_request' && /invalid user code/i.test(e.error_description ?? '');
}

function isSignedOut(err: unknown): boolean {
  return asError(err)?.status === 401;
}

/** A fixed line for a failed request, chosen by status and error code. */
export function deviceErrorLine(err: unknown): string {
  const e = asError(err);
  if (!e) return GENERIC;
  if (e.status === 429) return tooMany(e.retryAfterS);
  if (e.status === 403 && e.error === 'access_denied') return SOMEONE_ELSE;
  // the API's guard: a terminal's session never approves a terminal
  if (e.status === 403 && e.detail === IN_A_BROWSER) return IN_A_BROWSER;
  if (e.status === 400 && e.error === 'invalid_request' && /already processed/i.test(e.error_description ?? '')) return ALREADY_ANSWERED;
  return GENERIC;
}

export interface DeviceApprovalState {
  step: DeviceStep;
  pending: DevicePending;
  error: string | null;
}

export interface DeviceApproval {
  getState: () => DeviceApprovalState;
  subscribe: (listener: () => void) => () => void;
  /** The code from the link (or none): claim it, else ask for one. */
  start: (code: string | undefined) => Promise<void>;
  setCode: (code: string) => void;
  /** Continue on the entry form. */
  submit: () => Promise<void>;
  decide: (decision: 'approve' | 'deny') => Promise<void>;
  differentCode: () => void;
}

export function createDeviceApproval(deps: {
  api: DeviceApi;
  run: StepUpRun;
  framed: boolean;
}): DeviceApproval {
  let state: DeviceApprovalState = { step: { step: 'enter', code: '' }, pending: null, error: null };
  const listeners = new Set<() => void>();
  const set = (next: Partial<DeviceApprovalState>) => {
    state = { ...state, ...next };
    for (const l of listeners) l();
  };
  // the code being decided on (normalised) and the terminal's name
  let current: { code: string; terminalName: string } | null = null;

  // a new link, code or "Different code": answers still on their way for the last one no longer count,
  // and its step-up dialog closes
  let turn = 0;
  let dialog: AbortController | null = null;
  const nextTurn = () => {
    dialog?.abort();
    dialog = null;
    return ++turn;
  };

  const claim = async (input: string) => {
    const mine = nextTurn();
    const code = normaliseUserCode(input);
    if (!isUserCode(code)) {
      set({ step: { step: 'enter', code: input, error: NO_SUCH_CODE }, pending: null, error: null });
      return;
    }
    if (deps.framed) return;
    set({ pending: 'continue', error: null });
    try {
      const res = await deps.api.claim(code);
      if (mine !== turn) return;
      if (res.client_id === undefined) {
        // Better Auth names the client only to the person who claimed the code
        set({ step: { step: 'enter', code: displayUserCode(code), error: SOMEONE_ELSE }, pending: null });
        return;
      }
      if (!res.account) {
        set({ step: { step: 'enter', code: displayUserCode(code), error: GENERIC }, pending: null });
        return;
      }
      const terminalName = res.client_name?.trim() || CLIENT_NAMES[res.client_id] || res.client_id;
      current = { code, terminalName };
      if (res.status === 'approved' || res.status === 'denied') {
        set({ step: { step: res.status, terminalName }, pending: null });
        return;
      }
      set({
        step: {
          step: 'confirm',
          account: res.account,
          request: { userCode: displayUserCode(code), clientName: CLIENT_NAMES[res.client_id] ?? res.client_id, terminalName },
        },
        pending: null,
      });
    } catch (err) {
      if (mine !== turn) return;
      if (isExpired(err)) {
        set({ step: { step: 'expired', code: displayUserCode(code) }, pending: null });
      } else if (isUnknownCode(err)) {
        set({ step: { step: 'enter', code: displayUserCode(code), error: NO_SUCH_CODE }, pending: null });
      } else if (isSignedOut(err)) {
        set({ step: { step: 'signed-out', code: displayUserCode(code) }, pending: null });
      } else {
        set({ step: { step: 'enter', code: displayUserCode(code), error: deviceErrorLine(err) }, pending: null });
      }
    }
  };

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start: async (code) => {
      current = null;
      nextTurn();
      if (!deps.framed) showDeviceCode(undefined);
      // back on /device signed in: the code is in the address now, so the
      // remembered one has done its job (a later sign-in or load of Home stays put)
      if (!deps.framed) forgetDeviceCode();
      if (code === undefined || code.trim() === '') {
        set({ step: { step: 'enter', code: '' }, pending: null, error: null });
        return;
      }
      await claim(code);
    },
    setCode: (code) => {
      if (state.step.step === 'enter') set({ step: { step: 'enter', code } });
    },
    submit: async () => {
      if (state.step.step !== 'enter' || state.pending) return;
      if (!deps.framed && isUserCode(state.step.code)) showDeviceCode(normaliseUserCode(state.step.code));
      await claim(state.step.code);
    },
    decide: async (decision) => {
      if (deps.framed || !current || state.step.step !== 'confirm' || state.pending) return;
      const { code, terminalName } = current;
      const mine = turn;
      set({ pending: decision, error: null });
      try {
        const send = async () => (mine === turn ? deps.api.decide(code, decision) : undefined);
        dialog = new AbortController();
        // the dialog names the code, never the terminal's self-chosen name
        const done = decision === 'approve' ? await deps.run(`Approve terminal ${displayUserCode(code)}`, send, dialog.signal) : await send();
        if (mine !== turn) return;
        if (done === undefined && decision === 'approve') {
          // the step-up dialog was closed: nothing was sent
          set({ pending: null });
          return;
        }
        forgetDeviceCode();
        set({ step: { step: decision === 'approve' ? 'approved' : 'denied', terminalName }, pending: null });
      } catch (err) {
        if (mine !== turn) return;
        if (isExpired(err)) {
          set({ step: { step: 'expired', code: displayUserCode(code) }, pending: null });
        } else if (isSignedOut(err)) {
          set({ step: { step: 'signed-out', code: displayUserCode(code) }, pending: null });
        } else {
          set({ pending: null, error: deviceErrorLine(err) });
        }
      }
    },
    differentCode: () => {
      current = null;
      nextTurn();
      if (!deps.framed) showDeviceCode(null);
      set({ step: { step: 'enter', code: '' }, pending: null, error: null });
    },
  };
}

/**
 * The flow for the page: claims `code` once a person is signed in (never
 * inside a frame), and renders the step-up dialog when approving asks for it.
 */
export function useDeviceApproval({ code, signedIn, framed }: { code: string | undefined; signedIn: boolean; framed: boolean }): {
  state: DeviceApprovalState;
  flow: DeviceApproval;
  dialog: ReactNode;
} {
  const { run, dialog } = useStepUpAction();
  const [flow] = useState(() => createDeviceApproval({ api: deviceApi, run, framed }));
  const state = useSyncExternalStore(flow.subscribe, flow.getState, flow.getState);
  useEffect(() => {
    if (signedIn && !framed) void flow.start(code);
  }, [flow, code, signedIn, framed]);
  // only when the page closes: App's redirect to /login still reads the code it was on
  useEffect(() => leaveDevicePage, []);
  return { state, flow, dialog };
}
