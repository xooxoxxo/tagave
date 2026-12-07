/** Settings › Remote access: the tunnel as GET /api/v1/tunnel answers it, for stories and tests. */
import type { TunnelRun, TunnelStepId, TunnelView } from '@tagave/shared';

export const HOME = 'http://192.168.1.10:3100';
export const PUBLIC = 'https://music.example.com';
export const STARTED = '2026-12-06T10:00:00Z';
/** The stories' and tests' clock: 1 min 20 s into a run. */
export const NOW = Date.parse('2026-12-06T10:01:20Z');

export const OFF_VIEW: TunnelView = {
  updater: true,
  on: false,
  publicUrl: HOME,
  preTunnelUrl: null,
  tokenSavedAt: null,
  playerBind: null,
  playerOn: true,
  run: null,
  connection: 'off',
  connectionDetail: null,
  passkeyOnlyPeople: 0,
  oidcOnlyPeople: 0,
  phonePeople: 0,
  openJoining: false,
  joinGroup: null,
  oidc: false,
  problem: null,
};

export const ON_VIEW: TunnelView = {
  ...OFF_VIEW,
  on: true,
  publicUrl: PUBLIC,
  preTunnelUrl: HOME,
  tokenSavedAt: '2026-12-05T18:20:00Z',
  playerBind: '127.0.0.1',
  connection: 'connected',
  connectionDetail: '4 connections to Cloudflare',
};

export const NOT_CONNECTED_VIEW: TunnelView = { ...ON_VIEW, connection: 'not_connected', connectionDetail: 'cloudflared /ready answers 503' };

const ENABLE_LABELS: Record<string, string> = {
  preflight: 'Check the address, the token and the image',
  token: 'Save the token',
  connect: 'Start cloudflared',
  reach: `Check ${PUBLIC} answers`,
  switch: "Switch tagave's address and restart",
  verify: 'Check the tunnel and the app',
  rollback: 'Roll back',
};

const DISABLE_LABELS: Record<string, string> = {
  preflight: 'Check the tunnel is on',
  switch: "Switch tagave's address and restart",
  confirm: `Sign in at ${HOME}`,
  stop: 'Stop cloudflared',
  rollback: 'Roll back',
};

const at = (s: number) => new Date(Date.parse(STARTED) + s * 1000).toISOString();

/**
 * A run with every step before `current` done and `current` running (or,
 * once the run ended, the run as it ended).
 */
export function tunnelRun(action: 'enable' | 'disable', current: TunnelStepId | null, status: TunnelRun['status'] = 'running', reason: string | null = null): TunnelRun {
  const labels = action === 'enable' ? ENABLE_LABELS : DISABLE_LABELS;
  const ids = Object.keys(labels) as TunnelStepId[];
  const upTo = current ? ids.indexOf(current) : ids.length - 1;
  const steps = ids.map((id, i) => {
    if (id === 'rollback') {
      const rolled = status === 'rolled_back' || status === 'rollback_failed';
      return { id, label: labels[id]!, status: rolled ? (status === 'rolled_back' ? 'done' as const : 'failed' as const) : 'pending' as const, startedAt: rolled ? at(70) : null, finishedAt: rolled ? at(78) : null };
    }
    if (i < upTo || (status === 'succeeded' && i <= upTo)) return { id, label: labels[id]!, status: 'done' as const, startedAt: at(i * 10), finishedAt: at(i * 10 + 8) };
    if (i === upTo) {
      const s = status === 'running' ? 'running' as const : status === 'succeeded' ? 'done' as const : 'failed' as const;
      return { id, label: labels[id]!, status: s, startedAt: at(i * 10), finishedAt: s === 'running' ? null : at(i * 10 + 8) };
    }
    return { id, label: labels[id]!, status: 'pending' as const, startedAt: null, finishedAt: null };
  });
  const done = steps.filter((s) => s.status === 'done' && s.id !== 'rollback');
  return {
    id: `run-${action}-${current ?? 'end'}-${status}`,
    kind: 'tunnel',
    action,
    publicUrl: action === 'enable' ? PUBLIC : HOME,
    status,
    startedAt: STARTED,
    finishedAt: status === 'running' ? null : at(80),
    steps,
    log: done.map((s) => ({ at: s.finishedAt!, level: 'info' as const, message: s.label })),
    reason,
    leftChanged: false,
    confirmBy: action === 'disable' && current === 'confirm' && status === 'running' ? new Date(NOW + 9 * 60_000 + 12_000).toISOString() : null,
  };
}
