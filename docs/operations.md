# Operations

This page covers the health check, updates, what happens when you update, backups, roll back and restore, and the cutover from external workers to containers. Return here when you need to verify the system is running, move to a new release, undo one, or move workers into the Compose stack.

The update, roll back and restore sections assume an install made with `install-tagave.sh` (in `~/tagave` unless you passed `--dir`). The other sections show the commands for a source build with `docker-compose.prod.yml`; on an installer install, drop `-f docker-compose.prod.yml` and run them in the install folder.

## Update

The installer pins the release in `.env` (`TAGAVE_VERSION=0.5.0`), so nothing changes until you ask. Check what runs and whether a newer release is out:

```sh
cd ~/tagave
./install-tagave.sh status
```

Move to the newest release, or to a given one:

```sh
./install-tagave.sh update
./install-tagave.sh update --version 0.5.0 --yes
./install-tagave.sh update --dry-run      # show the plan, change nothing
```

`update` does this, in order, and stops at the first step that fails:

1. Compares the version in `.env`, the version the app reports, and the target, and shows the release notes link. Read the notes before you go on: a release that changes how tagave is set up says so there.
2. Copies `.env`, the compose files and a verified `pg_dump` of the database to `backups/pre-update-<old version>-<UTC time>/` in the install folder. The dump is taken by the database container and read back with `pg_restore --list` before anything changes. The dumps of the newest 3 such folders are kept and older ones deleted; every folder keeps its `.env` and compose copies.
3. Writes the new `TAGAVE_VERSION`, fetches the compose files of that release and pulls its images.
4. Stops the workers, starts the new app and waits until it is healthy. The app applies database changes when it starts, so this can take a few minutes on a large library.
5. Starts the workers and waits until `/api/v1/health` reports the database and migrations as ok, the app on the new version, and every worker on the same build.
6. Prints the exact commands to roll back to the version you came from.

An `.env` from an older installer may say `TAGAVE_VERSION=latest`, which moves with every pull. `update` then treats the version that runs now as the one you came from: it names the backup after it, pins it in the saved `.env`, and refuses to go below it. If it cannot tell which version runs (the app is stopped and the local image names none), it stops unless you pass `--yes`. Re-running the installer on such an install pins the running version too; it does not update.

tagave does not go back to an older version through `update`. Database changes only go forward, so going back means restoring the backup taken before the update (next section).

**Split install.** First stop the file worker on the music computer (`docker compose stop worker-files` there), so old code does not write to the database while it changes; `update` on the app computer warns when it still sees that worker checking in. Then run `update` on the app computer. Then run it on the music computer: there it asks the app for its version (`TAGAVE_APP_URL` in `.env`, or `--app-url http://<app address>:3100`), refuses any other version, and only pulls and restarts the file worker. Until the music computer is updated, Settings › Updates and the doctor's Build Versions check warn that the workers run different builds.

**Without the installer script.** The same steps by hand, in the install folder:

```sh
docker compose exec -T postgres sh -c 'pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB" --exclude-table-data=public.cover_thumbs --exclude-table-data=public.provider_cache' > pre-update.pgdump
sed -i.bak 's/^TAGAVE_VERSION=.*/TAGAVE_VERSION=0.5.0/' .env
docker compose pull
docker compose stop worker-identify worker-files
docker compose up -d app          # wait until `docker compose ps` shows it healthy
docker compose up -d
```

### Upgrade notes

- **Behind a reverse proxy, nothing to set:** a proxy on a private network (the Docker network, your LAN) is trusted to name the client, so sign-in and API rate limits apply per client. `TRUST_PROXY` is needed only for a proxy on a public address; Settings › Status says when it sees one. `TRUST_PROXY=true` now means one proxy hop; remove it (docs/security.md › Reverse proxy and client addresses). A value tagave cannot read, or a network wider than /8, stops the app at start.

### Update notifications

tagave does not update itself, and nothing in the compose file needs access to the Docker socket. To hear about new releases:

