/**
 * What everyone sees while the app is down for an update (services/appDown):
 * the page is still loaded, so this is a screen over it, not a navigation.
 * The player keeps its row above it and plays what it has loaded (the
 * current track, and the next one once it is within 30 s of its turn). The
 * screen lifts when the app answers again; a newer build is switched to at
 * the next moment nothing plays, never in the middle of a track.
 *
 * Not on Settings › Updates: the owner follows the run there.
 *
 * With a pocket index that has rows (a phone in a shop with no signal), the
 * pages still answer from it: then only the offline status line shows, never
 * the screen over them (pocketCover). The line sits in the page's flow above
 * the content (PocketDownLine, beside the disk notice), covering nothing.
 */
import { useEffect } from 'react';
import { useLocation } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { noticeTrouble, useAppDown } from '../../../lib/api/appDown';
import { onJobStreamDrop } from '../../../lib/api/jobStream';
import { reloadWhenQuiet } from './quietReload';
import { updaterKey, type SeenUpdaterView } from '../useUpdater';
import { useNow } from '../InAppUpdate';
import { UpdateGlyph } from './UpdateGlyph';
import { runProgress } from './glyphPaint';
import { usePocketStatus, type PocketStatus } from '../../../lib/offline/pocketSync';
import { pocketCover } from '../../../lib/offline/pocketAnswer';
import { PocketStatusLine } from '../../../lib/offline/PocketStatusLine';
import styles from './UpdateDownScreen.module.css';

export function UpdateDownScreen({ seed, version, progress, time }: { seed: string; version?: string | null | undefined; progress: number; time?: number | undefined }) {
  return (
    <div className={styles.down} role="status" aria-live="polite" data-update-down="">
      <UpdateGlyph className={styles.glyph} seed={seed} progress={progress} time={time} strength={1.35} />
      <div className={styles.text}>
        <p className={styles.title}>Updating</p>
        {version && <p className={styles.version}>{version}</p>}
      </div>
    </div>
  );
}

/** How far a down screen's glyph has grown when the run is not known here: with the time down, over a minute. */
export const downProgress = (downForMs: number) => 0.45 + 0.4 * Math.min(1, Math.max(0, downForMs) / 60_000);

/** Mounted once in Layout. */
export function AppDownHost() {
  const { down, since, switchPending } = useAppDown();
  const { pathname } = useLocation();
  const queryClient = useQueryClient();
  const now = useNow(down);
  const pocket = usePocketStatus();
  const cover = pocketCover(down, pocket);

  useEffect(() => onJobStreamDrop(() => { void noticeTrouble(); }), []);

  // the player's row stays above the screen
  useEffect(() => {
    const root = globalThis.document?.documentElement;
    if (!root) return;
    if (cover === 'screen') root.setAttribute('data-app-down', '');
    else root.removeAttribute('data-app-down');
    return () => root.removeAttribute('data-app-down');
  }, [cover]);

  // into the new build once nothing plays: now, or at the next pause, stop or end of the queue
  useEffect(() => (switchPending && !down ? reloadWhenQuiet() : undefined), [switchPending, down]);

  if (!down || pathname.startsWith('/settings/updates')) return null;
  if (cover === 'line') return null; // PocketDownLine says it
  // the owner's tab knows the run; everyone else only that the app is away
  const run = queryClient.getQueryData<SeenUpdaterView>(updaterKey)?.updater?.run;
  const known = run?.status === 'running' ? run : null;
  return (
    <UpdateDownScreen
      seed={known?.target ?? 'tagave'}
      version={known?.target}
      progress={known ? runProgress(known, now) : downProgress(now - (since ?? now))}
    />
  );
}

/** The app is down and the pocket index answers: its line, in the flow above the page (Layout). */
export function PocketDownLineView({ status, now }: { status: PocketStatus; now?: Date }) {
  return <div className={styles.pocketLine}><PocketStatusLine status={{ ...status, online: false }} {...(now ? { now } : {})} /></div>;
}

/** Mounted once in Layout, above <main>. */
export function PocketDownLine() {
  const { down } = useAppDown();
  const pocket = usePocketStatus();
  const { pathname } = useLocation();
  if (pocketCover(down, pocket) !== 'line' || pathname.startsWith('/settings/updates')) return null;
  return <PocketDownLineView status={pocket} />;
}
