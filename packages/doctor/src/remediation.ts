import { docsUrl } from '@tagave/shared/docs';
import type { Check } from './checks.js';

/** One sentence or two, then where the longer answer is. */
const see = (text: string, doc: string): string => `${text} ${docsUrl(doc)}`;

/**
 * What to do about a check that did not pass: one or two short sentences,
 * and a docs link when there is more to say. Returns null for a passing or
 * skipped check. The text depends on the check id and its
 * status only (never on secrets), so it is safe to show next to the check on
 * the status page and in the first-run wizard, and to print from the CLI.
 *
 * Every process (app and workers) reads the same database, so a check that
 * reads the database answers for the whole install; the cache-directory and
 * app-secret checks answer for the host that ran them.
 */
export function remediationFor(check: Pick<Check, 'id' | 'status' | 'detail'>): string | null {
  if (check.status === 'pass' || check.status === 'skip') return null;
  const failed = check.status === 'fail';

  switch (check.id) {
    case 'database':
      return 'The app cannot reach Postgres. Start it, and check DATABASE_URL in .env.';
    case 'migrations':
      if (failed && /^Database is newer than this build/.test(check.detail)) {
        return see('A newer version of tagave updated this database. Update the app to that version, or restore the backup it took.', 'operations.md#what-happens-when-you-update');
      }
      return failed
        ? see('Restart the app: it updates the database when it starts. Its log says why if it does not.', 'operations.md#what-happens-when-you-update')
        : see('Run the same tagave version on the app and every worker.', 'operations.md#what-happens-when-you-update');
    case 'backups':
      return see('Updates stop until the app can back up the database. Fix what the check names, then restart the app.', 'operations.md#what-happens-when-you-update');
    case 'contactString':
      return 'Add an email address or a website under Settings › Integrations. MusicBrainz and Discogs refuse requests without one.';
    case 'workerHeartbeat':
      return failed
        ? see('Run `docker compose up -d` in the tagave folder (~/tagave by default).', 'operations.md#no-worker-is-running')
        : see('No worker takes this kind of work, so it waits. Start the missing worker.', 'operations.md#no-worker-is-running');
    case 'versions':
      return 'Update the app and every worker to the same version, the app first.';
    case 'scanRoots':
      return failed
        ? see('The worker cannot read this folder. Mount it on the worker host, then press Re-check.', 'operations.md#music-folders')
        : 'Add a music folder under Settings › Music folders, or press Re-check there.';
    case 'disk':
      if (check.status === 'warn' && !/% or more used/.test(check.detail)) {
        return see('The free space could not be read. Check that the backups and cache folders are mounted.', 'operations.md#disk-space');
      }
      return see(`A disk tagave writes is ${failed ? 'almost full' : 'filling up'}. Run \`docker image prune -f\` and delete old backups. Never delete Docker volumes.`, 'operations.md#safe-to-delete');
    case 'cacheDir':
      return 'Make the cache folder writable for the app, or point CACHE_DIR at one that is, then restart.';
    case 'providers':
      return failed
        ? 'This computer cannot reach musicbrainz.org or api.discogs.com. Check its internet access, firewall or proxy.'
        : 'A busy MusicBrainz clears by itself. Replace a Discogs token it refuses under Settings › Integrations.';
    case 'appSecret':
      return failed
        ? see('APP_SECRET is too short. Change it with `tagave-doctor reseal`, which keeps stored passwords and keys readable.', 'security.md#rotate-your-secret')
        : see('Set the same APP_SECRET on every computer that runs tagave. To change it, use `tagave-doctor reseal`.', 'security.md#rotate-your-secret');
    case 'publicUrl':
      if (failed) return 'Set PUBLIC_URL in .env to scheme, host and port only, like https://music.example.com, then restart.';
      if (/not set here/.test(check.detail)) {
        return 'Set PUBLIC_URL in .env to the address you open tagave at, then restart. The app does not start without it; worker computers can ignore this.';
      }
      if (/do not work at/.test(check.detail)) {
        return 'Passkeys work only on the host name they were made on. Set PUBLIC_URL back, or sign in with your password and add them again under Settings › Security.';
      }
      return 'Serve tagave over https and set PUBLIC_URL to the https address to use passkeys.';
    case 'forwardedHeaders': {
      const peer = /^X-Forwarded-For from (\S+) ignored/.exec(check.detail)?.[1] ?? 'that address';
      if (/not in TRUST_PROXY/.test(check.detail)) {
        return `If ${peer} is your reverse proxy, add it to TRUST_PROXY in .env and restart.`;
      }
      return `If ${peer} is your reverse proxy, set TRUST_PROXY=${peer} in .env and restart. If not, make tagave reachable only through your proxy.`;
    }
    case 'publicHttps':
      return 'Put tagave behind https (a tunnel or reverse proxy) and set PUBLIC_URL to the https address.';
    case 'secondFactor':
      return 'Ask each owner and editor to turn on an authenticator app under Settings › Security.';
    case 'playerBind':
      return 'Set TAGAVE_PLAYER_BIND=127.0.0.1 in .env and run `docker compose up -d`.';
    case 'tunnel':
      return 'Run `docker compose logs tunnel` in the tagave folder, or turn the tunnel on again under Settings › Remote access.';
    default:
      return null;
  }
}