- Settings › Updates in the app lists new releases once a release feed is set there.
- [Diun](https://github.com/crazy-max/diun) only notifies (Discord, Gotify, Pushover, Slack, Telegram, email and others). The compose file already carries its labels (`diun.enable`, `diun.watch_repo`, and `diun.include_tags` limited to release numbers), so run Diun with `watchByDefault: false` and it watches only tagave.
- [What's Up Docker](https://github.com/getwud/wud) shows available updates in a dashboard and can notify. The compose file carries `wud.watch` and `wud.tag.include` for it. Use it to notify, not to replace the containers: an automatic update skips the backup and the app-before-workers order above, and it cannot change the version pinned in `.env`.

Watchtower was archived in December 2025 and does not work with current Docker Engine releases; do not use it for tagave.

## Roll back

When an update goes wrong, `update` prints the commands for your install, with the real folder names filled in. They look like this, run in the install folder (`B` is the `backups/pre-update-…` folder the update wrote):

```sh
# split install: first stop the file worker on the music computer
#   docker compose stop worker-files
docker compose stop app worker-identify worker-files
cp -p B/.env B/*.yml .                  # the old version and compose files
docker compose exec -T postgres sh -c 'dropdb -U "$POSTGRES_USER" --force "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
docker compose exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --exit-on-error' < B/database.pgdump
docker compose pull && docker compose up -d
```

With the player on, when the update moved it to another Navidrome version, the update copied Navidrome's data to `/data/snapshots/pre-update` inside the `player-data` volume before the new version started. The printed roll back then also stops `player` and puts that copy back, before `docker compose pull && docker compose up -d`:

```sh
docker compose stop player
docker compose run --rm --no-deps -T --entrypoint sh player -c 'mv /data/navidrome /data/snapshots/rolled-back-$(date +%Y%m%d-%H%M%S) && cp -a /data/snapshots/pre-update /data/navidrome'
```

The folder the newer Navidrome changed stays in `/data/snapshots/rolled-back-…`. When the Navidrome version did not change, the player's data needs nothing restored, and `update` says so. The in-app updater does the same on its own when it rolls back.

If the update failed before the new app started, the database was not touched: copying the files back and running `docker compose pull && docker compose up -d` is enough, and `update` says so.

On a split install, roll the music computer back too: copy its saved `.env` back from its own `backups/pre-update-…` folder, then `docker compose pull && docker compose up -d`. Or run `./install-tagave.sh update` there once the app computer is back; it follows the app's version.

Anything the app did between the update and the roll back (new scans, edits, accepted matches) is lost with the restore. Scans can be run again.

**From 0.9 back to 0.8.** Always restore the database, as above; never start 0.8 on a database that 0.9 migrated: 0.8 knows only owners and viewers, and reads an editor or a listener as an owner. People invited after the update are gone with the restore. With the player on, the Navidrome accounts 0.9 made for each person stay in Navidrome unless its data was restored too; a phone app signed in with one of them keeps working. Remove them in Navidrome (Settings › Users) if they should not.

## Restore

To restore any dump (one from `update`, or one from the `backup` command below) into an installer install:

1. Get the dump onto the host. `update` dumps are already in `backups/`. A `backup` dump lives in the cache volume:
   ```sh
   docker compose cp app:/cache/backups/tagave-<timestamp>.pgdump ./backups/
   ```
2. Check it can be read:
   ```sh
   docker compose exec -T postgres pg_restore --list < ./backups/<file>.pgdump | head
   ```
3. Stop everything that writes to the database (on a split install, the file worker on the music computer too):
   ```sh
   docker compose stop app worker-identify worker-files
   ```
4. Replace the database with the dump:
   ```sh
   docker compose exec -T postgres sh -c 'dropdb -U "$POSTGRES_USER" --force "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
   docker compose exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --exit-on-error' < ./backups/<file>.pgdump
   ```
5. Start tagave. Run the version the dump was taken with, or a newer one: the app applies any missing database changes when it starts. A dump from a newer version than the one you run does not work; set `TAGAVE_VERSION` to at least that version first.
   ```sh
   docker compose up -d
   ./install-tagave.sh status
   ```

Restore with the `.env` the dump was taken under: the dump holds provider tokens sealed with its `APP_SECRET`, and a different secret cannot open them.

## Health check

Verify all systems are configured:

```sh
docker compose -f docker-compose.prod.yml exec app node packages/doctor/dist/cli.js doctor
```

Add `--expect-workers 0` while no worker runs yet. Or on a worker host: `pnpm doctor`.

### When a check fails

Settings › Status, the setup and `tagave-doctor` give a one-line fix for each failed check. The longer cases are here.

#### No worker is running

No worker has checked in for two minutes, so nothing is scanned or identified.

- **Installer:** run `docker compose up -d` in the install folder (`~/tagave` unless you chose another). `docker compose logs worker-files` there says why a worker stopped. On a split install, do the same on the computer with the music.
- **Source checkout:** `docker compose -f docker-compose.prod.yml --profile workers up -d`. The workers start only with that profile.
- **Outside Docker:** `node packages/worker/dist/index.js` with `DATABASE_URL` set.
- **A worker on another computer** must point at the same database and reach it over the network.
- **A worker waits** while the app has not finished updating the database, and stops when a newer version updated it. Its log says which. Update the worker to the app's version.

When workers run but none takes some kind of work, that work waits: start the missing worker (`worker-files` reads music folders, `worker-identify` identifies albums), or remove `TAGAVE_QUEUES` from a worker so it takes every kind. See [Option B](install.md#option-b-worker-on-another-machine).

#### Database schema

- **Behind this build:** the app updates the database when it starts, after a backup. Restart the app and read its log. If it says "Not migrating: the backup before migrating failed", fix the backup folder or `pg_dump` as it says (or set `TAGAVE_SKIP_PREMIGRATE_BACKUP=1` to migrate without a backup) and restart. If another start is migrating, the app waits for it. Workers wait until the app has migrated, so update the app first.
- **Newer than this build:** a newer tagave updated this database, and an older app must not run on it. Update the app to that version or newer, or restore the backup the newer version took before it updated ([Roll back an update](#roll-back-an-update)).
- **Migrations this build does not know:** a newer build migrated it, or a migration was renamed before a release. Run the same version on the app and every worker. Workers older than the database stop instead of running on it.

#### Backups before updates

The app backs up the database before it updates it, and refuses to update when that backup fails. Make the backup folder writable (in Docker the `/backups` volume; `BACKUP_DIR` moves it). If it says the folder is not a mounted volume, the `compose.yml` predates automatic backups: run the installer again, or add a volume at `/backups` to the app service, before you update. `pg_dump` must match the Postgres server version (the app image has `pg_dump` 16). If the last update ran without a backup, take one now with `tagave-doctor backup`. This only matters on the computer that runs the app.

#### Music folders

A folder is checked on the worker's computer, not on the web server. Mount the drive or share there (in Docker, bind-mount it into the worker container at the same path), give the worker's user read access, then press **Re-check** under Settings › Music folders.

#### App secret

Generate one with `openssl rand -hex 32`, set `APP_SECRET` in the app's environment and restart. Every computer that runs tagave needs the same one; to change it, see `tagave-doctor reseal` and [Rotate your secret](security.md#rotate-your-secret).

## A music share that goes offline

When the NAS behind your music folder is off or unplugged, tagave keeps running. The app, browsing, search, edits, plans and everything else that does not need the files work as before; covers come from the cache. Albums on that folder say **Files offline**, and the owner sees **Music folder offline since** and the time. Nothing is marked missing while the share is away.

What waits for the share:

- Scans and tag writes wait, then start again on their own within about 30 seconds of the share answering. A tag write checks each file's audio again before it writes.
- Splits and moves stop safely and say **Paused while the music folder is offline**. Press **Continue** once the folder is back; they never go on by themselves.
- The player skips tracks whose files are offline, with one note (`Skipped 2 songs: their files are offline`).

Whether the file worker and the player start with the NAS off depends on the [layout](install.md#music-on-a-network-share):

- **Parent layout** (writable installs on Linux): both start with the NAS off and see the share once the host mounts it again. The healer below mounts a share that did not mount and restarts nothing.
- **Direct layout** (the default, and every read-only install): a share that is off when tagave starts keeps `worker-files` and the player from starting until it is back, as before. The other parts start. The healer mounts the share and restarts the music parts, and [Repair](#repair) waits for the share.

## A music folder that did not mount

When a scan finds no files in a music folder that had files, it marks nothing missing, and the owner sees **Music folder unreachable** above every page until a scan finishes. With the in-app updater, tagave also mounts the folder again by itself. If the latest scan stopped this way, the updater runs a short helper container from its own image with `--privileged --pid=host`. Only when `MUSIC_DIR` (from `.env`) is a mount in the host's `/etc/fstab` and the host runs systemd, the helper starts that mount unit (`systemctl start`). It then checks that the folder is mounted and not empty, restarts only the containers that bind it (`worker-files`, `app`, `player`), and scans again. In the parent layout it restarts nothing: the mount reaches the running parts on its own. The banner says **Reconnecting music folder** in the meantime. It tries at most once every 10 minutes, waits longer after each failure in a row, and writes each attempt to the audit log. It never unmounts anything, never edits fstab and never touches another path or container. Set `TAGAVE_MUSIC_SELF_HEAL=0` in `.env` to turn it off.

The updater runs other short helpers of the same kind that only read: for the [move to the parent layout](install.md#music-on-a-network-share) they read the host's mount table, `/etc/fstab`, whether the mount of the folder above the music folder is shared (`findmnt`), and the names in that folder, never the music folder itself; for Settings › Status they read `/etc/fstab`. `TAGAVE_MUSIC_SELF_HEAL=0` stops none of these reads.

## Repair

tagave runs as five parts: the web app, the database, the identify worker, the file worker and the player. With the in-app updater, Settings › Updates shows **Repair** when a part is not running, when the last update could not finish, or while a repair waits for the music share. The "?" next to **Running now** says what Repair does.

Repair checks each part, the disk, the web app and the music share, then fixes what it safely can:

1. It stops parts that are stuck.
2. It reconnects a music share that is not connected, as in [A music folder that did not mount](#a-music-folder-that-did-not-mount).
3. On the direct layout it first tries the one-time [move to the parent layout](install.md#music-on-a-network-share), and on a move starts the file worker and the player on it.
4. It starts the parts that do not run. A part that crashed or ran out of memory gets one fresh start. A web app that does not answer gets one restart, once every other part runs.
5. It checks that every part runs and the web app answers.

The result is one sentence, such as "Repaired. All 5 parts running." Below it are the steps and a folded run log; what Repair did sits behind "?".

When only you can fix the cause, Repair stops and says what to do. Free up disk space, stop the program on tagave's port or close other programs, then press Repair again. A part that will not stop or will not start needs a computer restart; when Docker does not answer, also run the installer again. A database that recovers after an unclean stop needs only time.

Repair never deletes files, music or data, never restores a backup, never unmounts a share or changes how the host mounts it, and never touches programs outside this tagave. Apart from the one-time move to the parent layout (step 3), it changes no version or setting, so the owner's session is enough.

**When the music share does not answer** (the NAS is off or unplugged), in the parent layout Repair ends repaired: "All 5 parts running. The music folder is offline: its work waits and starts again when it's back." In the direct layout Repair starts the other parts and lets the parts that read the share wait. The page names the share (for example 192.0.2.10) and asks you to turn the NAS on or check its cable. tagave checks the share every 1 to 5 minutes and finishes on its own when it answers, also after the updater restarts.

**Without a press**, tagave repairs only for the music share (the healer above, a waiting repair) and in one more case: an update that ended with parts that could not start, held for the music share or a rollback that stopped at stuck parts. A held update hands its parts to a repair right away. After a restart, the updater starts one when a part still does not run and no repair is waiting. An update that left files or the database half restored never starts one.

## A page that freezes

The web app can record what keeps the browser busy, so a hang can be looked
into afterwards. It is off by default. To switch it on, open the browser's
developer console on the tagave tab and run:

```js
localStorage.setItem('tagave:diagnostics', '1'); location.reload()
```

From then on every moment the page is busy for 200 ms or more is recorded
with the page, how long it took and what ran; a freeze of a second or more is
also shown as a warning in the console. The record survives a reload and
never leaves the browser. When it happens again, run this in the console to
copy the report, and paste it into an issue:

```js
copy(JSON.stringify(tagaveDiagnostics()))
```

To switch it off: `localStorage.removeItem('tagave:diagnostics')`.

## Artist years after updating to 0.7.6

Before 0.7.6 no artist got its years (formed, split up, born) from
MusicBrainz: the lookup read the dates from the wrong place. Artists fetched
from now on get them. For the artists fetched before, run the backfill once
on the identify worker. It fetches each artist that has a MusicBrainz id and
no years again, about one a second, and can be run again safely: an artist
that has its years is skipped.

```sh
# how many artists it would fetch
docker compose exec worker-identify node packages/worker/dist/backfillArtistDates.js --dry-run
# fetch them (add --limit 500 to do it in batches)
docker compose exec worker-identify node packages/worker/dist/backfillArtistDates.js
```

It prints how many artists have years now, how many have none on
MusicBrainz, and any that failed (run it again later for those). Artists you
open in the app also get their years when their details are next refreshed.

## Disk space

A full disk stops Postgres, and with it the app. Updates are the usual cause: new images and backups land on top of whatever Docker has kept.

### What grows

- **Images:** each release brings new app, worker and updater images, about 3 GB together. Updates remove the older ones (see Old images); images from before that, and images you built yourself, stay.
- **Backups:** each dump is about the size of the database without its indexes and cover thumbnails, and, for nightly and manual dumps, the provider cache (see [What a backup holds](#what-a-backup-holds)). Nightly backups keep 7 daily and 4 weekly ones (Settings › Backups). Before-update dumps keep the newest 3 (at least 1). Manual dumps stay until you delete them, unless you set a number; pre-restore dumps stay until you delete them. Each kind has its own number on the Backups page.
- **Cache:** full-size cover art and converted audio, in the `cache` volume. It grows with the library. The cover thumbnails the app shows are in the database.
- **Build cache:** Docker keeps the layers of every image built on the computer. A source install that builds its own images collects gigabytes here.
- **Logs:** each container keeps at most three 10 MB log files (`docker-compose.prod.yml`). Containers started outside compose have no limit.
- **Database:** grows with the library and with finished tag changes (Settings › Status › Storage can clean those up).

### How to check

- `tagave-doctor` has a Disk space check. It measures the backups folder, the cache folder and, when Postgres runs on the same computer, its data folder. It warns at 85 % used and fails at 95 %; `TAGAVE_DISK_WARN_PCT` and `TAGAVE_DISK_FAIL_PCT` in `.env` change that. Settings › Status shows the same check. `/api/v1/health` is public, so it says only ok, warn or error.
- In Docker the doctor cannot see Postgres's volume, and says so. Docker volumes usually share one disk, so the backups and cache numbers are a good guide; `df -h` on the host is the answer.
- Settings › Status › Storage shows the free space of each disk, and what tagave itself takes. The owner sees a note on every page while a disk is past 85 %.
- On the host, `df -h` shows what is free and `docker system df` shows what images, containers, volumes and the build cache take.

### Safe to delete

- Dangling images: `docker image prune -f` removes images no tag names and no container uses.
- The build cache: `docker builder prune -f`. tagave never needs it to run.
- tagave images older than the previous release. Keep the one that runs and the one before it, for a roll back (see Old images).
- Old backups beyond retention, from Settings › Backups. Keep the newest, and copy anything you want to keep somewhere else first.

Never delete Docker volumes, and never prune them (`docker system prune --volumes`, `docker compose down -v` and the like). `pgdata` is the database; `backups` and `cache` go with it.

### Free space before updates

Before the in-app updater pulls anything, it works out what the update will write and checks each filesystem it writes to:

- **Docker's data** (`docker info --format '{{.DockerRootDir}}'`, usually `/var/lib/docker`): the new images, unpacked (about 2.5 × their download size).
- **The backups folder** (`/backups` in the app container): one dump, the one the new app takes right before it migrates. A dump is counted at the size of the newest one there, or, when there is none yet, at the database's size without its indexes. Two are counted only when the updater takes a dump of its own as well (see [In-app updates](#in-app-updates)).

When the backups are a volume (the default), both loads are on Docker's filesystem. A backups folder that reports the same size or the same free space as Docker's counts as the same disk; a host folder (`TAGAVE_BACKUP_DIR`) with other numbers counts as another disk; when it cannot tell, the backups are counted on both. The rule is:

```
needed = (images unpacked + backup + heavy migrations) × 1.2 + 3 GB
```

Heavy migrations are the few that copy a lot inside the database while they run, such as the one that moves the cover thumbnails into their own table (about three times the thumbnails' size). The updater finds them in the new version's app image once it is downloaded, so they count only in the second check below. The new app checks the room again before it applies them.

The 3 GB is what is left free once the update has written everything: Postgres and the logs need room to run. `TAGAVE_UPDATER_MIN_FREE_MB` in `.env` changes it (default 3072). A backups folder on another disk (`TAGAVE_BACKUP_DIR`) is checked on its own, with 512 MB left free. Image sizes come from the registry; layers the running images already have are not counted. When the registry does not answer within 30 s or a measurement is out of reach, the updater counts 1 GB per image and 2 GB per backup, and the log says so.

If the space is not there, the update stops before it changes anything. The page says which filesystem is short, how much is free, how much the update needs, and what to delete. The check runs once more right before the backup, after the images came down.

Safe to delete:

```sh
docker builder prune      # build cache; never needed to run tagave
docker image prune        # images no container uses and no tag names
docker image ls --filter 'reference=*/tagave-*'   # then docker image rm the versions you no longer run (see Old images)
```

Old backups go from Settings › Backups (keep the newest). `df -h` shows what is free; `docker system df` shows what Docker keeps.

### Old images

Each release brings new app, worker and updater images, about 3 GB together. After an update succeeds, Settings › Updates and `install-tagave.sh update` remove the older ones and say in the update's log (or the installer's output) what went and how much space Docker counts for it. They keep:

- the images of the version that runs now, and of the version you updated from, so a roll back needs no download;
- any image a container uses, running or stopped;
- tags that are not plain release numbers (`latest`, `edge`, pre-releases such as `0.9.0-rc.1`), and images of any other repository.

Only `<registry>/tagave-app`, `tagave-worker` and `tagave-updater` are looked at (the registry is `TAGAVE_REGISTRY` in `.env`, `ghcr.io/xooxoxxo` by default), and of the player only the exact Navidrome image it ran before, when the update moved it to another version (other Navidrome tags on the computer may not be tagave's, so they stay; a roll back downloads the old one again). Nothing is pruned: volumes, the build cache and other images are left alone. A removal that fails is a warning; the update itself still counts as done.

To free space from releases before this one by hand, list the images and remove the old tags by name:

```sh
docker image ls | grep -E 'tagave-(app|worker|updater)'
docker image rm ghcr.io/xooxoxxo/tagave-app:0.7.0 ghcr.io/xooxoxxo/tagave-worker:0.7.0 ghcr.io/xooxoxxo/tagave-updater:0.7.0
```

### Recommended Docker settings

Let Docker clear its build cache by itself. Add this to `/etc/docker/daemon.json` (merge it with what is there), then restart Docker with `sudo systemctl restart docker`. The restart stops every container for a moment.

```json
{"builder":{"gc":{"enabled":true,"defaultKeepStorage":"10GB"}}}
```

Remove unused images and old build cache once a week. For example, with `sudo crontab -e`:

```sh
0 4 * * 0 docker image prune -f && docker builder prune -f --filter until=72h
```

Neither touches volumes or the images of running containers.

## Where data lives

- **Database:** `pgdata` volume
- **Backups:** `backups` volume, mounted at `/backups` in the app container (nightly, manual and before-update dumps), or a folder on the host when `TAGAVE_BACKUP_DIR` is set in `.env`
- **Cache:** `cache` volume (full-size cover art, converted audio). The cache is not a backup location. Worker-files rebuilds the cover thumbnails from the cover art here after a restore.

The commands below are for an install made with the installer: run them in its folder (`~/tagave` unless you chose another). For a source install, add `-f docker-compose.prod.yml` after `docker compose`.

## Backups

The app backs the database up every night and keeps a set of recent dumps, and it takes one on its own before an update changes the database (see [What happens when you update](#what-happens-when-you-update)). Settings › Backups lists them, takes one on demand, downloads or deletes one, copies the command that restores one, and changes the schedule and how many are kept (each change is saved as you make it).

Each backup shows the tagave version whose database it holds, and a before-update one also the version it was updating to (`0.10.0 → 0.11.0`). A dump records its version in the `.json` file next to it. For a dump written before it did, the version is worked out from the updates the app recorded and shown with `~` (`~0.10.0`), because an update without database changes leaves no record; `—` means it is not known. "Expires" marks the backups the next run of that kind deletes.

Every backup is a custom-format `pg_dump`, read back in full with `pg_restore --list` before it counts as written. A dump that fails that check is removed, and the failure is shown on the Backups page.

| Kind | Taken | Deleted |
|---|---|---|
| Scheduled | Nightly at 03:00, Daily at a chosen hour, Weekly on a chosen day and hour, or Off. Times use the container's `TZ`. | by retention: the newest of each of the last 7 days with backups and the newest of each of the last 4 weeks with backups are kept |
| Manual | "Back up now", or `tagave-doctor backup` | only when you delete it, or after the next manual backup when you set "keep the newest N" on the Backups page |
| Before update | by the app, before it applies database updates; by the in-app updater (`tagave-doctor backup --kind before-update`) only when the app takes none (see [In-app updates](#in-app-updates)) | after a successful update, keeping the newest 3 (1–50 on the Backups page). An install that kept the earlier default of 5 keeps 5 until you pick a number |
| Before restore | by `tagave-doctor restore --in-place` | only when you delete it |

### What a backup holds

A dump holds the whole database except the rows of tables that tagave rebuilds on its own. The tables themselves are in every dump, so a restore needs no extra step: they come back empty and fill again.

| Left out | Of which dumps | After a restore |
|---|---|---|
| `cover_thumbs`: the 300 px cover thumbnails, about 11 KB per album (310 MB for 27,000 albums) | all of them | Covers show a placeholder while worker-files rebuilds the thumbnails from the full-size cover art in its `cache` volume. The rebuild starts when `tagave-doctor restore` finishes, when the worker starts, when the app serves a placeholder (at most once every 30 minutes), and every night at 04:30; the page asks again for a placeholder cover after 30 seconds and after 2 minutes. Resizing takes about 3 ms per cover on a recent laptop, so allow 5 to 15 minutes for 27,000 albums on a small server. |
| `provider_cache`: answers from MusicBrainz, Discogs, AcoustID and the other providers | nightly and manual, and the manual commands in this guide | Providers are asked again as tagave needs an answer, at their rate limits (MusicBrainz once a second; AcoustID is slower to refill), so the first identify and enrich runs after a restore are slower. |

The dumps a roll back restores (before update, including the in-app updater's, before restore, and the installer's `pre-update` dumps) keep the provider cache, so the version you go back to does not start cold. Leaving these rows out made a nightly dump about 45 % smaller (on a library of 27,000 albums, from 754 MB to an estimated 300 MB).

Thumbnails are rebuilt by the worker-files that holds the cover art: it only uses files under its own `CACHE_DIR`. With more than one worker-files (each on its own computer), each rebuilds the covers it holds and leaves the others alone.

A lost original is downloaded again, at most 200 a day for the whole install; covers show a placeholder meanwhile. When cover art is missing from the `cache` volume, worker-files fetches that cover again into `covers/<library>/<album>.jpg` and updates the album's cover in place: a cover from Cover Art Archive or Discogs from the address it came from, otherwise in the usual order (embedded art, a cover file in the album folder, then the providers). Nothing is deleted, so an album whose art cannot be found again keeps its placeholder, and a cover you set yourself is never replaced.

Before it fetches anything, each rebuild run checks that the cache volume is the right one: it looks up the cover art of up to 50 albums in the library that do have a thumbnail. If more than half of those are missing, it fetches nothing and logs a warning such as "40 of 40 sampled originals missing in library …; check that the cache volume is mounted". Check the volume, then wait for the next run. Right after a restore no album has a thumbnail yet; the run then compares the covers it is rebuilding instead and fetches nothing when more of their originals are missing than found. Otherwise it fetches up to 2 % of the library's covers (at least one, at most 50) per run, a few seconds apart and behind other work; an album fetched in the last day is not fetched again, and whatever the run or the daily limit leaves waits for a later run.

A very small library that lost all of its cover art looks the same as a missing volume, so its covers are not fetched again on their own: the thumbnails already built keep showing, and only covers without one show a placeholder. Put the cover art back in the `cache` volume from a copy of it; the next run then rebuilds the rest.

Restoring a dump from this version into a version without migration `0046_cover_thumbs` brings back no covers: that version reads the old thumbnail column, which is empty. Roll back with the backup taken before the update instead, as in [Roll back an update](#roll-back-an-update); it still holds every thumbnail.

The update that brings migration `0046_cover_thumbs` moves the thumbnails into their own table while the app starts, in one transaction. It needs about three times the size of the thumbnails free on the database's disk (the new table and the write-ahead log; Settings › Status › Album art shows the size): about 0.9 GB for 27,000 albums. Before it migrates, the app checks that room on the database's disk, or on the backups folder's disk when it cannot see the database's (in Docker the volumes usually share one), and refuses with `Not migrating:` and the numbers when it is short. `TAGAVE_SKIP_MIGRATION_SPACE_CHECK=1` skips that check. The old copy's space comes back with the next release, which drops the old column. The pre-update dump of that one update still holds the thumbnails, so it is about the old size.

Files are named `tagave-<UTC time>[-<kind>].pgdump`. Releases before 0.9 named them `liner-<UTC time>[-<kind>].pgdump` (the project's old name); those stay listed, restorable and pruned with the new ones, sorted by time. Each dump has a small `.json` file next to it that records its kind and the check. The schedule and retention are saved in the same folder as `backup-settings.json`, so restoring an older database never brings back older settings. Lowering a number deletes nothing when you save it: the older backups of that kind go at its next run, and the Backups page lists which ones and how much space that frees. The newest backup of a kind is never deleted, and only files this app named are.

Defaults for a fresh install can be set with environment variables on the app: `BACKUP_NIGHTLY=off`, `BACKUP_HOUR` (0–23), `BACKUP_KEEP_DAILY` (1–90), `BACKUP_KEEP_WEEKLY` (0–52), `TAGAVE_PREMIGRATE_BACKUP_KEEP` (before update, 1–50). Once settings are saved on the Backups page, the saved values win. `BACKUP_DIR` (or the older `BACKUP_DIR`) picks the folder; the compose files set it to `/backups`.

### Take a backup by hand

```sh
docker compose exec app node packages/doctor/dist/cli.js backup
```

Dumps land in `/backups` inside the app container. `--keep N` keeps only the newest N manual dumps (nightly, before-update and before-restore dumps are never touched), `--out DIR` writes somewhere else, `--json` prints the result as JSON.

Older versions wrote these dumps to `/cache/backups`. If a copy job or timer reads that folder, point it at `/backups` (the `backups` volume, or `TAGAVE_BACKUP_DIR`).

### Copy backups somewhere else

A backup on the same disk as the database does not survive that disk. Copy the folder off the computer regularly:

```sh
docker compose cp app:/backups ./tagave-backups
```

Or set `TAGAVE_BACKUP_DIR=/path/on/host` in `.env` and run `docker compose up -d`. The app then writes straight to that folder, and any sync or backup tool on the host (rclone, restic, a NAS sync app) can pick it up from there. Dumps already in the old volume stay there until you copy them over.

Keep `APP_SECRET` from `.env` in a password manager too. A database restored without it loses only the saved Discogs and AcoustID keys, which you then enter again.

### Restore a backup

`tagave-doctor restore` replaces the whole database with a dump. It refuses to run while the app or a worker is connected, so stop them first and run it from a one-off container:

```sh
docker compose stop app worker-identify worker-files
docker compose run --rm --no-deps app node packages/doctor/dist/cli.js restore tagave-<time>.pgdump --yes
docker compose up -d
```

A bare file name is looked up in the backups folder; a path works too. Without `--yes` the command only says what it would do. On a split install, stop the file worker on the other computer as well.

By default the dump is restored into a new database next to the current one. Once that has worked, the current database is renamed to `<name>_pre_restore_<time>` and the restored one takes its name. To go back, stop the app and swap the names back. Once you are happy, drop the old one:

```sh
docker compose exec postgres sh -c 'dropdb -U "$POSTGRES_USER" "${POSTGRES_DB}_pre_restore_<time>"'
```

Options:

- `--in-place` restores into the existing database instead, for a database user that may not create databases. A pre-restore backup is written first, and if the restore fails that backup is put back.
- `--force` restores even though the app or workers are connected. Their connections are closed.
- `--json` prints the result as JSON.

The restore does not run migrations. The app applies any the dump is missing when it starts.

On an installer install, see [Restore](#restore) for the same through the database container.

`install-tagave.sh update` takes its own backup before every update. Run `backup` before any other change you may want to undo, and put it on a nightly timer once you rely on the catalog.

## What happens when you update

When the app starts, it updates the database to match its version (migrations). In order:

1. **One at a time.** The app holds a database lock for the whole update. A second app that starts at the same moment waits ("another tagave process is migrating the database"), then finds nothing left to do.
2. **Never onto a newer database.** If a newer version of tagave has already updated the database, an older app refuses to start. Update the app, or roll back as below.
3. **Backup first.** If an existing database has updates to apply, the app writes `tagave-<time>-pre-migration.pgdump` into `/backups` (listed under "Before update" in Settings › Backups), checks it with `pg_restore --list`, and records it. If the backup fails, the app does not touch the database and exits with a message starting `Not migrating:` that says why (usually a full disk, a folder it cannot write, a missing `pg_dump`, or a `/backups` that is not a mounted volume). A new, empty database needs no backup.
4. **Then the migrations**, each in its own transaction. Only when all of them have applied does the app delete older pre-update backups, keeping the newest 3, or the number saved on the Backups page.

If a migration fails, the app exits and Docker restarts it. The database now has some of the update's migrations and not others. On the restart the app does not take a new backup, because that backup would hold the half-updated database. It keeps the first backup of this update as the rollback point (the log says "keeping its backup") and deletes nothing.

Before you update from a version without automatic backups, run the installer again (or replace `compose.yml` with the current one). The old file has no `/backups` volume. Settings › Status shows "not a mounted volume" when that is the case.

The workers wait for the app: in the Compose files they start only once the app is healthy. A worker that is newer than the database waits until the app has updated it (up to `TAGAVE_SCHEMA_WAIT_SECONDS`, 15 minutes by default, then it exits and Compose restarts it). A worker that is older than the database refuses to start, and a running worker stops when the app updates the database under it; its log says `will not run:` and which version it needs. On a split install, update the app computer first, then the music computer.

The status page (Settings › Status) and `tagave-doctor doctor` show this as two checks: **Database schema** (pending updates, or a database newer than this build) and **Backups before updates** (whether the next backup can be written, and where the last one is).

Overrides, for when you know why you need them:

| Setting | Effect |
|---|---|
| `TAGAVE_SKIP_PREMIGRATE_BACKUP=1` | Update without the backup. The status page warns afterwards. |
| `TAGAVE_ALLOW_SCHEMA_SKEW=1` | Let an app or worker run on a database a newer version updated. |
| `BACKUP_DIR` | Where the app writes backups inside its container (default `/backups`). |
| `TAGAVE_BACKUP_REQUIRE_MOUNT=0` | Let the app back up into a folder that is not a mounted volume. The app image sets it to `1`. |
| `TAGAVE_PREMIGRATE_BACKUP_KEEP` | How many pre-update backups to keep until a number is saved on the Backups page (default 3, 1–50). When it is unset and the backups folder already has before-update backups from an earlier release, the app saves 5, that release's default, once. |
| `TAGAVE_SKIP_MIGRATION_SPACE_CHECK=1` | Migrate even though the free-space check before `0046_cover_thumbs` says the disk is short (see [What a backup holds](#what-a-backup-holds)). |

With the installer, set the `TAGAVE_*` ones in `.env`.

Outside Docker (a source checkout), the app needs `pg_dump` and `pg_restore` of the same major version as the server on its `PATH` (or `PG_DUMP` and `PG_RESTORE` pointing at them) before it will apply an update. On a throwaway development database you can set `TAGAVE_SKIP_PREMIGRATE_BACKUP=1` instead.

### In-app updates

Settings › Updates writes one dump per update: the one the new app takes right before it migrates, after the workers have stopped. The updater takes none of its own, except when the app's cannot be counted on: `TAGAVE_SKIP_PREMIGRATE_BACKUP=1` is set, the newest record in `_migration_backups` is an earlier attempt at the same version (the app would reuse that older dump), or that record or the migration count cannot be read. Then it runs `tagave-doctor backup --kind before-update` first and starts the new app with `TAGAVE_SKIP_PREMIGRATE_BACKUP=1`, so the update still writes one dump. The app keeps that setting until it is next recreated. That does no harm: the setting only matters when migrations are waiting when the app starts.

When the new version fails, the updater first stops the app on its own, then the workers, then restores a dump only if the migration count moved (and the app recorded a backup or a skip during this update, which it does before its first migration). It restores the first dump the new app recorded during this update (a restart after a failed migration reuses it), or else its own, whichever reads back with `pg_restore --list`. If the database changed and no readable dump from before the update exists, it does not roll back: the old version must not run on a database a newer one migrated, so the new version stays and the page says which backup to restore by hand, if any. Look at `docker compose logs app`, or restore a backup by hand as below.

The updater moves to the new version last: a short helper container starts the new updater, which takes over. When the updater that handed over is older than 0.39.0, the new updater then tries the one-time [move to the parent layout](install.md#music-on-a-network-share) once for its version, with the same checks as Repair, and only when no repair, update or other run is going (it tries again for up to 10 minutes). On a move it starts only the file worker and the player; a refusal is one line. Its lines come last in that update's log. This is how the update to 0.39.0 in the app moves an install, since the older updater runs that update. From 0.39.0 on, the update tries the move itself, so the new updater does not try it again. An update with `./install-tagave.sh update` starts the new updater without this hand-over, so the new updater tries nothing then.

### Roll back an update

Migrations only go forward, so going back means restoring the backup the update took.

When an update fails and cannot roll itself back, its result says what to do about the database:

- The update didn't change the database, so no backup needs restoring. To go back, set `TAGAVE_VERSION` in `.env` to the version you had and run `docker compose up -d`.
- It names the one backup this update took. Restore that backup with the steps below.
- No backup from this update was found. Keep the new version running and look at `docker compose logs app`.

Never restore an older backup to undo an update: it would lose everything since it was taken.

To go back by hand:

1. Stop everything: `docker compose down` (the volumes stay).
2. Set `TAGAVE_VERSION` in `.env` back to the version you had.
3. Start only the database: `docker compose up -d postgres`.
4. Find the backup taken before the update you are undoing. It is the **first** backup that update took, which is not always the newest file. The app log shows it ("backup written ..."), and so does the database's record:
   ```sh
   docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" "$POSTGRES_DB" -c \
     "select created_at, path, from_version, to_version from _migration_backups order by id desc limit 5"'
   ```
   Use the row whose `to_version` is the version you are leaving and whose `from_version` is the version you are going back to.
   Settings › Backups lists the same file under "Before update". Restore it as in [Restore a backup](#restore-a-backup):
   ```sh
   docker compose run --rm --no-deps app node packages/doctor/dist/cli.js restore tagave-<time>-pre-migration.pgdump --yes
   ```
5. `docker compose up -d`.

Cover thumbnails are not in backups. After a restore covers show a placeholder for a few minutes while worker-files rebuilds them (see [What a backup holds](#what-a-backup-holds)).

## Moving workers into containers

If you started with a worker on another machine and want the `workers` profile to take over, follow this procedure once. Nothing in the database changes as long as the library ends up at the same path inside the container as the scan root you registered. If paths differ, edit the scan root's path in Settings after step 3.

### Prerequisites

- The Compose host can read the library at the path you set as `MUSIC_DIR` in `.env` (local disk, or NFS/SMB export).
- `APP_SECRET` in `.env` is the value the app already runs with. Workers open the same sealed credentials.

### Cutover

1. Build the worker images while the old workers keep running. Pass the same `GIT_SHA` and `BUILT_AT` build args the app image was built with (they are what Settings › Updates and the doctor `Build Versions` check compare):
   ```sh
   GIT_SHA=$(git rev-parse --short HEAD) BUILT_AT=$(date -u +%FT%TZ) \
   docker compose -f docker-compose.prod.yml --profile workers build
   ```

2. Stop the old workers on their host, the same way you started them: `kill -TERM <pid>` for a process you launched by hand, `systemctl stop` (or your supervisor's equivalent) for a managed one. A worker finishes its current job on `SIGTERM`; give it up to 30 seconds, then `kill -9` one that ignores it. A ghost of the old build keeps a database connection and shows up in `Build Versions` as a lagging sha.

3. Start the containers:
   ```sh
   docker compose -f docker-compose.prod.yml --profile workers up -d
   ```

4. Verify. The first heartbeat lands as soon as a worker is ready. `Worker Heartbeat` and `Build Versions` must both pass, and Settings › Updates must list both workers at the app's sha:
   ```sh
   curl -s http://localhost:3100/api/v1/health        # "2 live worker(s) detected"
   docker compose -f docker-compose.prod.yml exec app node packages/doctor/dist/cli.js doctor --offline
   ```

5. Retire the old launchers so a reboot of that host does not bring the bare workers back.

### Rollback

If you need to revert:

```sh
docker compose -f docker-compose.prod.yml stop worker-files worker-identify
```

Then relaunch the host workers. Both topologies can coexist, because jobs are claimed from the same queue, but keep the builds at the same sha, or `Build Versions` will warn until you do.

## Music Connections

Another music app (review-gatherer, for example) can link to one person's tagave account: it registers at `/api/v1/connect/register`, the person approves on tagave's consent page, and the app may then read that person's ratings, collection, listens and identity until the link is revoked. tagave describes itself at `/.well-known/music-connections`. An app may register only with a redirect address on a private network (LAN, the tailnet range 100.64.0.0/10, or localhost), over http or https. To allow an app on a public host, add its host name to `MC_TRUSTED_PUBLIC_HOSTS` in `.env` (comma separated); public hosts must use https. Registrations, approvals, failed refreshes and revocations are written to the audit log (`audit_log`, actions `mc.*`).

tagave can also read from another app. In **Your settings › Connections** each person pastes the other app's address; tagave fetches its description, registers itself there and sends the browser to the other app to approve. tagave then pulls what it reads (collection, critic scores, identity, wantlist suggestions) every 15 minutes on the worker that serves `identify.album` (queue `connections.pull`). The address may be an IP on your network, `localhost`, or a host name on your network such as a Docker service name (`http://review-gatherer:3000`) or a `.lan` name; a public host needs https and an entry in `MC_TRUSTED_PUBLIC_HOSTS`. The rules are checked again on every request against every address the host name resolves to: a name that is not trusted may reach private addresses only (never loopback or a public one, so a name answering with both a private and a public address is refused), link-local (169.254.0.0/16, fe80::/10), 0.0.0.0/8, multicast, broadcast and the cloud metadata addresses 100.100.100.200, fd00:ec2::254, 168.63.129.16 and 192.0.0.192 (also in their IPv4-mapped and NAT64 forms) are always refused, loopback only when the address itself is `localhost` or `127.x.x.x` (IPv6 literals are refused), and redirects are never followed. Every address the other app names must sit on the address the person gave. Tokens are kept sealed with `APP_SECRET`; when you change it, `tagave-doctor reseal` re-encrypts them with the other credentials, and the connections keep working.

A linked app reads the feeds at `/mc/v1/ratings`, `/mc/v1/collection`, `/mc/v1/listens` and `/mc/v1/identity`, each with its own token scope and at most 60 requests a minute per token. A token that is not valid costs at most one database lookup: a malformed one none, and one that missed is answered from memory for 5 minutes. An address whose lookups miss more than 300 times in a minute has its lookups run one at a time for the rest of that minute, and each miss answers 429. At most 100 lookups wait their turn; past that a token is answered 429 with Retry-After at once, and a waiting lookup whose client has hung up is dropped. A token tagave has just issued, or one that worked within the hour, skips that queue: it is looked up and served at once, so a linked app that shares an address with a misbehaving client keeps working, including right after it refreshes its token. Any other valid token is served in its turn, or is answered 429 while the queue is full. Nothing is served from memory, so a revoked or expired token is refused on its next request. A reverse proxy on a private network names the client, so each caller has its own address; a proxy tagave does not trust (one on a public address, unless `TRUST_PROXY` names it) gives every caller its address, and they share this limit and every other per-address limit (docs/security.md › Reverse proxy and client addresses). They cover the install's first library (the one the web app opens). Ratings and listens are the linked person's own; the collection and the album matches are the library's. Listens are counted per day in UTC, so a play at 01:30 in Amsterdam in summer (23:30 UTC) counts toward the day before. Removals are kept for at least 90 days. The nightly `mc.purge` job (04:50, on the worker that runs `facets.refresh`) clears older ones, but only once nothing older is left in the same feed. An app whose last sync was before a removal that has since been cleared starts again from a full copy. An app that is simply up to date keeps syncing, however long the feed has been quiet. When you upgrade to the version that brought this rule, every linked app receives the older part of each feed once more, and an app whose last read is more than 90 days old (because it was offline, or because the feed had nothing new) starts again from a full copy, once. mc.purge also deletes the OAuth records of apps linked to this tagave once they have ended: an approval whose tokens were all revoked or expired more than 30 days ago, and an app registration older than 30 days with no such approval left and no approval in progress (one audit entry, `mc.oauth.prune`, with the counts). Your own connections to other apps (Your settings › Connections) are not touched.

What tagave reads lands in tables of its own, one row per connection and item. A collection (Music ID sends a person's Discogs collection) shows on the Collection page, its records named by where they come from ("Discogs via Music ID"); a record your own Discogs collection also holds is listed and counted once, nothing from it is ever sent to Discogs or served back to another app, and if the other app stops accepting the connection its records are deleted until you approve it again. Critic scores show in an album's review panel, labelled by where they came from ("Pitchfork (via review-gatherer)"); wantlist suggestions show under the wantlist on the Collection page, where Accept or Dismiss is sent to the app first and Accept keeps the album on the wantlist of the library you are in, in tagave only (never sent to Discogs); identity fills an album's missing MusicBrainz ID only when the other app is sure, the connection belongs to an owner and no other album has that ID, and otherwise becomes a suggestion in the identify queue, which only a person accepts (the auto-accept rules leave it alone). tagave never overwrites a match or an ID. An item for an album tagave does not have yet waits and attaches once the album is matched; a connection keeps at most 5000 such items per kind, and the oldest beyond that are dropped (the connection shows how many). Revoking a connection deletes what it brought, takes back the IDs it filled that nobody has confirmed since, and leaves what a person decided: accepted wantlist entries and accepted suggestions. Every fill and take-back is in the audit log (`identity.fill`, `identity.fill_reverted`).

Music Connections is **off by default**, on a new install and on one updated from a release without it. The owner turns it on in **Settings › Modules** (the Music Connections row; it asks you to confirm it is you). It takes effect at once, with no restart: every request and every job run reads the switch.

Off, nothing links, is pulled or is served, and everything is kept:

- `/.well-known/music-connections`, the feeds under `/mc/v1/`, and `/api/v1/connect/register`, `/authorize` and the consent page's requests answer 404. The consent page says Music Connections is turned off and offers nothing to approve.
- `/api/v1/connect/token` issues nothing: both grants answer 503 `temporarily_unavailable` with `Retry-After: 3600`. A linked app reads that as a pause, so its link survives and works again once the module is on. `/api/v1/connect/revoke` keeps working, so a linked app can still give its approval back.
- The 15-minute `connections.pull` tick skips.
- **Settings › Modules › Music Connections** shows **Off**; the owner turns it on there. Nobody else sees it in the list.

The change-log triggers that migration 0048 added to seven core tables keep writing to `facet_changes` while the module is off: they are part of the core, so that a linked app picks up every change once the module is on again. The nightly `mc.purge` compacts that log daily whether or not the module is on, so it stays small on an install that never turns Music Connections on.

Turning it off with "Also delete its data" revokes every connection at the other app and deletes the module's data; "keep the album IDs it filled in" keeps those as the library's own.

### Settings

| Variable | What it does |
|---|---|
| `PUBLIC_URL` | The address other apps use for tagave. The description's auth endpoints and the redirect address tagave registers with are built from it, so it must be what the other app can reach. If the other app checks redirect addresses like tagave does, a LAN host name will not pass: use a private IP or a trusted https host. Some apps accept only IP addresses on your network, not host names; give them tagave's private IP. |
| `MC_TRUSTED_PUBLIC_HOSTS` | Public host names (comma separated, https only) that may register with tagave and that tagave may link to. Empty by default: private networks only. |
| `APP_SECRET` | Seals each connection's tokens. When you change it, run `tagave-doctor reseal` (docs/security.md); a connection whose tokens it cannot open asks for approval again. |

### The Connections page

**Your settings › Connections** lists each connection with what it may read (granted or not), the last sync, the last error and its state. Each one has these actions:

- **Sync now** queues a pull right away. You can do this at most once a minute per connection.
- **Re-approve** appears when the other app stopped accepting the tokens, for example after a revoke there or after `APP_SECRET` changed. Pulls stop until you approve again; what was already pulled stays, and the next pull continues where the last one ended.
- **Edit address** points the connection at the same app's new address. The tokens never follow a new address, so the app asks for approval again.
- **Revoke** hands the tokens back to the other app and deletes what the connection brought in (see above). **Remove** then takes it off the list.

After the first connection, a **Link back** note shows this tagave's address with a Copy button. The other app can read from tagave only if you add that address in the other app's own connections page and approve it here. tagave has no list of the apps reading from it. To stop an app reading from tagave, revoke the link in that app, or turn the module off.

### End-to-end test

`scripts/mc-e2e.sh` runs tagave and review-gatherer together in a throwaway Docker Compose project, `mce2e-<random>`. They share one internal network with no internet access. One person on each side links in both directions, and each app starts the link to the other. The test then checks three things: a rating given in tagave shows on review-gatherer's album page, review-gatherer's critic scores show in tagave's review panel, and a wantlist suggestion accepted in tagave is gone from review-gatherer's next suggestions feed. It is a manual test, not a CI gate, because review-gatherer is not part of this repository. Without `MC_E2E_RG_IMAGE` set, the script says so and exits 0.

```sh
MC_E2E_RG_IMAGE=<your review-gatherer API image> \
MC_E2E_RG_SEED=<seed.sql> \
MC_E2E_RG_ENV_FILE=<rg.env> \
./scripts/mc-e2e.sh
```

- `MC_E2E_RG_IMAGE`: a local image of review-gatherer's API. It must listen on port 3000. The script passes it `DATABASE_URL` and `PUBLIC_URL`.
- `MC_E2E_RG_SEED`: SQL that runs in review-gatherer's database once the app has started. It must bring the schema up to date beyond what the app migrates on boot, and hold the three albums in `FIXTURE` in `e2e/mc/mc.e2e.mjs`, with scored critic reviews.
- `MC_E2E_RG_ENV_FILE` (optional): the rest of its environment, such as its auth secret and migrate-on-boot flag.
- `MC_E2E_TAG` (optional): the tag of the tagave images. The default is the current commit. Images that already exist are reused and kept. Images the run builds (`mce2e-tg-app:<tag>`, `mce2e-tg-worker:<tag>`) are removed at the end.
- `MC_E2E_KEEP=1` (optional): leave the stack up and print the command that removes it.

The run removes its containers and its network. The databases live in tmpfs, so no volume is created. When a check fails, the script prints the last log lines of each app.

## Release gate

`scripts/smoke.sh` runs exactly this topology on a throwaway stack (postgres, app, both workers, a temp music dir, and a `backup` round-trip) and is the release gate for the images.

## Names from before 0.9

tagave was called liner before 0.9. Some names still carried it; 0.9 renamed them, and an install from before keeps working:

- **Settings** named `LINER_*` are `TAGAVE_*` now (`LINER_VERSION`, the version a build reports, is `TAGAVE_BUILD_VERSION`, since `TAGAVE_VERSION` is the image tag in `.env`). The old names still work until 0.10, with a note in the log. `install-tagave.sh update` (and a re-run, `enable-*` and `disable-*`) and the in-app updater rename them in `.env`, keeping the values and a private copy of the old file (`.env.bak.*` from the installer, `.env.bak` from the updater).
- **The database** keeps the user and name it was created with. An install from before 0.9 has `liner`, recorded in `.env` as `POSTGRES_USER` and `POSTGRES_DB`; new installs use `tagave`. Nothing renames an existing database.
- **Backups** are written as `tagave-<time>…pgdump`. Older `liner-<time>…pgdump` files stay in the list, sorted by time with the new ones, and are restored and pruned the same way.
- **The command** is `tagave-doctor`. `liner-doctor` still runs it until 0.10 and says so.
