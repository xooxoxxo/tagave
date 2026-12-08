/**
 * Remote access through a Cloudflare Tunnel (Settings › Remote access). The
 * updater turns the tunnel on and off as a run, like an update or a module;
 * these are the shapes the updater, the api and the web app share.
 */
import { z } from 'zod';
import type { UpdateLogLine, UpdateRunStatus, UpdateStepStatus } from './updater.js';

/** The steps of turning the tunnel on, in order. `rollback` only runs after a failure. */
export const TUNNEL_ENABLE_STEPS = ['preflight', 'token', 'connect', 'reach', 'switch', 'verify', 'rollback'] as const;
/**
 * The steps of turning the tunnel off, in order: the app moves to the return
 * address with cloudflared still running, then waits for a sign-in there
 * before cloudflared stops. `rollback` only runs after a failure or a timeout.
 */
export const TUNNEL_DISABLE_STEPS = ['preflight', 'switch', 'confirm', 'stop', 'rollback'] as const;
export type TunnelStepId = (typeof TUNNEL_ENABLE_STEPS)[number] | (typeof TUNNEL_DISABLE_STEPS)[number];

/** One step of a tunnel run. */
export interface TunnelStep {
  id: TunnelStepId;
  label: string;
  status: UpdateStepStatus;
  startedAt: string | null;
  finishedAt: string | null;
}

/** One run of turning the tunnel on or off, as the updater keeps it. */
export interface TunnelRun {
  id: string;
  kind: 'tunnel';
  action: 'enable' | 'disable';
  /** The address the app answers on once the run succeeds. */
  publicUrl: string;
  status: UpdateRunStatus;
  startedAt: string;
  finishedAt: string | null;
  steps: TunnelStep[];
  log: UpdateLogLine[];
  /** Why the run failed or rolled back, in one sentence. */
  reason: string | null;
  /** A roll back that did not put everything back (it kept the new token, or a check connector may still run); `reason` says what. */
  leftChanged: boolean;
  /** While a turn-off run waits at `confirm`: when it gives up and puts the tunnel back. Otherwise null. */
  confirmBy: string | null;
}

/** The tunnel as the updater knows it. */
export interface UpdaterTunnel {
  /** The tunnel profile is on in .env (COMPOSE_PROFILES has `tunnel`); says nothing of whether cloudflared runs or is connected. */
  on: boolean;
  /** PUBLIC_URL from .env, whether the tunnel is on or off (the tunnel's https address when on); null when unset. */
  publicUrl: string | null;
  /** The address the app had before the tunnel, which turning it off goes back to. */
  preTunnelUrl: string | null;
  /** When the tunnel token was saved; null when none is saved. The token itself never leaves the updater. */
  tokenSavedAt: string | null;
  /** TAGAVE_PLAYER_BIND from .env as written (an IP address such as 127.0.0.1, no port); null when unset or empty. */
  playerBind: string | null;
  /** The player module is on. */
  playerOn: boolean;
  /** The last or running tunnel run. */
  run: TunnelRun | null;
}

/**
 * connected      the tunnel container reports a live connection to Cloudflare
 * not_connected  the tunnel is on but has no live connection
 * off            the tunnel is off
 */
export type TunnelConnection = 'connected' | 'not_connected' | 'off';

/** What Settings › Remote access shows (the api adds what only it knows). */
export interface TunnelView extends Partial<UpdaterTunnel> {
  /**
   * true           the updater answers
   * false          no updater here: the page can only explain how to turn it on
   * 'old'          the updater answers 404 at /v1/tunnel: too old for the tunnel, update tagave first
   * 'unreachable'  the updater is set up but does not answer (502 or a timeout): the run is unknown
   */
  updater: boolean | 'old' | 'unreachable';
  connection: TunnelConnection;
  /** What the connection check saw, in a few words; null when there is nothing to add. */
  connectionDetail: string | null;
  /** Other active people who sign in with a passkey only (no password, no login service); their passkeys are bound to the current address. */
  passkeyOnlyPeople: number;
  /** Other active people with no password who sign in through the login service; it may refuse the new address's callback. */
  oidcOnlyPeople: number;
  /** Active people with a phone password on the bundled player: phone apps can sign in at the public address. 0 without that player. */
  phonePeople: number;
  /** The login service's sign-in button and joining are on: anyone it lets in joins, or only `joinGroup`. */
  openJoining: boolean;
  /** The login service's group that may join; null: no limit. */
  joinGroup: string | null;
  /** Single sign-on is set up; its redirect address must change with the public address. */
  oidc: boolean;
  /** Why the page cannot offer the tunnel now, in one sentence; null when it can. */
  problem: string | null;
}

/** A public tunnel address: https, a host name, an optional port, no path. Lower case. */
export const TUNNEL_ADDRESS_RE = /^https:\/\/[a-z0-9.-]+(:[0-9]+)?$/;
/** A tunnel token as the Cloudflare dashboard gives it (base64 or base64url, at least 20 characters). */
export const TUNNEL_TOKEN_RE = /^[A-Za-z0-9+/=_-]{20,}$/;
/** An address to go back to when the tunnel turns off: http or https, a host name, an IPv4 or a bracketed IPv6 address, no path. */
const LOCAL_ADDRESS_RE = /^https?:\/\/([a-z0-9.-]+|\[[0-9a-f:.]+\])(:[0-9]+)?$/;

/** A TAGAVE_PLAYER_BIND (trimmed, lower case) that publishes the player's port on this computer only. */
export const LOOPBACK_BIND_RE = /^(127(\.[0-9]{1,3}){3}|localhost|::1|\[::1\])$/;
export const isLoopbackBind = (bind: string): boolean => LOOPBACK_BIND_RE.test(bind.trim().toLowerCase());

/** Trims, lower-cases and drops trailing slashes: " HTTPS://Music.Example.com/ " → "https://music.example.com". */
export function normalizeTunnelAddress(raw: string): string {
  return raw.trim().toLowerCase().replace(/\/+$/, '');
}

/**
 * The token from what the owner pasted: the bare token, or the whole
 * "cloudflared service install <token>" command the dashboard shows.
 * Strips carriage returns, trims, and keeps the last word.
 */
export function tunnelTokenFrom(raw: string): string {
  const words = raw.replace(/\r/g, '').trim().split(/\s+/);
  return words[words.length - 1] ?? '';
}

/** POST body that turns the tunnel on. Leave `token` out to reuse the saved one. */
export const tunnelEnableSchema = z.object({
  publicUrl: z
    .string()
    .transform(normalizeTunnelAddress)
    .pipe(z.string().regex(TUNNEL_ADDRESS_RE, 'Use an https address with no path, like https://music.example.com')),
  token: z
    .string()
    .transform(tunnelTokenFrom)
    .pipe(z.string().regex(TUNNEL_TOKEN_RE, 'Paste the tunnel token or the install command from Cloudflare'))
    .optional(),
  /** Turn on's choice: publish the player's port on this computer only, or not. Left out, the port stays as it is. */
  playerLocalOnly: z.boolean().optional(),
});
export type TunnelEnable = z.infer<typeof tunnelEnableSchema>;

/** POST body that turns the tunnel off and puts the app back on a local address. */
export const tunnelDisableSchema = z.object({
  publicUrl: z
    .string()
    .transform(normalizeTunnelAddress)
    .pipe(z.string().regex(LOCAL_ADDRESS_RE, 'Use an http or https address with no path, like http://192.168.1.10:3100')),
  /** Delete the saved tunnel token too. */
  deleteToken: z.boolean(),
});
export type TunnelDisable = z.infer<typeof tunnelDisableSchema>;

/** POST body that confirms a turn-off from the return address: the run waiting at `confirm`. */
export const tunnelConfirmSchema = z.object({
  runId: z.string().min(1).max(100),
});
export type TunnelConfirm = z.infer<typeof tunnelConfirmSchema>;
