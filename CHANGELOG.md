# Changelog

Every release of tagave, newest first. Assembled from [`release-notes/`](release-notes/) by `node scripts/release-notes.mjs --changelog`; edit the notes there, not here.

## [v0.44.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.44.0)

**Minor release (0.43 → 0.44).** Set up remote access from tagave Settings, listen from a compatible phone app, and sign in to your library from the new terminal player.

### Before you update

- This update adds migration 0107 for terminal sessions. The updater takes a backup before applying it. To return to 0.43 after a successful update, restore the pre-update backup. [Going back](https://github.com/xooxoxxo/tagave/blob/v0.44.0/docs/operations.md)
- Remote access is optional. To turn it on, you need a Cloudflare tunnel token and a public hostname routed to the tagave service. Keep your local address handy when changing the hostname or turning off the tunnel. [Remote access guide](https://github.com/xooxoxxo/tagave/blob/v0.44.0/docs/remote-access.md)

### New

- **Remote access in Settings.** The owner can set up a Cloudflare Tunnel, check the address, replace its token, and turn it off. tagave verifies the new route before switching and asks you to sign in at the return address before it stops a working tunnel. [Tunnel settings](https://github.com/xooxoxxo/tagave/pull/60)
- **Phone playback.** Point a compatible Subsonic app at your tagave address to listen away from home. The remote access guide covers Cloudflare settings for phone clients. [Phone gateway](https://github.com/xooxoxxo/tagave/pull/58)
- **Terminal playback.** Approve the CLI’s device code in a browser, then search, play, or edit the shared queue from any terminal tab. Each terminal sign-in appears in Trusted devices and can be signed out individually. The CLI has its own macOS and Linux downloads. [Terminal sign-in](https://github.com/xooxoxxo/tagave/pull/59) · [CLI and installation](https://github.com/xooxoxxo/tagave/blob/v0.44.0/cli/README.md)

### Improved

- Search has its own row so it leaves the page title visible. Remote access and doctor checks show a short explanation when something fails, with connector details in the expandable log. [Search and diagnostics](https://github.com/xooxoxxo/tagave/pull/63)

### For self-hosters

- The installer also supports enabling and disabling a tunnel. Settings and the installer share the updater lock. The compose configuration adds tunnel image, address and user settings, player binding, and per-person and server-wide phone streaming limits. [Installer and compose changes](https://github.com/xooxoxxo/tagave/pull/58)

**All changes:** [v0.43.0...v0.44.0](https://github.com/xooxoxxo/tagave/compare/v0.43.0...v0.44.0)

## [v0.43.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.43.0) (2026-12-04)

**Minor release (0.42 → 0.43).** More to do with your music and your records: Focus filters and playable saved views, liner notes and credits, an audio integrity lab with ReplayGain 2.0, records kept in tagave with a barcode scanner that answers offline, harmonic DJ mixing and a listening ledger.

### Before you update

- **Going back to 0.42 means a restore.** This update changes the database (migrations 0101–0105). The updater takes a backup first and restores it on its own if the update fails; to return to 0.42 later, follow [Going back](https://github.com/xooxoxxo/tagave/blob/v0.43.0/docs/operations.md).
- **Expect extra background work after updating.** Every track the DJ view had already analysed is decoded once more to add its key and loudness (about 15 CPU-hours per 50,000 tracks, at low priority). Release credits are fetched from your metadata providers in small batches, and 100 files a night are checked for damage. Nothing to start by hand.
- **Large libraries:** while 0105 builds its indexes, worker writes can pause for a few seconds at start-up.
- **Drop Pool now checks files before importing.** Corrupt files and suspected transcodes dropped into the inbox are held there with a warning instead of being imported. This is on by default.
- **If you run workers on a separate machine,** update them together with the server: the new file jobs run on the file worker.

### New

- **Focus 2.0 and playable views.** Filter by resolution, release type, country, year range and what you have or haven't played, include or exclude each one, then play or shuffle the result or a saved view. A saved view can be downloaded as a Navidrome `.nsp` smart playlist, or the owner can keep it synced into a music folder. ([2528e23](https://github.com/xooxoxxo/tagave/commit/2528e23), [6d79278](https://github.com/xooxoxxo/tagave/commit/6d79278))
- **A quieter Home and a wantlist that reaches Lidarr.** Home shows Jump back in, New from followed artists, Recently added and From the vault. Wantlist entries link to the album and artist, show their Lidarr status, and the owner can get one with **Get**. ([a9a0e46](https://github.com/xooxoxxo/tagave/commit/a9a0e46))
- **Liner notes, credits and editions.** Album pages show who produced, mixed and played, with PDF booklets and sleeve scans from the album folder. Switch between the editions you own and set a preferred one, browse an artist's credits and a label's catalogue, and search by credit. ([b529387](https://github.com/xooxoxxo/tagave/commit/b529387), [37a063c](https://github.com/xooxoxxo/tagave/commit/37a063c), [1f65c74](https://github.com/xooxoxxo/tagave/commit/1f65c74))
- **Integrity Lab.** Resolve gaps now flags corrupt files and suspected transcodes (with a spectrogram) and compares duplicate copies side by side. Albums show DR14 and AccurateRip marks. ([a20c696](https://github.com/xooxoxxo/tagave/commit/a20c696), [64ec088](https://github.com/xooxoxxo/tagave/commit/64ec088), [f8af7d7](https://github.com/xooxoxxo/tagave/commit/f8af7d7), [8033f58](https://github.com/xooxoxxo/tagave/commit/8033f58), [2affdb4](https://github.com/xooxoxxo/tagave/commit/2affdb4), [272491b](https://github.com/xooxoxxo/tagave/commit/272491b))
- **ReplayGain 2.0 tags.** A new tag plan preset writes track and album gain from tagave's own measurements (R128 gain on Opus). You preview it first and can revert it like any tag plan. ([1802b6e](https://github.com/xooxoxxo/tagave/commit/1802b6e), [3c37a32](https://github.com/xooxoxxo/tagave/commit/3c37a32), [4d273b7](https://github.com/xooxoxxo/tagave/commit/4d273b7), [58d102c](https://github.com/xooxoxxo/tagave/commit/58d102c))
- **Records without Discogs.** Keep records in tagave alone, with shelf location, purchase details, matrix / runout and barcode. **Shelf without files** lists the records with no album on disk and can get them via Lidarr. ([51d0edd](https://github.com/xooxoxxo/tagave/commit/51d0edd), [dc66743](https://github.com/xooxoxxo/tagave/commit/dc66743), [4236180](https://github.com/xooxoxxo/tagave/commit/4236180), [9b1b6fb](https://github.com/xooxoxxo/tagave/commit/9b1b6fb))
- **Record Store Mode.** **Scan** a barcode to see whether you already own it. With the offline pocket index (Settings › Appearance), Search, Collection and the scanner still answer without signal. The camera needs https; without it, type the barcode. ([87b405a](https://github.com/xooxoxxo/tagave/commit/87b405a), [055007b](https://github.com/xooxoxxo/tagave/commit/055007b), [a8ece4c](https://github.com/xooxoxxo/tagave/commit/a8ece4c), [bba4d8a](https://github.com/xooxoxxo/tagave/commit/bba4d8a), [4789be3](https://github.com/xooxoxxo/tagave/commit/4789be3))
- **Harmonic DJ.** The DJ view learns each track's key and loudness, suggests what **Mixes well**, levels the two decks (Settings › DJ › Loudness matching) and has a portrait phone layout. ([b02d474](https://github.com/xooxoxxo/tagave/commit/b02d474), [12949c3](https://github.com/xooxoxxo/tagave/commit/12949c3), [9f6faf3](https://github.com/xooxoxxo/tagave/commit/9f6faf3), [480fd99](https://github.com/xooxoxxo/tagave/commit/480fd99), [b02f7de](https://github.com/xooxoxxo/tagave/commit/b02f7de), [c02795b](https://github.com/xooxoxxo/tagave/commit/c02795b))
- **Listening ledger.** A private page at `/listening` shows your plays, hours, top albums, artists and labels, release years and a day-by-day timeline for a month, a year or all time. ([3594cdf](https://github.com/xooxoxxo/tagave/commit/3594cdf), [0e1865d](https://github.com/xooxoxxo/tagave/commit/0e1865d), [df1baf7](https://github.com/xooxoxxo/tagave/commit/df1baf7))
- **Sonic radio.** If your player server supports OpenSubsonic `sonicSimilarity`, a track's menu offers **Start sonic radio**. ([3594cdf](https://github.com/xooxoxxo/tagave/commit/3594cdf))

### Fixed

- **Collection and Discogs sync.** Only the fields you edited are sent to Discogs, edits still waiting to be sent are no longer overwritten by a pull, and the pressing you picked is kept. ([dca2d51](https://github.com/xooxoxxo/tagave/commit/dca2d51), [8c678f8](https://github.com/xooxoxxo/tagave/commit/8c678f8), [104a962](https://github.com/xooxoxxo/tagave/commit/104a962), [537d577](https://github.com/xooxoxxo/tagave/commit/537d577))
- **DJ decks.** Decks keep their level when you open the view or change settings. ([e80cacd](https://github.com/xooxoxxo/tagave/commit/e80cacd))

### For self-hosters

- **Migrations:** 0101 focus2 and nsp, 0102 living liner, 0103 audio integrity, 0104 record store mode, 0105 harmonic dj and ledger.
- **No new settings in `.env` or `compose.yml`.**
- **Backups** leave out the cache of staged booklets and scans; it is rebuilt from your music folders. ([b529387](https://github.com/xooxoxxo/tagave/commit/b529387))

**All changes:** [v0.42.0...v0.43.0](https://github.com/xooxoxxo/tagave/compare/v0.42.0...v0.43.0)

## [v0.42.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.42.0) (2026-12-03)

**Minor release (0.41 → 0.42).** Major performance, scale, security, and reliability release: indexed accent-insensitive search, 67% smaller initial frontend bundle, hardened auth and workers, quieter disk space notices, and a clean domain-first codebase.

### Before you update

- **Going back to 0.41 means a restore.** This update changes the database (migration 0100 and autotagger migration 0003). The updater takes a backup first and restores it on its own if the update fails; to return to 0.41 later, follow [Going back](https://github.com/xooxoxxo/tagave/blob/v0.42.0/docs/operations.md).

### Improved

- **Faster search and large-library database scaling.** Added `immutable_unaccent` with 6 GIN trigram indexes for accent-insensitive search, `dir_paths` GIN indexing, 30 missing foreign-key and composite indexes, a statement-level `files` facet trigger with `fillfactor = 85`, `bigint` album durations, and 5 query/read-only fixes across filters, artists, likes, and collection suggestions. ([58e2bf3](https://github.com/xooxoxxo/tagave/commit/58e2bf3), [9be00c0](https://github.com/xooxoxxo/tagave/commit/9be00c0))
- **Lighter, faster web app.** Cut initial entry JavaScript by 67% (`574 kB → 189 kB`), `SettingsPage` by 83%, and `WorkPage` by 94% through lazy sections/modals and cacheable vendor chunks; isolated player seekbar updates so playback no longer re-renders the bar every tick; switched collection polling to TanStack Query `refetchInterval` and narrowed care cache invalidation. ([08b47ce](https://github.com/xooxoxxo/tagave/commit/08b47ce))
- **Quieter disk space warnings.** Disk fill warnings (`85-94%`) no longer push page headers down or overlap the floating search trigger. They now appear as a quiet status indicator and compact row inside the sidebar account menu with a one-time 24-hour snoozed toast, escalating immediately only at critical `95%+`. ([498c098](https://github.com/xooxoxxo/tagave/commit/498c098))
- **Batched worker jobs and automatic log pruning.** Batched tag-plan previews and gap recomputation, moved filter counts toward delta updates, added `sharp` decompression limits on cover art fetching, and added bounded retention pruning for append-only job, audit, player, and scan logs. ([65e26e8](https://github.com/xooxoxxo/tagave/commit/65e26e8))
- **Cleaner domain architecture.** Reorganized the database schema, API routes, worker jobs, and web app into clean feature domains with architecture boundary tests and smaller, focused modules. ([c7e822f](https://github.com/xooxoxxo/tagave/commit/c7e822f), [18d010f](https://github.com/xooxoxxo/tagave/commit/18d010f), [03e2423](https://github.com/xooxoxxo/tagave/commit/03e2423), [516a8de](https://github.com/xooxoxxo/tagave/commit/516a8de), [1936fdf](https://github.com/xooxoxxo/tagave/commit/1936fdf))

### Fixed

- **Security, auth, and API hardening.** Reused the shared SQL pool with single-flight caching and minimal public output on `/health`; locked down Subsonic credential reuse, redirects, and response sizes; fixed per-account rate limiting on password changes and legacy login lockout; added step-up verification on destructive admin endpoints and scan-root path validation; fixed SSE listener leaks, CORS headers, graceful shutdown, Postgres pool timeouts, atomic JSONB settings updates, pagination clamping, and external OAuth calls holding row locks. ([3155a7c](https://github.com/xooxoxxo/tagave/commit/3155a7c), [2868ca1](https://github.com/xooxoxxo/tagave/commit/2868ca1), [7342449](https://github.com/xooxoxxo/tagave/commit/7342449))
- **Worker, provider, and updater reliability.** Fixed large tag-plan Postgres parameter limits and chunked writes, scan walk error propagation, directory clustering root isolation, streaming audio hashing, `MutagenTagWriter` helper restarts and UTF-8 framing, SMB rename fallbacks, NUL-byte review crashes, deterministic lock ordering, upstream provider timeouts and rate-limit handling, and updater `SIGKILL` escalation and repair container naming. ([cc66750](https://github.com/xooxoxxo/tagave/commit/cc66750), [404f58a](https://github.com/xooxoxxo/tagave/commit/404f58a), [1832f52](https://github.com/xooxoxxo/tagave/commit/1832f52), [6cf29fc](https://github.com/xooxoxxo/tagave/commit/6cf29fc), [dbbb6f9](https://github.com/xooxoxxo/tagave/commit/dbbb6f9))
- **v0.41 UI and mobile polish.** Fixed the desktop sidebar blank-rail drilldown trap, Settings search highlight timing, keyboard shortcuts leaking through open modals, rapid-click queue races, `SlidingPill` scroll anchoring, `100dvh` and `viewport-fit=cover` mobile sizing, sticky touch hover states, floating search overlap on Care headers, and `JobsPage` polling scroll jumps. ([d2f11cd](https://github.com/xooxoxxo/tagave/commit/d2f11cd), [17f2b73](https://github.com/xooxoxxo/tagave/commit/17f2b73))

### For self-hosters

- **Migrations:** 0100 scale indexes and unaccent, autotagger 0003 decider decisions album idx.
- **Health endpoint:** Unauthenticated `/api/v1/health` now returns minimal `{ status }` once setup completes; owner-authenticated `/api/v1/health` and `/api/v1/system/checks` keep full check details.
- **Containers and installer:** Hardened Dockerfiles with `curl` and `apt` retries, added `init: true` and 45s stop grace periods to compose templates, and prevented 404 retry backoff in `install-tagave.sh`. ([679bc5b](https://github.com/xooxoxxo/tagave/commit/679bc5b))

**All changes:** [v0.41.0...v0.42.0](https://github.com/xooxoxxo/tagave/compare/v0.41.0...v0.42.0)

## [v0.41.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.41.0) (2026-12-01)

**Minor release (0.40 → 0.41).** tagave's sidebar, Settings, and Library care are rebuilt with flat matte surfaces, a collapsible icon rail, an optional top-center search trigger, one unified Settings view, and a split-pane Care workbench.

### Before you update

- Nothing to do before this update. Existing display preferences migrate automatically (Auto-hide becomes the slim icon rail), and every old `/you/*` and `/settings/*` link redirects to its new home without losing query parameters.

### New

- **Collapsible sidebar and optional centered search.** The sidebar sits on a subtly tinted rail that collapses into a 60px icon rail with `⌘\` / `Ctrl+\` at every desktop width. Search moves out of the sidebar into a faint, hover-glowing trigger centered at the top of the page (which you can turn off in Settings › Appearance while keeping `⌘K`), and your account row sits cleanly at the bottom of the rail so its menu never covers navigation links. ([0ba7377](https://github.com/xooxoxxo/tagave/commit/0ba7377))
- **One unified Settings view.** Your settings and server Settings now live in a single Settings drilldown rail (`← Back to tagave`) grouped into Personal and Server with one search bar (`/`), replacing the double sidebar. Every settings page uses a spacious, cardless two-column hairline layout with compact 32px controls, a Save bar that appears only when you edit a group, inline breadcrumbs on module sub-pages, sub-tabs inside Library, and collapsed secret rows at rest. ([0cc0e38](https://github.com/xooxoxxo/tagave/commit/0cc0e38), [237ebc6](https://github.com/xooxoxxo/tagave/commit/237ebc6))
- **Library care split-pane workbench.** Entering Library care or Tag changes switches to a dedicated Care rail grouped into Triage, Automation, and Files & Jobs, replacing the 12-tab horizontal bar. Triage screens (`Resolve gaps`, `Tasks`, `Identify`, `Inbox`, `Organize`, `Review matches`) use a buttonless two-line queue beside a full detail pane with `J` / `K` keyboard navigation, while Autotagger, Tag plans, and Background activity drop stacked cards for crisp flat hairlines. ([6d0dd72](https://github.com/xooxoxxo/tagave/commit/6d0dd72))
- **Calmer surfaces across the app.** Badges, filter chips, form fields, and secondary buttons drop glossy gradients and heavy card shadows for flat matte surfaces, tighter radii, and dot-based status indicators, while keeping a crisp hairline along the bottom player bar. ([34cb106](https://github.com/xooxoxxo/tagave/commit/34cb106))

### Fixed

- **Tablet and phone navigation parity.** Tablet and phone widths (`≤900px`) share one compact top bar and slide-over drawer with your account links inline at the foot, fixing the stacked tablet bar, nested phone sheets, and bottom clipping on short screens. ([0ba7377](https://github.com/xooxoxxo/tagave/commit/0ba7377), [99c3d7b](https://github.com/xooxoxxo/tagave/commit/99c3d7b))
- **Contrast and alignment.** Fixed invisible light-mode error text in Modules settings, floating mid-row values in settings rows, and WCAG AA contrast on Library care filter counts. ([0cc0e38](https://github.com/xooxoxxo/tagave/commit/0cc0e38), [237ebc6](https://github.com/xooxoxxo/tagave/commit/237ebc6), [401aac1](https://github.com/xooxoxxo/tagave/commit/401aac1))

### For self-hosters

- Frontend-only release: no database migrations, no new environment variables, and no new dependencies.

**All changes:** [v0.40.1...v0.41.0](https://github.com/xooxoxxo/tagave/compare/v0.40.1...v0.41.0)

## [v0.40.1](https://github.com/xooxoxxo/tagave/releases/tag/v0.40.1) (2026-11-28)

**Patch release (0.40.0 → 0.40.1).** An app you linked to tagave keeps syncing when nothing has changed for months, instead of being told to start over again and again.

### Before you update

- Nothing to do before this update. Right after it, every linked app receives the older part of what it reads from tagave once more, and an app whose last read is more than 90 days old starts again from a full copy, once.

### Fixed

- **Quiet feeds keep working.** tagave told a linked app to start over whenever its last read was more than 90 days old. A collection or ratings list that had not changed in 90 days therefore restarted on every pull, and a large one never finished. Now an app starts over only when it really missed a removal that tagave has since cleaned up. ([a2b686df](https://github.com/xooxoxxo/tagave/commit/a2b686df), [be13a4d2](https://github.com/xooxoxxo/tagave/commit/be13a4d2), [a35888ec](https://github.com/xooxoxxo/tagave/commit/a35888ec))
- **The upgrade keeps every removal.** The cleanup in earlier versions kept no record of what it removed, so this update marks every feed at 90 days and moves its older entries past that mark. No app misses a removal across the update. ([cc5721f1](https://github.com/xooxoxxo/tagave/commit/cc5721f1), [f21f7923](https://github.com/xooxoxxo/tagave/commit/f21f7923))

### For self-hosters

- Migration `0099_facet_purge_marks.sql` adds one table, sets the marks and moves entries older than 90 days in one go. On a large install it can take some seconds while linked apps wait.
- The bundled Music Connections package moves to 0.3.0, which drops the 90-day rule. ([a7b96bd6](https://github.com/xooxoxxo/tagave/commit/a7b96bd6))
- docs/operations.md and docs/architecture.md describe the new rule. ([698c7abe](https://github.com/xooxoxxo/tagave/commit/698c7abe))
- No new dependencies.

**All changes:** [v0.40.0...v0.40.1](https://github.com/xooxoxxo/tagave/compare/v0.40.0...v0.40.1)

## [v0.40.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.40.0) (2026-11-28)

**Minor release (0.39 → 0.40).** tagave reads the collection of an app you link in Settings › Connections, so the Discogs records your Music ID pass holds show up in tagave as "Discogs via Music ID".

### Before you update

- Nothing to do before this update. An existing link to another app shows "Collection" as available; turning it on asks you to approve once.

### New

- **A linked app's collection.** When you link a Music ID pass and approve "Collection", its Discogs records show on the Collection page and on the album page as "Discogs via Music ID" (from another tagave: "Via tagave"). A record removed there goes here on the next pull. These records are read-only in tagave. ([f739826a](https://github.com/xooxoxxo/tagave/commit/f739826a), [29951c4a](https://github.com/xooxoxxo/tagave/commit/29951c4a))
- **Counted once.** A record that your own Discogs link also holds is listed once, and an album counts as owned once across sources. A vinyl and a CD of the same album stay two records. ([756573a4](https://github.com/xooxoxxo/tagave/commit/756573a4))
- **Placed later.** A record that arrives before tagave knows its album is placed once tagave knows it, without asking Discogs again. ([ad6c885a](https://github.com/xooxoxxo/tagave/commit/ad6c885a))

### Privacy

- **Taken back when access goes.** Revoking or removing the link, the other app taking access back, or deleting the person removes every record that came from that link. ([f739826a](https://github.com/xooxoxxo/tagave/commit/f739826a), [756573a4](https://github.com/xooxoxxo/tagave/commit/756573a4))
- **Never passed on.** tagave never serves records it read from a linked app to other apps, so a record cannot go back and forth between two apps. ([f739826a](https://github.com/xooxoxxo/tagave/commit/f739826a))

### For self-hosters

- Migration `0098_mc_collection.sql` adds a link column to collection sources, one index and the functions that decide what is listed. It only adds.
- While Connections is off, these records show nowhere and their jobs do not run.
- No new dependencies.

**All changes:** [v0.39.1...v0.40.0](https://github.com/xooxoxxo/tagave/compare/v0.39.1...v0.40.0)

## [v0.39.1](https://github.com/xooxoxxo/tagave/releases/tag/v0.39.1) (2026-11-28)

**Patch release (0.39.0 → 0.39.1).** tagave now refuses four more cloud metadata addresses when it calls an app you linked in Settings › Connections.

### Before you update

- Nothing to do before this update.

### Fixed

- **Cloud metadata addresses are always refused.** The bundled Music Connections package moves to 0.2.2. A linked app whose address is, or resolves to, `100.100.100.200`, `fd00:ec2::254`, `168.63.129.16` or `192.0.0.192`, in any form including IPv4-mapped and NAT64, now fails with "address not allowed". Before, the first two passed as private addresses and the last two as public ones. ([29aba3bf](https://github.com/xooxoxxo/tagave/commit/29aba3bf), [121deba0](https://github.com/xooxoxxo/tagave/commit/121deba0))

### For self-hosters

- docs/security.md and docs/operations.md list the four addresses next to the others that are always refused.
- No migration and no new dependencies.

**All changes:** [v0.39.0...v0.39.1](https://github.com/xooxoxxo/tagave/compare/v0.39.0...v0.39.1)

## [v0.39.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.39.0) (2026-11-28)

**Minor release (0.38 → 0.39).** Existing writable installs on Linux move to the music share layout from 0.38 on their own, so every part starts while the NAS is off. Settings › Status warns when the music share may stop the computer starting, and Repair calls an offline folder with every part running healthy.

### Before you update

- Nothing to do before this update. Shortly after the update finishes, tagave checks whether this install can use the new layout and moves it if every check passes. Read-only installs, rootless Docker, snap Docker and Docker Desktop stay as they are.

### New

- **Existing installs move on their own.** A writable install whose music folder is a network share under `/mnt`, `/media` or `/srv` moves to the layout new installs got in 0.38, when every check the installer makes passes and everything else next to the share is a mount point. Only the file worker and the player restart. A refusal changes nothing and logs one line why. Repair, the update and `install-tagave.sh update` check again each time, so an install that becomes eligible later still moves. ([5a8319fb](https://github.com/xooxoxxo/tagave/commit/5a8319fb), [eca0c607](https://github.com/xooxoxxo/tagave/commit/eca0c607), [bbff364a](https://github.com/xooxoxxo/tagave/commit/bbff364a), [8d6e0910](https://github.com/xooxoxxo/tagave/commit/8d6e0910), [3ca2a6f4](https://github.com/xooxoxxo/tagave/commit/3ca2a6f4))
- **Player data stays.** The player's music folder changes, but songs keep their ids, so stars, playlists and tagave's track map stay as they were.
- **Settings › Status: "Music share at boot".** When the music share's fstab line has no `nofail`, the row says it "may stop this computer starting while the NAS is off", with the suggested line behind "?". A soft mount gets a "Music share mount: Mounted soft" note. ([40a0818f](https://github.com/xooxoxxo/tagave/commit/40a0818f), [c2e82389](https://github.com/xooxoxxo/tagave/commit/c2e82389), [6019a3ee](https://github.com/xooxoxxo/tagave/commit/6019a3ee))
- **Repair with the NAS off.** In the new layout, an offline music folder with every part running ends "All 5 parts running. The music folder is offline: its work waits and starts again when it's back." Repair no longer waits for the share. ([6eb95183](https://github.com/xooxoxxo/tagave/commit/6eb95183), [cb7529d6](https://github.com/xooxoxxo/tagave/commit/cb7529d6))

### Fixed

- **An update that cannot use the new layout keys** checks again without them, so it never fails over the move. ([3002e3b5](https://github.com/xooxoxxo/tagave/commit/3002e3b5))
- **The move never runs during a Repair or another update.** ([22754e01](https://github.com/xooxoxxo/tagave/commit/22754e01))

### For self-hosters

- **`cli.js music-layout`** shows what the move would do; `--apply` does it. To stay on the direct mount for good, set `TAGAVE_MUSIC_LAYOUT=direct` (the installer's `--music-direct` does this). How to undo a move is in docs/operations.md. ([22754e01](https://github.com/xooxoxxo/tagave/commit/22754e01), [18105dfe](https://github.com/xooxoxxo/tagave/commit/18105dfe))
- **The host checks** read the mount table, `/etc/fstab`, the parent folder's propagation and its names through fixed read-only commands. They never touch the music folder itself. ([5a8319fb](https://github.com/xooxoxxo/tagave/commit/5a8319fb), [22983985](https://github.com/xooxoxxo/tagave/commit/22983985))
- An install updated with an older local `install-tagave.sh` moves at the next Repair or update.
- No migration and no new dependencies.

**All changes:** [v0.38.0...v0.39.0](https://github.com/xooxoxxo/tagave/compare/v0.38.0...v0.39.0)

## [v0.38.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.38.0) (2026-11-27)

**Minor release (0.37 → 0.38).** On Linux, a writable install can now start every part while the NAS is off, and picks the music share up when it comes back, without a restart. Every other install keeps its music folder mounted as before.

### Before you update

- Nothing to do before this update. An existing install keeps its music folder mounted exactly as today, even when an older updater or an older copy of the installer runs the update.

### New

- **Every part starts with the NAS off (writable installs on Linux).** When the music folder is a network share under `/mnt`, `/media` or `/srv`, the installer can mount the folder above it instead. A share that is off at start no longer stops the file worker or the player, and when it comes back it shows up in the running parts. The installer lists what else that folder holds and asks first. ([cb2e324](https://github.com/xooxoxxo/tagave/commit/cb2e324), [a17aa71](https://github.com/xooxoxxo/tagave/commit/a17aa71), [4586100](https://github.com/xooxoxxo/tagave/commit/4586100))
- **Read-only installs keep the direct mount.** A share that reconnects while tagave runs would arrive writable in the new layout, so a read-only music folder stays mounted directly and stays read-only. The installer says so in one line. Rootless Docker, snap Docker and Docker Desktop keep the direct mount too. ([86a466d](https://github.com/xooxoxxo/tagave/commit/86a466d))
- **The music self-heal leaves the parts running** in the new layout: it mounts the share and restarts nothing. ([65a6d60](https://github.com/xooxoxxo/tagave/commit/65a6d60), [ecd70e3](https://github.com/xooxoxxo/tagave/commit/ecd70e3))

### Fixed

- **An update never changes how the music folder is mounted.** The mount's read-only or writable mode still comes from `TAGAVE_MUSIC_MODE`, so every earlier `.env` keeps its mount. ([18b2ff8](https://github.com/xooxoxxo/tagave/commit/18b2ff8), [e7d4838](https://github.com/xooxoxxo/tagave/commit/e7d4838))
- **The worker leaves `/mnt/music` alone** when it cannot read the mount table. ([e502a8a](https://github.com/xooxoxxo/tagave/commit/e502a8a))

### For self-hosters

- **Installer flags:** `--music-parent DIR` names the folder above the music share; `--music-direct` keeps the direct mount and is remembered until a run with `--music-parent`. ([cb2e324](https://github.com/xooxoxxo/tagave/commit/cb2e324), [86a466d](https://github.com/xooxoxxo/tagave/commit/86a466d))
- **fstab advice:** a music share line without `nofail` (or without `_netdev` for NFS and SMB) gets a suggested line once. tagave never edits fstab. ([cb2e324](https://github.com/xooxoxxo/tagave/commit/cb2e324))
- **New `.env` settings**, written by the installer only for the new layout: `TAGAVE_MUSIC_BIND_SOURCE`, `TAGAVE_MUSIC_BIND_TARGET`, `TAGAVE_MUSIC_NAME`, `TAGAVE_MUSIC_PROPAGATION`, `TAGAVE_PLAYER_BIND_TARGET`, `TAGAVE_PLAYER_MUSIC_FOLDER`. The player never purges missing songs.
- **The bare-metal worker unit** no longer requires the music mount at start.
- **Docs:** install.md (the two layouts, the flags, the recommended fstab line), operations.md (a share that goes offline) and security.md (what the folder above the share exposes). ([33ff507](https://github.com/xooxoxxo/tagave/commit/33ff507))
- **CI** tests the layout on a real NFS share with the NAS cut off. ([3e5a8c7](https://github.com/xooxoxxo/tagave/commit/3e5a8c7))
- No migration and no new dependencies. The Coolify, Dokploy, Unraid and Portainer templates keep the direct mount.

**All changes:** [v0.37.0...v0.38.0](https://github.com/xooxoxxo/tagave/compare/v0.37.0...v0.38.0)

## [v0.37.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.37.0) (2026-11-27)

**Minor release (0.36 → 0.37).** tagave now says when an album's files are offline, and Play no longer hangs on files it can't reach. Settings › Library shows each music folder's status and what waits for it.

### Before you update

- Nothing to do before this update.

### New

- **Albums say when their files are offline.** The list, the grid, search, the artist page and the album page show "Files offline" or "Some files offline" with the time the folder went away. On the album page, Play and Shuffle are off with "Can't play: the files are offline". ([88f15ac](https://github.com/xooxoxxo/tagave/commit/88f15ac), [9165358](https://github.com/xooxoxxo/tagave/commit/9165358), [eb9623b](https://github.com/xooxoxxo/tagave/commit/eb9623b))
- **Play skips offline files.** The queue leaves them out, and the player bar shows one toast for a run of skips: "Skipped 2 songs: their files are offline". Nothing waits on a file it can't reach. ([fafbb00](https://github.com/xooxoxxo/tagave/commit/fafbb00), [9165358](https://github.com/xooxoxxo/tagave/commit/9165358))
- **Settings › Library shows each folder's status:** Online, Offline since 14:02, Not connected since 14:02 or Checking. A Waiting row counts the tag writes, scans and other work that waits for the folder. Scan stays on and says the scan is queued. ([8d6d217](https://github.com/xooxoxxo/tagave/commit/8d6d217), [bb64eb6](https://github.com/xooxoxxo/tagave/commit/bb64eb6), [2361678](https://github.com/xooxoxxo/tagave/commit/2361678))
- **Waiting work says so.** Tag plans read "Waiting for the music folder", refresh on their own and can still be paused or cancelled. The Jobs page lists parked work as Waiting. Splits and tasks cut off by an outage read "Paused while the music folder is offline", and Continue stays off until the folder is back. The Playback page says when a player scan waits for a music folder. ([99f75ba](https://github.com/xooxoxxo/tagave/commit/99f75ba), [addf1bd](https://github.com/xooxoxxo/tagave/commit/addf1bd), [777b51a](https://github.com/xooxoxxo/tagave/commit/777b51a), [010af6f](https://github.com/xooxoxxo/tagave/commit/010af6f))

### Fixed

- **Rescan folder while offline** says the scan waits for the folder, and one Scan press is one Jobs entry. ([01b96f0](https://github.com/xooxoxxo/tagave/commit/01b96f0), [c2ffaa3](https://github.com/xooxoxxo/tagave/commit/c2ffaa3))
- **Retry** ignores a scan the offline folder cut off. ([7d7ab22](https://github.com/xooxoxxo/tagave/commit/7d7ab22))

### For self-hosters

- **Streams and cast links of offline files** answer 409 `files_offline` before Navidrome is asked. Album responses carry `filesOffline` and `offlineSince`. ([fafbb00](https://github.com/xooxoxxo/tagave/commit/fafbb00), [88f15ac](https://github.com/xooxoxxo/tagave/commit/88f15ac))
- No migration and no new settings.

**All changes:** [v0.36.0...v0.37.0](https://github.com/xooxoxxo/tagave/compare/v0.36.0...v0.37.0)

## [v0.36.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.36.0) (2026-11-27)

**Minor release (0.35 → 0.36).** A dead music share no longer freezes tagave's file work. Work that needs an offline music folder waits and comes back on its own, and nothing is marked missing while a folder is away.

### Before you update

- Nothing to do before this update.

### New

- **Every file call on the music folder has a deadline.** tagave runs it in a helper and gives up when the share stops answering, then starts a fresh helper and checks that folder at once. Audio tools and the tag writer get the same deadlines. A tool that keeps reading or writing is never cut off. ([b979d4f](https://github.com/xooxoxxo/tagave/commit/b979d4f), [7018dda](https://github.com/xooxoxxo/tagave/commit/7018dda), [6ae98e5](https://github.com/xooxoxxo/tagave/commit/6ae98e5), [144545f](https://github.com/xooxoxxo/tagave/commit/144545f), [4c51536](https://github.com/xooxoxxo/tagave/commit/4c51536), [3d8157c](https://github.com/xooxoxxo/tagave/commit/3d8157c), [42053cc](https://github.com/xooxoxxo/tagave/commit/42053cc))
- **Work waits for the music folder.** Tag writes, cover embeds and art fetches wait while the folder is offline and go on their own once it is back. A cut-off tag write is checked before it is tried again, so nothing is written twice. A paused or cancelled plan stays that way. ([fdf428f](https://github.com/xooxoxxo/tagave/commit/fdf428f), [15ab428](https://github.com/xooxoxxo/tagave/commit/15ab428), [f5d327e](https://github.com/xooxoxxo/tagave/commit/f5d327e), [0602e25](https://github.com/xooxoxxo/tagave/commit/0602e25))
- **Splits, moves, upgrades and Empty Trash pause** with "Paused while the music folder is offline" and wait for Continue. Move to Trash and Restore go on by themselves in the daily sweep. ([a9b5ef2](https://github.com/xooxoxxo/tagave/commit/a9b5ef2), [e29acb4](https://github.com/xooxoxxo/tagave/commit/e29acb4))
- **Scans skip offline folders** and never mark files missing or deleted while a folder is away. ([1c4ab6c](https://github.com/xooxoxxo/tagave/commit/1c4ab6c), [141db51](https://github.com/xooxoxxo/tagave/commit/141db51))

### Fixed

- **Trash is kept while a folder is not connected.** Its rows are never dropped, and Restore still works after an ordinary remount. ([1258e10](https://github.com/xooxoxxo/tagave/commit/1258e10), [70b8f10](https://github.com/xooxoxxo/tagave/commit/70b8f10))
- **One file that hangs on a working share** gets its own error after a few tries instead of holding up the rest. ([0c5ef3a](https://github.com/xooxoxxo/tagave/commit/0c5ef3a), [09a9f1f](https://github.com/xooxoxxo/tagave/commit/09a9f1f))
- **A player scan asked for while a folder is away** says it is waiting, and goes once the folder is back or once that folder is turned off or removed. ([ac1a10e](https://github.com/xooxoxxo/tagave/commit/ac1a10e))

### For self-hosters

- No migration and no new settings. The parked jobs table from 0.35 is now used.

**All changes:** [v0.35.0...v0.36.0](https://github.com/xooxoxxo/tagave/compare/v0.35.0...v0.36.0)

## [v0.35.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.35.0) (2026-11-27)

**Minor release (0.34 → 0.35).** tagave knows whether it can reach each music folder. The banner says since when a folder is offline, and a dead share can no longer freeze the file worker. Repair runs one at a time.

### Before you update

- **Going back to 0.34 means a restore.** This update changes the database (migration 0097). The updater takes a backup first and restores it on its own if the update fails; to return to 0.34 later, follow [Going back](https://github.com/xooxoxxo/tagave/blob/v0.35.0/docs/operations.md).

### New

- **Each music folder has a status:** online, offline or not connected. tagave checks every 30 seconds. It asks the share's server first and never touches the folder while the server is silent; otherwise it checks the folder in a helper it gives up on after 15 seconds, so a dead share can never freeze the file worker. Two bad checks in a row mark a folder offline, one good check brings it back, and a quick scan follows. ([cbf30ee](https://github.com/xooxoxxo/tagave/commit/cbf30ee), [38ef08c](https://github.com/xooxoxxo/tagave/commit/38ef08c), [0ca9ec8](https://github.com/xooxoxxo/tagave/commit/0ca9ec8), [578f3df](https://github.com/xooxoxxo/tagave/commit/578f3df), [742e846](https://github.com/xooxoxxo/tagave/commit/742e846))
- **The banner says since when:** "Music folder offline since 14:02", "Music folder not connected since 14:02", or "2 music folders offline", with the way to Music folders. It still shows to the owner only. ([9d89b31](https://github.com/xooxoxxo/tagave/commit/9d89b31), [0741c2f](https://github.com/xooxoxxo/tagave/commit/0741c2f), [ecf049d](https://github.com/xooxoxxo/tagave/commit/ecf049d))

### Fixed

- **The music self-heal acts only when the share's files are really gone.** A renamed folder, a new empty folder or an unreadable mount list no longer restarts parts. A heal rescans only the folders it was about. ([b266e37](https://github.com/xooxoxxo/tagave/commit/b266e37), [a96f238](https://github.com/xooxoxxo/tagave/commit/a96f238), [84f8675](https://github.com/xooxoxxo/tagave/commit/84f8675), [e37007b](https://github.com/xooxoxxo/tagave/commit/e37007b))
- **Folder checks never pile up:** a stuck check is never joined by a second one, an error the rules don't name reads offline, and a status change is kept until it is saved. ([343026e](https://github.com/xooxoxxo/tagave/commit/343026e), [68b5fae](https://github.com/xooxoxxo/tagave/commit/68b5fae), [53ae566](https://github.com/xooxoxxo/tagave/commit/53ae566), [c929dd0](https://github.com/xooxoxxo/tagave/commit/c929dd0))
- **One repair at a time:** the Repair button, the installer's repair and the music self-heal never run at once. A second one is told a repair is running. ([f18e224](https://github.com/xooxoxxo/tagave/commit/f18e224), [7355661](https://github.com/xooxoxxo/tagave/commit/7355661))
- **Ctrl-C on the installer's repair** still records the repair in the audit log, and the repair stops moving parts at once. ([f18e224](https://github.com/xooxoxxo/tagave/commit/f18e224), [7355661](https://github.com/xooxoxxo/tagave/commit/7355661))

### For self-hosters

- **A failed repair in the terminal** now says "Run the installer again with --repair". ([f18e224](https://github.com/xooxoxxo/tagave/commit/f18e224))
- **`GET /system/music-folder`** returns a list of folders with status, since and reason. It keeps `paths` for one more release. ([9d89b31](https://github.com/xooxoxxo/tagave/commit/9d89b31))
- **Migrations:** 0097 music folder status, and a parked jobs table that stays empty until a later release.
- The installer test runs about twice as fast. ([a228138](https://github.com/xooxoxxo/tagave/commit/a228138))

**All changes:** [v0.34.0...v0.35.0](https://github.com/xooxoxxo/tagave/compare/v0.34.0...v0.35.0)

## [v0.34.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.34.0) (2026-11-25)

**Minor release (0.33 → 0.34).** tagave repairs itself. An update no longer stalls on a part that won't stop or start, or on a music share that stopped answering. Settings › Updates gets a Repair button, and running the install command again repairs a broken install.

### Before you update

- **Make sure your music share answers.** This update runs on your current version (0.33.1 or older), which still stalls on a dead share. From 0.34.0 on, updates handle it.
- No database change in this release.

### New

- **Repair in Settings › Updates:** checks every part of tagave and fixes what it safely can. It starts parts that are down, and recreates or restarts a part that keeps stopping, once. It ends with one plain sentence; details are behind "?". It never deletes data, restores a backup or changes a setting. Repairs show in the audit log. ([f08bed9](https://github.com/xooxoxxo/tagave/commit/f08bed9), [fe51a8c](https://github.com/xooxoxxo/tagave/commit/fe51a8c), [f0bbf13](https://github.com/xooxoxxo/tagave/commit/f0bbf13), [9c224f4](https://github.com/xooxoxxo/tagave/commit/9c224f4), [8f9cd58](https://github.com/xooxoxxo/tagave/commit/8f9cd58), [4899f85](https://github.com/xooxoxxo/tagave/commit/4899f85))
- **A dead music share is waited out:** when the NAS doesn't answer, tagave names it ("Your music share at … doesn't answer") and keeps every other part running. It checks the share again every few minutes and starts the music parts on their own when it is back. ([02b97f5](https://github.com/xooxoxxo/tagave/commit/02b97f5), [6081fa2](https://github.com/xooxoxxo/tagave/commit/6081fa2), [97fffd4](https://github.com/xooxoxxo/tagave/commit/97fffd4), [9c60881](https://github.com/xooxoxxo/tagave/commit/9c60881))
- **Updates keep going:**
  - Parts stop and start one at a time, each with a time limit, so a stuck part is named instead of stalling the update for 20 minutes.
  - An update held up by a dead share keeps the new version, ends "held", and finishes on its own when the share is back.
  - After a restart of the computer, tagave finishes an interrupted update by itself.

  ([1568d18](https://github.com/xooxoxxo/tagave/commit/1568d18), [3f06431](https://github.com/xooxoxxo/tagave/commit/3f06431), [ef2802a](https://github.com/xooxoxxo/tagave/commit/ef2802a), [25e5310](https://github.com/xooxoxxo/tagave/commit/25e5310), [208a05f](https://github.com/xooxoxxo/tagave/commit/208a05f))

### Fixed

- **Safer rollback advice:** a failed update names only its own backup. It never advises a restore when the database did not change. ([9e24f03](https://github.com/xooxoxxo/tagave/commit/9e24f03), [3a9a67d](https://github.com/xooxoxxo/tagave/commit/3a9a67d), [36828ce](https://github.com/xooxoxxo/tagave/commit/36828ce))
- **The music self-heal** never touches a share that doesn't answer, and it obeys its off switch. ([efa04d5](https://github.com/xooxoxxo/tagave/commit/efa04d5), [2adb8e2](https://github.com/xooxoxxo/tagave/commit/2adb8e2), [6041fee](https://github.com/xooxoxxo/tagave/commit/6041fee))
- **Settings › Updates answers within seconds**, even when a part hangs. ([659173c](https://github.com/xooxoxxo/tagave/commit/659173c), [5c86e1a](https://github.com/xooxoxxo/tagave/commit/5c86e1a), [56d5da8](https://github.com/xooxoxxo/tagave/commit/56d5da8))
- **One update, module change or repair at a time.** ([1509c1e](https://github.com/xooxoxxo/tagave/commit/1509c1e), [8f39a4a](https://github.com/xooxoxxo/tagave/commit/8f39a4a), [996f840](https://github.com/xooxoxxo/tagave/commit/996f840))
- **Smaller fixes:**
  - the web app gets a 2 minute start limit;
  - the run log shows each part's stop and start;
  - part counts are right;
  - passwords are cleaned out of error text before it is shown;
  - plainer copy.

  ([e204b93](https://github.com/xooxoxxo/tagave/commit/e204b93), [8c733d7](https://github.com/xooxoxxo/tagave/commit/8c733d7), [fc0bde7](https://github.com/xooxoxxo/tagave/commit/fc0bde7), [5d40cc8](https://github.com/xooxoxxo/tagave/commit/5d40cc8), [ff8f8bf](https://github.com/xooxoxxo/tagave/commit/ff8f8bf), [047140c](https://github.com/xooxoxxo/tagave/commit/047140c), [9034201](https://github.com/xooxoxxo/tagave/commit/9034201), [611d420](https://github.com/xooxoxxo/tagave/commit/611d420), [5d61700](https://github.com/xooxoxxo/tagave/commit/5d61700), [a18fc69](https://github.com/xooxoxxo/tagave/commit/a18fc69))

### For self-hosters

- **Repair with the installer:**
  - Run the same one-line install command again. If parts are down, it asks "Repair it now?". Add `--repair` to repair without asking.
  - Exit codes: 0 repaired, 4 waiting for the music share, 5 needs you, 6 Docker doesn't answer.
  - Installs older than 0.34.0 have their parts started as before.

  ([792d70f](https://github.com/xooxoxxo/tagave/commit/792d70f), [1b128e1](https://github.com/xooxoxxo/tagave/commit/1b128e1), [b3b435f](https://github.com/xooxoxxo/tagave/commit/b3b435f))
- **The installer never hangs on a dead music share:** it names the share and starts nothing until it answers. ([87aa184](https://github.com/xooxoxxo/tagave/commit/87aa184), [483be94](https://github.com/xooxoxxo/tagave/commit/483be94))

**All changes:** [v0.33.1...v0.34.0](https://github.com/xooxoxxo/tagave/compare/v0.33.1...v0.34.0)

## [v0.33.1](https://github.com/xooxoxxo/tagave/releases/tag/v0.33.1) (2026-11-23)

**Patch release (0.33.0 → 0.33.1).** Settings say what they do: one name per switch, confirms before anything you can't take back, and no setting that saves differently from how it looks.

### Before you update

- **Nothing to do.** No database change in this release.

### Fixed

- **Allow writes:** a music folder's own switch is now "Allow writes", so it no longer shares a name with Tag writing's library-wide "Tag writes". Tag writing lists only the folders that will really be written. ([f513da5](https://github.com/xooxoxxo/tagave/commit/f513da5))
- **Rescan every** can be changed after a folder is added, and is at least 60 seconds. ([9d21e03](https://github.com/xooxoxxo/tagave/commit/9d21e03), [6dbeeb0](https://github.com/xooxoxxo/tagave/commit/6dbeeb0), [26480d3](https://github.com/xooxoxxo/tagave/commit/26480d3))
- **Asks first:** forgetting the Discogs token, AcoustID key, Jev key or sign-in client secret, cancelling an Autotagger run, revoking an invite link and "Use shared" now ask before they happen. ([aca8501](https://github.com/xooxoxxo/tagave/commit/aca8501))
- **Saving matches the page:** Leave alone sits inside Naming, whose Save covers it; the sign-in service's Join appears once the service is saved. ([73f7d1d](https://github.com/xooxoxxo/tagave/commit/73f7d1d), [36beefa](https://github.com/xooxoxxo/tagave/commit/36beefa))
- **One place for Last.fm:** Settings › Modules › Player keeps the server's Last.fm app key; your own Last.fm connection is in Your settings › Listening. ([dbab7ee](https://github.com/xooxoxxo/tagave/commit/dbab7ee))
- **Setup checklist** uses the same rows as Integrations and Add music folder. ([dd794d6](https://github.com/xooxoxxo/tagave/commit/dd794d6))
- **Editors** no longer see an Edit link to a page they can't open. ([fda1e36](https://github.com/xooxoxxo/tagave/commit/fda1e36))
- **Updates** shows Unknown, None or Not measured instead of a dash. ([b6153d7](https://github.com/xooxoxxo/tagave/commit/b6153d7))

**All changes:** [v0.33.0...v0.33.1](https://github.com/xooxoxxo/tagave/compare/v0.33.0...v0.33.1)

## [v0.33.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.33.0) (2026-11-21)

**Minor release (0.32 → 0.33).** Settings are redone: your own settings sit under your name, the server's under Settings, library upkeep in Library care, and every page uses one layout with one way of saving.

### Before you update

- **Nothing to do.** No database change in this release. Old settings addresses and bookmarks open their new pages.

### New

- **The sidebar names you at the top:** your name opens your menu, with Your settings and, for the owner, Settings. Care is listed in the sidebar, and the phone sheet matches. ([e76e242](https://github.com/xooxoxxo/tagave/commit/e76e242), [72a62c4](https://github.com/xooxoxxo/tagave/commit/72a62c4), [0fe2950](https://github.com/xooxoxxo/tagave/commit/0fe2950), [1188116](https://github.com/xooxoxxo/tagave/commit/1188116))
- **Your settings:** Account, Security and Appearance, plus Listening, DJ, Listen elsewhere and Connections when their module is on. ([6d6e667](https://github.com/xooxoxxo/tagave/commit/6d6e667), [7a3a9e3](https://github.com/xooxoxxo/tagave/commit/7a3a9e3))
- **Settings is the server's:** Library, Tag writing, Follow rules, People, Modules, Backups, Updates and Status, with a search across every group and row. ([3fd9924](https://github.com/xooxoxxo/tagave/commit/3fd9924))
- **Library care:** Autotagger, Genre mapping and Background activity are its tabs, and Maintenance sits in its header. ([ca64736](https://github.com/xooxoxxo/tagave/commit/ca64736), [3dfb0eb](https://github.com/xooxoxxo/tagave/commit/3dfb0eb))
- **Autotagger setup in Library care:** step 1 is the setup, in the order you fill it: decider, the machine or Jev, the spot-check gate, then Advanced. One Save, which waits for the Jev key when Jev is picked. Run stats move to step 2 and agreement to step 3. ([4ac870d](https://github.com/xooxoxxo/tagave/commit/4ac870d), [6de8c1f](https://github.com/xooxoxxo/tagave/commit/6de8c1f))
- **Modules:** one row per module with Off and On and Delete its data. A module that is off shows nowhere else in tagave. ([32cc56e](https://github.com/xooxoxxo/tagave/commit/32cc56e))
- **One settings layout and one way of saving:** a single choice saves as you change it; typed fields save with one Save per group, which shows ✓ Saved or Not saved. Help sits behind "?". ([4eaed34](https://github.com/xooxoxxo/tagave/commit/4eaed34), [e6e50e3](https://github.com/xooxoxxo/tagave/commit/e6e50e3), [2572bf1](https://github.com/xooxoxxo/tagave/commit/2572bf1), [debfd6b](https://github.com/xooxoxxo/tagave/commit/debfd6b), [f99bb6b](https://github.com/xooxoxxo/tagave/commit/f99bb6b))
- **Old addresses redirect:** every moved settings page, Jobs and the old Autotagger settings open their new home, keeping a picked job. ([3379fc2](https://github.com/xooxoxxo/tagave/commit/3379fc2))

### Fixed

- **Plain values instead of dashes:** an empty value reads as a word, such as Not checked, Unknown or Not mapped. ([4eaed34](https://github.com/xooxoxxo/tagave/commit/4eaed34))
- **Add music folder** keeps its Tag writes choice. ([b730080](https://github.com/xooxoxxo/tagave/commit/b730080))
- **Forget the phone password** reports ✓ Saved or Not saved. ([0ed71bb](https://github.com/xooxoxxo/tagave/commit/0ed71bb))
- **Keyboard:** the scrolling tables in the Autotagger, Genre mapping and Updates take focus. ([2dcad41](https://github.com/xooxoxxo/tagave/commit/2dcad41), [0580466](https://github.com/xooxoxxo/tagave/commit/0580466))
- **Links for people who aren't the owner:** an old Library care link sends a listener to Your settings, and links are checked for non-owners. ([236bd9d](https://github.com/xooxoxxo/tagave/commit/236bd9d), [aa2c094](https://github.com/xooxoxxo/tagave/commit/aa2c094))
- **Smaller fixes:** the identity row and phone sheet, the payload button's Show and Hide, the Integrations link, a settings heading that showed before its page, and the Account page's first group, now Profile. ([fcc90d2](https://github.com/xooxoxxo/tagave/commit/fcc90d2), [eeae365](https://github.com/xooxoxxo/tagave/commit/eeae365), [823179d](https://github.com/xooxoxxo/tagave/commit/823179d), [fde96ec](https://github.com/xooxoxxo/tagave/commit/fde96ec), [8e05367](https://github.com/xooxoxxo/tagave/commit/8e05367), [88b55d5](https://github.com/xooxoxxo/tagave/commit/88b55d5), [7711ba6](https://github.com/xooxoxxo/tagave/commit/7711ba6), [4dfe89f](https://github.com/xooxoxxo/tagave/commit/4dfe89f))

**All changes:** [v0.32.0...v0.33.0](https://github.com/xooxoxxo/tagave/compare/v0.32.0...v0.33.0)

## [v0.32.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.32.0) (2026-11-15)

**Minor release (0.31 → 0.32).** The autotagger gets its screens: a four-step tab in Library care and its settings in Settings › Modules. The album page shows who decided its match.

### Before you update

- **Nothing to do.** No database change in this release.

### New

- **Library care › Autotagger:** four steps, Decider, Run, Spot check and Accept, shown while the module is on.
  - **Decider:** the local model with Train again, or the Jev key, cap and payload preview. A Jev run waits until the payload is marked Seen.
  - **Run:** In review, Weak, unidentified or Backtest; state, spent, projected, and the reason for a pause, with Resume and Cancel.
  - **Spot check:** your files beside the picked release, with Correct, Wrong and Unsure (keys C, W and U). A gate per band opens once its error bound is under your limit.
  - **Accept:** a preview with what cannot be undone and the nights the enrichment takes, then one undoable batch.
  - **Past runs and batches:** pick a run, or undo a batch. ([a00f850](https://github.com/xooxoxxo/tagave/commit/a00f850))
- **Settings › Modules › Autotagger:** Off/On, decider, key, model, monthly cap, maximum error rate, request limit, prices, spend and agreement per band. ([b734bab](https://github.com/xooxoxxo/tagave/commit/b734bab))
- **Who decided a match:** the album page shows it in the Identification fact and on the Activity tab. ([bbcf8d1](https://github.com/xooxoxxo/tagave/commit/bbcf8d1))

**All changes:** [v0.31.0...v0.32.0](https://github.com/xooxoxxo/tagave/compare/v0.31.0...v0.32.0)

## [v0.31.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.31.0) (2026-11-14)

**Minor release (0.30 → 0.31).** On a desktop, your profile and its pages now sit at the foot of the sidebar, above a full-width player bar. Matching compares barcodes and accented titles more fairly. The groundwork for an autotagger ships switched off.

### Before you update

- **Going back to 0.30 means a restore.** This update changes the database (migrations 0092–0096, autotagger migrations 0001–0002 and books migration 0001). The updater takes a backup first and restores it on its own if the update fails. To return to 0.30 later, follow [Going back](https://github.com/xooxoxxo/tagave/blob/v0.31.0/docs/operations.md).
- **The first start can take longer on a big library.** Migration 0092 records, for every track and album, whether its title and year came from the file's tags.

### New

- **Profile in the sidebar (desktop):** the player bar now spans the whole window, and the sidebar always ends just above it. At the foot of the sidebar are Listening, Library care (with its count), Tag changes and Settings, then the Light/Dark/Auto control and your name. Your name opens Account; the icon beside it signs you out. It works the same with the sidebar set to Always, Auto-hide or pinned. Tablet and phone keep the menu you open with a press. ([3c8882a](https://github.com/xooxoxxo/tagave/commit/3c8882a))
- **Who decided a match:** each match now records whether you, your auto-accept rules or a model accepted it. ([f5bf686](https://github.com/xooxoxxo/tagave/commit/f5bf686))
- **Matching evidence:** identifying an album now stores what each candidate was scored on, including AcoustID coverage. ([162c41c](https://github.com/xooxoxxo/tagave/commit/162c41c))
- **Autotagger (off, no screen yet):** the server side of an optional module that decides which release an album matches, with a model that runs on this machine or with TypeSafe's Jev under a monthly spend cap. Its accepts go in undoable batches with spot checks. It stays off, and its screen comes in a later release. ([9943b93](https://github.com/xooxoxxo/tagave/commit/9943b93))

### Changed

- **Barcodes count in the match score:** barcodes are compared in normalised form, so spaces and dashes no longer make two equal barcodes differ, and a real barcode mismatch now lowers a candidate's score. Auto-accept may decide some albums differently from before. ([631260d](https://github.com/xooxoxxo/tagave/commit/631260d), [a947de1](https://github.com/xooxoxxo/tagave/commit/a947de1))
- **Accents and other scripts:** Latin accents fold before titles are compared ("Café" matches "Cafe"). Titles in other scripts are compared as written and never count against a match. ([acf137e](https://github.com/xooxoxxo/tagave/commit/acf137e), [25c4de4](https://github.com/xooxoxxo/tagave/commit/25c4de4))

### Fixed

- **Accepting a match** locks the release it points to, so a relink running at the same time can't leave the match on the wrong release. ([6dcbb74](https://github.com/xooxoxxo/tagave/commit/6dcbb74), [36fa6d6](https://github.com/xooxoxxo/tagave/commit/36fa6d6))
- **Run again on auto-accept** runs your auto-accept rules again. ([679f3b5](https://github.com/xooxoxxo/tagave/commit/679f3b5))

### For self-hosters

- **Migrations:** 0092 matching evidence, 0093 match provenance, 0094 identity facet provenance, 0095 decider batches, 0096 libraries app, autotagger 0001 autotagger, autotagger 0002 decider models, books 0001 books. The autotagger and books tables are created on every install and stay empty until those are turned on.
- **Books (in development):** epub, pdf and cbz libraries exist only behind `TAGAVE_DEV_APPS=books`. Leave it unset. ([75298d2](https://github.com/xooxoxxo/tagave/commit/75298d2))

**All changes:** [v0.30.2...v0.31.0](https://github.com/xooxoxxo/tagave/compare/v0.30.2...v0.31.0)

## [v0.30.2](https://github.com/xooxoxxo/tagave/releases/tag/v0.30.2) (2026-11-13)

**Patch release (0.30.0 → 0.30.2).** The auto-hide sidebar opens between the top bar and the player bar, and the Drop pool sees folder changes at once. 0.30.1 was tagged but never published; this release carries its changes.

### Before you update

- **Nothing to do.** No database change in this release.

### Fixed

- **Auto-hide sidebar:** it opens between the page's top bar and the player bar, so both stay whole. Pointing at either bar no longer opens it. ([77e4ad0](https://github.com/xooxoxxo/tagave/commit/77e4ad0))
- **Pin shortcut removed:** ⌘\ / Ctrl+\ is gone, since password managers use it. The Pin button stays. ([77e4ad0](https://github.com/xooxoxxo/tagave/commit/77e4ad0))
- **Drop pool folders:** adding, editing or removing a library folder updates the Drop pool's folder choices without a reload. ([dca0447](https://github.com/xooxoxxo/tagave/commit/dca0447))

**All changes:** [v0.30.0...v0.30.2](https://github.com/xooxoxxo/tagave/compare/v0.30.0...v0.30.2)

## [v0.30.1](https://github.com/xooxoxxo/tagave/releases/tag/v0.30.1) (2026-11-13)

**Patch release (0.30.0 → 0.30.1).** The auto-hide sidebar opens between the top bar and the player bar, and the Drop pool sees folder changes at once.

### Before you update

- **Nothing to do.** No database change in this release.

### Fixed

- **Auto-hide sidebar:** it opens between the page's top bar and the player bar, so both stay whole. Pointing at either bar no longer opens it. ([77e4ad0](https://github.com/xooxoxxo/tagave/commit/77e4ad0))
- **Pin shortcut removed:** ⌘\ / Ctrl+\ is gone, since password managers use it. The Pin button stays. ([77e4ad0](https://github.com/xooxoxxo/tagave/commit/77e4ad0))
- **Drop pool folders:** adding, editing or removing a library folder updates the Drop pool's folder choices without a reload. ([dca0447](https://github.com/xooxoxxo/tagave/commit/dca0447))

**All changes:** [v0.30.0...v0.30.1](https://github.com/xooxoxxo/tagave/compare/v0.30.0...v0.30.1)

## [v0.30.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.30.0) (2026-11-11)

**Minor release (0.29 → 0.30).** An auto-hide sidebar for the desktop that slides in when you reach for it.

### Before you update

- **Nothing to do.** No database change in this release. The sidebar stays always visible until you choose Auto-hide.

### New

- **Settings › Appearance › Sidebar: Always | Auto-hide.** With Auto-hide on a desktop, the sidebar is hidden and the page uses the whole width; a faint accent mark sits on the left edge. Rest the pointer where the sidebar lives and it slides over the page; it leaves when the pointer does. The page doesn't move, and its own left-edge controls keep working. Tab into it to show it, Escape to hide it. Pin (or ⌘\ / Ctrl+\) keeps it in place, and the pin is remembered. Phones, tablets and touch screens keep their usual navigation. ([ab5d293](https://github.com/xooxoxxo/tagave/commit/ab5d293), [43f4f02](https://github.com/xooxoxxo/tagave/commit/43f4f02), [7376335](https://github.com/xooxoxxo/tagave/commit/7376335), [89224b5](https://github.com/xooxoxxo/tagave/commit/89224b5))

**All changes:** [v0.29.1...v0.30.0](https://github.com/xooxoxxo/tagave/compare/v0.29.1...v0.30.0)

## [v0.29.1](https://github.com/xooxoxxo/tagave/releases/tag/v0.29.1) (2026-11-10)

**Patch release (0.29.0 → 0.29.1).** Splits, split-first tagging and cover lookups run again, and the album page, sidebar and notices look the way they did in 0.27.

### Before you update

- **Nothing to do.** No database change in this release.
- **Albums stuck at "Finding cut points" or "Cover art lookup queued…" recover by themselves** when the file worker starts after the update: their analysis or lookup is queued again. A split, Tag plan apply or Empty Trash that a stopped worker cut off shows as interrupted, with Continue.

### Fixed

- **Splits, split-first tagging and cover lookups no longer hang.** Every maintenance job was sent with the same empty key on queues that allow one waiting and one running job per key, so a second album's cut points were refused and a job left by a stopped worker blocked the rest for hours. Each job now has its own key, and a test fails if one goes out without it. ([01bb417](https://github.com/xooxoxxo/tagave/commit/01bb417), [8724014](https://github.com/xooxoxxo/tagave/commit/8724014), [1bb1574](https://github.com/xooxoxxo/tagave/commit/1bb1574))
- **The album header is plain text again:** "Jazz · 1984", the title, the artist, then "5 tracks · 45 min · FLAC 16-bit/44.1 kHz", with no boxes or labels. ([6b0e179](https://github.com/xooxoxxo/tagave/commit/6b0e179))
- **The desktop sidebar is always there again**, with no edge tab. On phones the desktop sidebar no longer draws inside album and artist pages. ([a7d34ab](https://github.com/xooxoxxo/tagave/commit/a7d34ab))
- **The disk and music folder notices are one plain line**, such as "Disk 90% full · 10.6 GB free · Storage". Settings › Storage keeps the full text. ([b3b36ac](https://github.com/xooxoxxo/tagave/commit/b3b36ac), [1602dad](https://github.com/xooxoxxo/tagave/commit/1602dad))
- **The Maintenance inspector scrolls only when it must:** the wheel over it scrolls the page again, and long issue labels wrap with the action on the first line. ([bebc833](https://github.com/xooxoxxo/tagave/commit/bebc833))
- **Backups and Physical collection lose their explanatory sentences,** and "Tagave" is "tagave" again. ([234e537](https://github.com/xooxoxxo/tagave/commit/234e537))

**All changes:** [v0.29.0...v0.29.1](https://github.com/xooxoxxo/tagave/compare/v0.29.0...v0.29.1)

## [v0.29.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.29.0) (2026-11-09)

**Minor release (0.28 → 0.29).** Set a backup cadence, listen from an exact split point, and make the album view your own.

### New

- **Backup schedules.** Choose Nightly, Daily, Weekly, or Off. Open the schedule from Storage. [Changes](https://github.com/xooxoxxo/tagave/commit/7e062220)
- **Split review.** Hear the source from a proposed cut, adjust it, and check progress after closing the drawer. [Changes](https://github.com/xooxoxxo/tagave/commit/7e062220)
- **Embedded artwork.** Use a local cover image from Maintenance when tag writes are enabled. Tagave checks the audio before replacing the file. [Changes](https://github.com/xooxoxxo/tagave/commit/7e062220)
- **Album widgets and waves.** Choose where details appear and enable cover-coloured waves below short albums. [Changes](https://github.com/xooxoxxo/tagave/commit/7e062220)

### Fixed

- **Album browsing.** Keep the artist link when opening a tag-matched album from that artist, group genre filters across letter case, and show ownership and formats more clearly. [Changes](https://github.com/xooxoxxo/tagave/commit/7e062220)
- **Playback and FLAC upgrades.** Show a request reference for playback failures and explain which Lidarr profile blocks an upgrade before it starts. [Changes](https://github.com/xooxoxxo/tagave/commit/7e062220)
- **Navigation and Tag Plans.** Reveal the desktop sidebar at the left edge. See which Tag Plan step is running and how many files it has processed. [Changes](https://github.com/xooxoxxo/tagave/commit/7e062220)

[Compare v0.28.0 and v0.29.0](https://github.com/xooxoxxo/tagave/compare/v0.28.0...v0.29.0)

## [v0.28.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.28.0) (2026-11-08)

**Minor release (0.27 → 0.28).** File maintenance can recover after a worker interruption, and owned albums can upgrade to FLAC through Lidarr.

**Requires attention:** If your file worker is stalled with an old Empty Trash request queued, stop the old workers before updating with the installer. Keep old workers stopped if the update fails.

### Before you update

- Tagave backs up the database before it adds task tracking. Old Empty Trash requests have no saved file list, so the new worker skips them. [Changes](https://github.com/xooxoxxo/tagave/commit/24574ad6)

### New

- **Upgrade to FLAC** downloads through Lidarr and verifies the edition before replacing the album. It needs a mapped drop pool and a FLAC-only profile. The original stays recoverable. [Changes](https://github.com/xooxoxxo/tagave/commit/24574ad6)
- **Empty Trash** shows the confirmed selection and progress. Cancel stops before the next file. [Changes](https://github.com/xooxoxxo/tagave/commit/24574ad6)

### Fixed

- **File worker stalls.** Bound a DJ tempo loop and report file worker health separately. Split and cover lookups show when the worker is unavailable. [Changes](https://github.com/xooxoxxo/tagave/commit/24574ad6)
- **Album splits** verify and save their staged tracks before moving the original. You can continue after an interruption from the Split sheet or Tag Plan. [Changes](https://github.com/xooxoxxo/tagave/commit/24574ad6)
- **Desktop sidebar and Lidarr.** Keep the account row visible in short windows. Eligible missing album cards now show Get from Lidarr. [Changes](https://github.com/xooxoxxo/tagave/commit/24574ad6)

[Compare v0.27.0 and v0.28.0](https://github.com/xooxoxxo/tagave/compare/v0.27.0...v0.28.0)

## [v0.27.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.27.0) (2026-11-05)

**Minor release (0.26 → 0.27).** The drop pool works on installs with two workers, and Lidarr links up to it by itself.

### Before you update

- **Nothing to do.** No database change in this release.
- **If you turned the drop pool on before:** its folder was made in the wrong worker and never on your music share. Within two minutes of the update tagave makes it on the share, and Settings › Library › Drop pool reads "Ready".

### New

- **Lidarr uses the drop pool by itself.** With the pool on, Settings › Modules › Lidarr has Use the drop pool (On): tagave adds the pool folder to Lidarr as a root folder and picks it, with your quality and metadata profiles. ([af76c5e](https://github.com/xooxoxxo/tagave/commit/af76c5e), [8841508](https://github.com/xooxoxxo/tagave/commit/8841508))
- **Path mapping.** "Lidarr sees the music folder as" maps the path inside Lidarr's container to tagave's music folder, the same idea as the arr apps' remote path mappings. ([af76c5e](https://github.com/xooxoxxo/tagave/commit/af76c5e))
- **A reach line.** "Lidarr can write here", "Lidarr can't see this folder: mount the music share into Lidarr's container at …" with the exact path, or "Lidarr can see it but can't write". It checks again every minute until Lidarr can write, and your old root folder stays picked until then. ([af76c5e](https://github.com/xooxoxxo/tagave/commit/af76c5e))

### Fixed

- **The drop pool runs where the music is.** Its scan ran on the identify worker, which has no music folder, so the pool folder was made inside that container and stayed empty. It now runs on the file worker, and a test fails if a job that touches the music folder is ever routed elsewhere. ([9d99472](https://github.com/xooxoxxo/tagave/commit/9d99472))
- **No pool folder where the music folder isn't.** The pool makes its folder only where the library's files are; otherwise Drop pool reads "Can't reach the music folder" or "Folder missing". ([9765329](https://github.com/xooxoxxo/tagave/commit/9765329))

### Known limits

- **Lidarr's container still needs the music share mounted**; tagave can't change another app's container. The reach line names the path to mount.

**All changes:** [v0.26.0...v0.27.0](https://github.com/xooxoxxo/tagave/compare/v0.26.0...v0.27.0)

## [v0.26.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.26.0) (2026-11-05)

**Minor release (0.25 → 0.26).** Tag an album in one step, a one-file FLAC splits as part of tagging, Maintenance becomes an inspector, and Library care keeps up with every change.

### Before you update

- **Going back to 0.25 means a restore.** This update changes the database (migration 0089). The updater takes a backup first and restores it on its own if the update fails; to return to 0.25 later, follow [Going back](https://github.com/xooxoxxo/tagave/blob/v0.26.0/docs/operations.md).
- **Library care checks itself again after the update.** When the worker starts, it rechecks every album's missing tracks and duplicates, so albums left stale before (such as an album you treated as one) put themselves right.

### New

- **Tag in one step.** Tag opens one sheet that already holds a new plan, the matched release and your saved tag settings. Preview takes you straight to the plan. Release, Fields, Paths, Name and the plan to add to sit in rows you open only to change them. With no match, the sheet offers Pick a release. ([2e1aca3](https://github.com/xooxoxxo/tagave/commit/2e1aca3))
- **A one-file album splits as part of tagging.** When one FLAC holds a whole album, the sheet says so ("One file holds the whole album. Tagging splits it into 11 tracks first.") with Split first Off/On. Apply splits the file, then tags the new tracks with the plan's values. Low-confidence cuts are shown for you to check first, and Revert puts the original file back. Only the owner can apply, resume or revert a plan that splits. ([7355558](https://github.com/xooxoxxo/tagave/commit/7355558), [8043a65](https://github.com/xooxoxxo/tagave/commit/8043a65), [1ce1bfd](https://github.com/xooxoxxo/tagave/commit/1ce1bfd), [5949006](https://github.com/xooxoxxo/tagave/commit/5949006), [f5f88b9](https://github.com/xooxoxxo/tagave/commit/f5f88b9))
- **Maintenance is an inspector.** On a desktop, a sidebar beside the album holds its state, To fix with a progress meter, the songs you picked, the tools (Tag…, Move songs…, Match to a release, Rescan folder) and the sections. Issues open in place and tick off when fixed. Below 1024 px it is one "To fix" row that opens a sheet, with a floating bar while you pick songs. ([a4f11b2](https://github.com/xooxoxxo/tagave/commit/a4f11b2), [4b3b927](https://github.com/xooxoxxo/tagave/commit/4b3b927), [ff5e91a](https://github.com/xooxoxxo/tagave/commit/ff5e91a))

### Fixed

- **Library care keeps up.** Treat as one album, split back, moves, splits, deletions, rescans, tag plans and review decisions now recheck the albums they touched at once, and the page refreshes by itself. Before, an album you completed could show tracks missing until the next night. ([b96ce4e](https://github.com/xooxoxxo/tagave/commit/b96ce4e), [36ee5f4](https://github.com/xooxoxxo/tagave/commit/36ee5f4), [76c94e0](https://github.com/xooxoxxo/tagave/commit/76c94e0), [bf1d0e7](https://github.com/xooxoxxo/tagave/commit/bf1d0e7), [995399a](https://github.com/xooxoxxo/tagave/commit/995399a))

### Known limits

- **A FLAC with a cue sheet inside it** is recognised as one file but not split yet.

### For self-hosters

- **Migrations:** 0089 (a tag plan's split).

**All changes:** [v0.25.0...v0.26.0](https://github.com/xooxoxxo/tagave/compare/v0.25.0...v0.26.0)

## [v0.25.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.25.0) (2026-11-05)

**Minor release (0.24 → 0.25).** An equalizer glow that flows with the music, a clearer "Playing on" strip that opens your devices, and a new tagave.app.

### Before you update

- **Nothing to do.** No database change in this release.

### New

- **A new tagave.app.** The six highlights come first, then a section for each area: identify, tag, organize, collect, listen and DJ. The questions are updated for the player, file moves and Lidarr. ([e7c008b](https://github.com/xooxoxxo/tagave/commit/e7c008b))

### Fixed

- **The equalizer glow flows.** It is one soft wash of light that swells with the music, never separate bars. The light drifts slowly, so it keeps moving on a held note. ([41f23b9](https://github.com/xooxoxxo/tagave/commit/41f23b9))
- **"Playing on …" sits above the player bar.** It is a thin band in the accent colour, with its text centred, and the bar keeps its height. Select it to open your devices. ([41f23b9](https://github.com/xooxoxxo/tagave/commit/41f23b9))

**All changes:** [v0.24.0...v0.25.0](https://github.com/xooxoxxo/tagave/compare/v0.24.0...v0.25.0)

## [v0.24.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.24.0) (2026-11-05)

**Minor release (0.23 → 0.24).** A DJ add-on: Simple mode mixes your queue by itself, Advanced mode gives you two decks to mix.

### Before you update

- **Going back to 0.23 means a restore.** This update changes the database (migrations 0086 and 0087). The updater takes a backup first and restores it on its own if the update fails; to return to 0.23 later, follow [Going back](https://github.com/xooxoxxo/tagave/blob/v0.24.0/docs/operations.md).
- **DJ is off until you turn it on** in Settings › Modules › DJ. Off, the player works exactly as before.

### New

- **DJ module.** Once on, tagave measures each song's tempo, first beat, silent start and end, and waveform in the background, one at a time, songs in a queue first. Nothing leaves your server; a re-tag doesn't measure again. ([e4f8392](https://github.com/xooxoxxo/tagave/commit/e4f8392), [e4ee5dd](https://github.com/xooxoxxo/tagave/commit/e4ee5dd), [926f2f5](https://github.com/xooxoxxo/tagave/commit/926f2f5), [cb2d001](https://github.com/xooxoxxo/tagave/commit/cb2d001))
- **Simple mode: the queue mixes itself.** Per person in Settings › Modules › DJ: Crossfade Off / Fixed / Auto, Length, Beat-aligned and Gapless albums. Auto fades where the music ends and brings the next song in where it starts; Beat-aligned lands the fade on the beat and starts the next song at the current tempo, easing back to its own over 8 bars. Songs of one album keep playing gapless. A "Mix" chip shows in the bar during a fade. ([b4f5954](https://github.com/xooxoxxo/tagave/commit/b4f5954), [cc39766](https://github.com/xooxoxxo/tagave/commit/cc39766), [ce811b5](https://github.com/xooxoxxo/tagave/commit/ce811b5), [0c5edbf](https://github.com/xooxoxxo/tagave/commit/0c5edbf))
- **Advanced mode: two decks.** The DJ key in Now playing (or `/dj` in ⌘K) opens two decks with a waveform, BPM, Play, Cue, Pitch and Sync, a Filter, a 3-band EQ with kills and Echo on each, and a crossfader. The next song loads into the free deck by itself, and Auto mix does the transitions for you. What you hear is your Now playing, scrobbles included; leaving the view hands the playing song back to the player. ([5d1f659](https://github.com/xooxoxxo/tagave/commit/5d1f659), [ac89017](https://github.com/xooxoxxo/tagave/commit/ac89017), [0fdb1f5](https://github.com/xooxoxxo/tagave/commit/0fdb1f5), [a5c8fee](https://github.com/xooxoxxo/tagave/commit/a5c8fee))

### Known limits

- **Not in the home-screen app on iPhone or iPad,** where mixing would stop music playing in the background; it says "Not on this device".
- **Not while casting** or while another of your devices plays: the device that plays decides.

### For self-hosters

- **Migrations:** 0086 (DJ track analysis), 0087 (DJ settings per person).
- **The files worker** measures songs with ffmpeg at low priority, one at a time, while the DJ module is on.

**All changes:** [v0.23.0...v0.24.0](https://github.com/xooxoxxo/tagave/compare/v0.23.0...v0.24.0)

## [v0.23.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.23.0) (2026-11-04)

**Minor release (0.22 → 0.23).** Like songs, albums and artists, with Liked songs and Liked filters, kept in step with your player's stars.

### Before you update

- **Going back to 0.22 means a restore.** This update changes the database (migration 0085). The updater takes a backup first and restores it on its own if the update fails; to return to 0.22 later, follow [Going back](https://github.com/xooxoxxo/tagave/blob/v0.23.0/docs/operations.md).
- **Your player's stars become likes.** With the player module on and your own player account, the first sync brings the songs, albums and artists you starred in Subsonic apps in as likes, and your likes go out as stars. Tracks your reviews marked as favourites are starred already, so they arrive as liked songs too.

### New

- **Likes.** A heart on the player bar, Now playing, song rows, every song menu, the album header, album cards and the artist header. Albums are liked as the release, so every edition shows as liked; liked songs survive a rescan, Move to album and Split. ([dad4e81](https://github.com/xooxoxxo/tagave/commit/dad4e81), [115ad55](https://github.com/xooxoxxo/tagave/commit/115ad55), [227b31f](https://github.com/xooxoxxo/tagave/commit/227b31f))
- **Liked songs:** in the sidebar, the phone menu and first on Playlists, newest first, with Play and Shuffle. ([115ad55](https://github.com/xooxoxxo/tagave/commit/115ad55))
- **Liked filter** on Albums and Artists, working with every other filter and saved views; liked results carry a small heart in ⌘K. ([115ad55](https://github.com/xooxoxxo/tagave/commit/115ad55))
- **Stars and loves.** Likes and your player's stars stay in step both ways (the newer change wins), so Subsonic apps show the same hearts. A liked song is sent as a love to Last.fm and ListenBrainz; Settings › Modules › Player › Loves turns that off per account. ([dad4e81](https://github.com/xooxoxxo/tagave/commit/dad4e81))

### Improved

- **Turning a module off** asks with an Off | On "Delete its data" and a "Kept · …" or "Deleted · …" line; the key turns red only when it will delete. ([5c34823](https://github.com/xooxoxxo/tagave/commit/5c34823))
- **Settings › Updates** says "Updating" while an update settles and "Older build" after, instead of "lagging". ([267f027](https://github.com/xooxoxxo/tagave/commit/267f027))
- **The selected pill** of switches and tabs has the same edge all round. ([e7a78ef](https://github.com/xooxoxxo/tagave/commit/e7a78ef))

### For self-hosters

- **Migrations:** 0085 (likes).
- **Outside services:** with a scrobbling account linked, a liked or unliked song is sent as a love to Last.fm (`track.love`) and as feedback to ListenBrainz.

**All changes:** [v0.22.0...v0.23.0](https://github.com/xooxoxxo/tagave/compare/v0.22.0...v0.23.0)

## [v0.22.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.22.0) (2026-11-04)

**Minor release (0.21 → 0.22).** Albums land where your naming rules say, a drop pool brings downloads in, music plays in one place across your devices, ⌘K learns scopes and commands, and artist pages show similar artists.

### Before you update

- **Going back to 0.21 means a restore.** This update changes the database (migrations 0081 and 0084). The updater takes a backup first and restores it on its own if the update fails; to return to 0.21 later, follow [Going back](https://github.com/xooxoxxo/tagave/blob/v0.22.0/docs/operations.md).
- **The page search is a ⌘K chip.** Type `@artist`, `@album` or `@song` to narrow, or `/` for commands.

### New

- **Naming rules.** Settings › Library › Naming holds a folder and a file template, read from your library the first time (for example `{initial}/{albumartist}/[{year} - ]{album}` and `[{disc}-][{track:02} - ]{title}`), with rows for soundtracks and compilations and a Leave alone list (by default folders starting with `#`, and `_duplicates`). A tag plan shows each file's new path; Apply writes the tags, then moves the album and its covers, cue and logs, never over a file. Reverting the plan undoes the move. Library care › Organize lists albums in the wrong folder or with the wrong names. ([3f25e0c](https://github.com/xooxoxxo/tagave/commit/3f25e0c), [a7b24ab](https://github.com/xooxoxxo/tagave/commit/a7b24ab), [1d7ff55](https://github.com/xooxoxxo/tagave/commit/1d7ff55), [03472b3](https://github.com/xooxoxxo/tagave/commit/03472b3), [4373751](https://github.com/xooxoxxo/tagave/commit/4373751), [95b0bb9](https://github.com/xooxoxxo/tagave/commit/95b0bb9), [f76a2c0](https://github.com/xooxoxxo/tagave/commit/f76a2c0))
- **Drop pool.** Turn it on in Settings › Library and drop album folders into it (by default `_Inbox` in your music folder). Once a folder has stopped changing for 2 minutes, tagave identifies it: a confident match is tagged and moved to its rule path; anything else waits in Library care › Inbox with Accept, Pick release… and Skip. An album you already have asks Replace, Keep both or Skip. Lidarr can download into the pool. ([03472b3](https://github.com/xooxoxxo/tagave/commit/03472b3), [4c4ce4c](https://github.com/xooxoxxo/tagave/commit/4c4ce4c))
- **Play in one place.** Pressing play on one of your devices quiets the others, which show "Playing on <device>" and control it: play, pause, skip, seek and volume. The Devices key moves playback to another device or brings it here. Strictly per person. ([84832c8](https://github.com/xooxoxxo/tagave/commit/84832c8), [8775eda](https://github.com/xooxoxxo/tagave/commit/8775eda), [43d92da](https://github.com/xooxoxxo/tagave/commit/43d92da))
- **Similar artists** on the artist page, from ListenBrainz (and Last.fm when a key is set): those in your library first, to open and play; the rest with Listen elsewhere and Follow. Only artist MusicBrainz ids leave your server; Settings › Modules turns it off. ([0d738f7](https://github.com/xooxoxxo/tagave/commit/0d738f7), [3cbdd16](https://github.com/xooxoxxo/tagave/commit/3cbdd16), [4ba410d](https://github.com/xooxoxxo/tagave/commit/4ba410d), [a6751da](https://github.com/xooxoxxo/tagave/commit/a6751da))

### Improved

- **⌘K:** `@artist`, `@album`, `@song`, `@playlist` and `@label` narrow the results to one kind as a chip; `/play`, `/queue`, `/shuffle`, `/go` and `/theme` act on the highlighted result. ([0ecbdc4](https://github.com/xooxoxxo/tagave/commit/0ecbdc4), [0d4016f](https://github.com/xooxoxxo/tagave/commit/0d4016f))
- **Back keeps your place:** scroll, letter, sort, filters and view on Albums, Artists, an artist's albums and Playlists. ([847183f](https://github.com/xooxoxxo/tagave/commit/847183f))
- **Deleting the album or playlist you're on** goes back to where you came from; Undo still works. ([2dac7d2](https://github.com/xooxoxxo/tagave/commit/2dac7d2))
- **Artist page:** a three-line bio up top; other names, dates and links move to About, below the albums. ([cd3c0e8](https://github.com/xooxoxxo/tagave/commit/cd3c0e8))

### Fixed

- **Cast links** accept only the exact spelling of their signature. ([0f8aa2b](https://github.com/xooxoxxo/tagave/commit/0f8aa2b))

### For self-hosters

- **Migrations:** 0081 (move kinds, plan paths, drop pool), 0084 (similar artists).
- **Outside services:** similar artists asks ListenBrainz (and Last.fm with your key) by artist MusicBrainz id, about once a second at most, refreshed weekly.
- **A drop pool on its own mount** needs a compose change; see the docs.

**All changes:** [v0.21.0...v0.22.0](https://github.com/xooxoxxo/tagave/compare/v0.21.0...v0.22.0)

## [v0.21.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.21.0) (2026-11-04)

**Minor release (0.20 → 0.21).** Collaborative playlists, casting to speakers and TVs, moving songs into the right album's folder, splitting a whole album that sits in one FLAC, and a new equalizer glow.

### Before you update

- **Going back to 0.20 means a restore.** This update changes the database (migrations 0078, 0079 and 0080). The updater takes a backup first and restores it on its own if the update fails; to return to 0.20 later, follow [Going back](https://github.com/xooxoxxo/tagave/blob/v0.21.0/docs/operations.md).
- **Delete moves to Maintenance.** Song and album Delete no longer show in everyday menus; turn on Maintenance on an album to delete.
- **Casting to a Chromecast needs `PUBLIC_URL` on https with a publicly trusted certificate**; AirPlay also plays from plain http. See [Cast to a speaker or TV](https://github.com/xooxoxxo/tagave/blob/v0.21.0/docs/install.md).

### New

- **Move songs to another album.** In an album's Maintenance, select songs and Move to album…: pick an album in your library or a release you don't have yet. The preview pairs each song with its track on the target (with a match %), shows its new name in the target's folder and its tag changes. Move writes the tags, then moves the files without ever overwriting; a folder left empty goes to the trash. Undo puts back names and tags, right away or later from Library care › Moved. Needs a music folder tagave may write to. ([a30541d](https://github.com/xooxoxxo/tagave/commit/a30541d), [379dbc3](https://github.com/xooxoxxo/tagave/commit/379dbc3), [1f9993e](https://github.com/xooxoxxo/tagave/commit/1f9993e), [833939f](https://github.com/xooxoxxo/tagave/commit/833939f), [ec6f05e](https://github.com/xooxoxxo/tagave/commit/ec6f05e), [882b308](https://github.com/xooxoxxo/tagave/commit/882b308))
- **Collaborative playlists.** A playlist's ⋮ › Collaborators turns people on or off. Collaborators play, add and reorder, and remove what they added; the owner keeps rename, delete and who collaborates. Each song shows who added it, and shared playlists carry a small people mark. ([b467eed](https://github.com/xooxoxxo/tagave/commit/b467eed), [73b0bcf](https://github.com/xooxoxxo/tagave/commit/73b0bcf), [f6c7ad0](https://github.com/xooxoxxo/tagave/commit/f6c7ad0))
- **Cast to speakers and TVs.** One cast key in the player: AirPlay in Safari, Chromecast from Chrome on a computer or Android. Play, pause, seek, volume and the queue carry on from the bar; the TV shows title, artist and cover. ([ff6b144](https://github.com/xooxoxxo/tagave/commit/ff6b144), [b8d76d1](https://github.com/xooxoxxo/tagave/commit/b8d76d1))
- **Split a whole album in one file.** A FLAC holding a whole album without a cue sheet shows as "Whole album in one file" in Library care › Attention and on its album page. Split finds the cut between each track (track lengths from the release, moved to the nearest quiet gap, each rated High, Medium or Low), then writes one tagged FLAC per track, losslessly, and checks every sample is accounted for before the original goes to the trash (Restore puts it back). ([d1dd44a](https://github.com/xooxoxxo/tagave/commit/d1dd44a), [3d9c76a](https://github.com/xooxoxxo/tagave/commit/3d9c76a), [7998b86](https://github.com/xooxoxxo/tagave/commit/7998b86), [d73a451](https://github.com/xooxoxxo/tagave/commit/d73a451), [97cff36](https://github.com/xooxoxxo/tagave/commit/97cff36), [1edb0d3](https://github.com/xooxoxxo/tagave/commit/1edb0d3))

### Improved

- **The equalizer glow is a live spectrum.** 32 columns, bass to treble, rise above the player bar's edge in the album's colour, from the right side on a desktop and across the mini bar on a phone. It goes fully dark when paused, stopped or casting. ([a6d042a](https://github.com/xooxoxxo/tagave/commit/a6d042a), [3a6d81e](https://github.com/xooxoxxo/tagave/commit/3a6d81e))
- **One song menu everywhere:** Play next, Add to queue, Add to playlist, Go to album and Go to artist on album tracklists, playlists, Now playing, the queue, history, search results and Library care's track lists. ([4c74cc7](https://github.com/xooxoxxo/tagave/commit/4c74cc7), [7bc766a](https://github.com/xooxoxxo/tagave/commit/7bc766a))
- **Delete only in Maintenance:** select songs to delete them, all of them to delete the album, with Undo; album cards and Duplicates show Delete only in Maintenance. ([7bc766a](https://github.com/xooxoxxo/tagave/commit/7bc766a))

### Fixed

- **Switch and tab labels sit in the middle.** The small ones (Light/Dark/Auto, Grid/List) sat about half a pixel low, and every label sat about a pixel high in browsers without text trimming. ([54a60f2](https://github.com/xooxoxxo/tagave/commit/54a60f2))

### For self-hosters

- **Migrations:** 0078 (album splits), 0079 (playlist collaborators), 0080 (album moves).
- **The worker image now includes `flac`** (about 0.5 MB), used to split albums.
- **Cast links:** a cast device fetches a signed link to one track (and its cover), valid for 6 hours and bound to the person; tokens never appear in logs.

**All changes:** [v0.20.0...v0.21.0](https://github.com/xooxoxxo/tagave/compare/v0.20.0...v0.21.0)

## [v0.20.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.20.0) (2026-11-04)

**Minor release (0.19 → 0.20).** Every module's settings in one place, and a music folder that drops out is noticed and reconnected.

### Before you update

- **Nothing to do.** No database changes. Old settings links (Connections, Listen elsewhere, Playback, Listening) redirect to their new pages.

### New

- **A music folder that didn't mount is reconnected.** When a scan finds the music folder empty because its network share didn't mount (for example after a reboot), the updater starts that folder's own `/etc/fstab` mount and restarts tagave's music containers, at most once every 10 minutes. It never unmounts or edits anything. Turn it off with `TAGAVE_MUSIC_SELF_HEAL=0` in `.env`. See [A music folder that did not mount](https://github.com/xooxoxxo/tagave/blob/v0.20.0/docs/operations.md). ([9490611](https://github.com/xooxoxxo/tagave/commit/9490611), [fa1c0b3](https://github.com/xooxoxxo/tagave/commit/fa1c0b3))
- **"Music folder unreachable"** shows to the owner on every page while a music folder can't be read, and "Reconnecting music folder" while it is being fixed. Nothing is marked missing meanwhile. ([9875119](https://github.com/xooxoxxo/tagave/commit/9875119))

### Improved

- **Settings › Modules holds every module's settings.** One row per module (Player, Lidarr, Listen elsewhere, Music Connections, Playlists) with On/Off; each opens one page with its switch and all its settings. Playback, Listening, Listen elsewhere and Connections leave the sidebar. Members see Modules under Account, with the modules that have something for them. ([fb140e7](https://github.com/xooxoxxo/tagave/commit/fb140e7), [71984ce](https://github.com/xooxoxxo/tagave/commit/71984ce), [efa4599](https://github.com/xooxoxxo/tagave/commit/efa4599))

### For self-hosters

- **Settings in `.env.example`:** added `TAGAVE_MUSIC_SELF_HEAL` (on unless set to `0`).
- **The updater may start one helper container** (`tagave-music-heal`, its own image, `--privileged --pid=host`) to start the music folder's mount on the host; it runs only for the folder in `MUSIC_DIR` and only when that folder is an `/etc/fstab` mount.

**All changes:** [v0.19.0...v0.20.0](https://github.com/xooxoxxo/tagave/compare/v0.19.0...v0.20.0)

## [v0.19.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.19.0) (2026-11-04)

**Minor release (0.18 → 0.19).** Tag plans pair every file with the right release track again, and phones get a compact layout with one search.

### Before you update

- **Going back to 0.18 means a restore.** This update changes the database (migration 0077). The updater takes a backup first and restores it on its own if the update fails; to return to 0.18 later, follow [Going back](https://github.com/xooxoxxo/tagave/blob/v0.19.0/docs/operations.md).
- **Previewed tag plans go back to draft.** Their previews may pair files with the wrong release tracks; opening a plan previews it again with the repaired pairing.

### Fixed

- **Files paired with the wrong release track.** When an album's files were stored out of track order, each file's track link landed on another file, so a tag plan could write another song's title, track number and recording id. Links now land on the file they were worked out for, and the update relinks every album in the background. A paused plan's unwritten files are skipped. Files an earlier plan already wrote keep their tags; a new plan on that album shows the corrections. ([47f9efe](https://github.com/xooxoxxo/tagave/commit/47f9efe), [d75ac8e](https://github.com/xooxoxxo/tagave/commit/d75ac8e), [c167083](https://github.com/xooxoxxo/tagave/commit/c167083))
- **Files that aren't on the release are left out of tag plans** ("Not on this release"), instead of getting that album's tags. A weak match only counts when the file's track number agrees. ([f98d420](https://github.com/xooxoxxo/tagave/commit/f98d420), [c167083](https://github.com/xooxoxxo/tagave/commit/c167083))
- **Missing-album cards keep their spacing** when Lidarr is off or no main service is picked. ([089e2ee](https://github.com/xooxoxxo/tagave/commit/089e2ee))

### Improved

- **Tag plans show each file's release track and match**, e.g. `1 · Clouds · 100%`; a weak match shows in amber. ([9f917b2](https://github.com/xooxoxxo/tagave/commit/9f917b2), [269c656](https://github.com/xooxoxxo/tagave/commit/269c656))
- **One search.** The search field on Albums and Artists is gone; the header search shows "In albums" (or "In artists") first, and Enter narrows the list, shown as a chip. ([c55af2a](https://github.com/xooxoxxo/tagave/commit/c55af2a))
- **List toolbar:** the count, then Sort, Filter (with how many are on) and Grid/List keys in one row. Filters open as a bottom sheet on phones; chips show only while a filter is on. ([97a8f83](https://github.com/xooxoxxo/tagave/commit/97a8f83))
- **Compact phones.** Albums start about 140px higher; no empty band above the player bar; the menu is a full-height sheet; the artist header is tighter; album checkboxes show only while selecting (hold an album to start). ([04aa93e](https://github.com/xooxoxxo/tagave/commit/04aa93e), [1617306](https://github.com/xooxoxxo/tagave/commit/1617306), [033cd8e](https://github.com/xooxoxxo/tagave/commit/033cd8e))

### For self-hosters

- **Migrations:** 0077 (relink tracks; plan items carry their pairing).

**All changes:** [v0.18.0...v0.19.0](https://github.com/xooxoxxo/tagave/compare/v0.18.0...v0.19.0)

## [v0.18.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.18.0) (2026-11-03)

**Minor release (0.17 → 0.18).** Get missing albums through Lidarr, and play what is still missing on your own streaming service.

### Before you update

- **Going back to 0.17 means a restore.** This update changes the database (migrations 0075–0076). The updater takes a backup first and restores it on its own if the update fails; to return to 0.17 later, follow [Going back](https://github.com/xooxoxxo/tagave/blob/v0.18.0/docs/operations.md).

### New

- **Get missing albums through Lidarr.** Turn on Lidarr in Settings › Modules, then connect it in Settings › Connections › Lidarr (address, API key, Test, then root folder and profiles). On an artist page, a missing album's ⋮ menu has Get, and the "Not in your library" heading has Get all missing. Lidarr monitors and searches only that album, never the whole discography. Each album shows Wanted, Downloading, Importing or Not found; when Lidarr imports it, tagave scans that folder at once and the album joins your library. Library care › Getting lists open requests with Retry and Cancel; Cancel stops the search and never deletes files. Owner only. See [Get missing albums](https://github.com/xooxoxxo/tagave/blob/v0.18.0/docs/install.md). ([db09110](https://github.com/xooxoxxo/tagave/commit/db09110), [c6d1b16](https://github.com/xooxoxxo/tagave/commit/c6d1b16))
- **Play missing albums on your service.** Settings › Listen elsewhere › Missing albums picks one service; missing albums and missing playlist songs then get a ▶ key that opens them there. ([1f29ac9](https://github.com/xooxoxxo/tagave/commit/1f29ac9), [2d83ca0](https://github.com/xooxoxxo/tagave/commit/2d83ca0))

### For self-hosters

- **Migrations:** 0075 (Lidarr requests), 0076 (primary listen service).
- **Lidarr's root folder must be one of tagave's scan roots** (the same folder, mounted in both), or tagave can't pick up what Lidarr imports; Settings › Connections › Lidarr warns when it isn't.

**All changes:** [v0.17.0...v0.18.0](https://github.com/xooxoxxo/tagave/compare/v0.17.0...v0.18.0)

## [v0.17.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.17.0) (2026-11-02)

**Minor release (0.16 → 0.17).** Delete songs and albums, by marking them or moving them to a trash, and sign in with your own login service, such as Zitadel.

### Before you update

- **Going back to 0.16 means a restore.** This update changes the database (migrations 0073 and 0074). The updater takes a backup first and restores it on its own if the update fails; to return to 0.16 later, follow [Going back](https://github.com/xooxoxxo/tagave/blob/v0.17.0/docs/operations.md).
- **Split installs** (a files worker on another machine): update that worker too, so it learns where your music folder is on that machine.

### New

- **Delete songs and albums.** Settings › Library › Deleting picks one mode, and every ⋯ menu shows only that one: on a song, an album, an album card, and each copy in an album's Duplicates. An Undo shows for 5 seconds first. ([e7a8384](https://github.com/xooxoxxo/tagave/commit/e7a8384), [918395f](https://github.com/xooxoxxo/tagave/commit/918395f))
  - **Mark** (any install): the song or album leaves the library, search and the player at once; your music files are not touched. Library care › Deleting lists what is marked, with Unmark and a command that deletes exactly those files on your server.
  - **Trash** (music folders tagave may write to): the files move to a hidden `.tagave-trash` folder in the music folder, which the player skips. Restore puts them back; Empty trash deletes them, and trash older than 30 days empties itself.
  - Plays, ratings and matches stay until the files are really gone, so Unmark and Restore lose nothing.
- **Sign in with your login service.** Zitadel, Authentik, Authelia, Keycloak, Pocket ID or any OpenID Connect service: set it up in Settings › Users › Sign-in service and a "Sign in with …" button joins password and passkey. People link it from Account; new people come by invite, or join on their own if you allow it, optionally only from one group. The owner always keeps a password or passkey, and an authenticator app still asks for its code. See [Sign in with your login service](https://github.com/xooxoxxo/tagave/blob/v0.17.0/docs/security.md). ([1bb941d](https://github.com/xooxoxxo/tagave/commit/1bb941d), [8970e87](https://github.com/xooxoxxo/tagave/commit/8970e87), [9ff99ac](https://github.com/xooxoxxo/tagave/commit/9ff99ac), [26db84c](https://github.com/xooxoxxo/tagave/commit/26db84c), [feff76f](https://github.com/xooxoxxo/tagave/commit/feff76f), [8d6f7e1](https://github.com/xooxoxxo/tagave/commit/8d6f7e1))

### Improved

- **Removing the last passkey** of an account with no password is refused unless another way in remains; an owner's last passkey can't be removed.

### For self-hosters

- **Migrations:** 0073 (file deletions), 0074 (login service sign-in).
- **Compose:** the files worker now gets `TAGAVE_MUSIC_HOST_DIR: ${MUSIC_DIR}`, so the delete command shows paths as they are on your server. The updater brings the new compose file; if you keep your own compose file, add that line to the files worker.

**All changes:** [v0.16.0...v0.17.0](https://github.com/xooxoxxo/tagave/compare/v0.16.0...v0.17.0)

## [v0.16.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.16.0) (2026-11-02)

**Minor release (0.15 → 0.16).** Settings, Library care and Tag changes move under your account, and the physical collection shows one row per record with an Undo for removals.

### Before you update

- **Nothing to do.** No database change in this release.

### New

- **Settings, Library care and Tag changes are under your account.** They open from the compartment above your account at the sidebar's foot, after Account and Listening; the phone menu and the tablet bar follow. A dot on the account shows when something inside is waiting, like open Library care tasks or a new version. ([c1c0a90](https://github.com/xooxoxxo/tagave/commit/c1c0a90))
- **One row per record in the physical collection.** Copies of one release are a single row marked "2 copies"; each row shows its media ("2×CD", "Vinyl") and a drive icon when the album is also on disk. The views are All, Unmapped and Duplicates (only while there are any). "I own both" and "Remove one copy" are in the row's ⋯ menu. ([1b17b61](https://github.com/xooxoxxo/tagave/commit/1b17b61))
- **Undo instead of Removed.** Removing a record takes it off the list with an Undo for 5 seconds; after that it is removed from your Discogs collection too. Leaving the page sooner removes it right away. ([1b17b61](https://github.com/xooxoxxo/tagave/commit/1b17b61))

### Fixed

- The Settings header no longer draws a line across the page as you scroll. ([a816216](https://github.com/xooxoxxo/tagave/commit/a816216))
- The physical collection lost the empty space above its views. ([78e70c7](https://github.com/xooxoxxo/tagave/commit/78e70c7))
- Deleting a module's data checks, inside the same transaction, that the module is still off, so turning it back on mid-delete can't leave half its data. ([a68384d](https://github.com/xooxoxxo/tagave/commit/a68384d))

**All changes:** [v0.15.0...v0.16.0](https://github.com/xooxoxxo/tagave/compare/v0.15.0...v0.16.0)

## [v0.15.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.15.0) (2026-10-27)

**Minor release (0.14 → 0.15).** Moving or renaming music no longer loses anything, colour themes, a player bar that stays on the desktop, and the groundwork for apps beyond music.

### Before you update

- **Split installs** (a files worker on another machine): update that worker right after the app. Until it is updated its scan writes fail for up to 30 seconds, and filter counts and the artist list rebuild only once it runs the new version.
- **Going back to 0.14 means a restore.** This update changes the database (migrations 0052, 0053, 0057, 0058, 0059, 0065, 0066, 0067). The updater takes a backup first and restores it on its own if the update fails; see [Going back](https://github.com/xooxoxxo/tagave/blob/v0.15.0/docs/operations.md).

### New

- **Move-safe scanning.** Moving or renaming music keeps albums, matches, locks, covers, collection links, listens and player links. A scan that would suddenly lose more than 500 files or 20% of a music folder is held, and files are marked missing only if they are still gone 24 hours later. ([7213ee9](https://github.com/xooxoxxo/tagave/commit/7213ee9), [befe103](https://github.com/xooxoxxo/tagave/commit/befe103), [44603db](https://github.com/xooxoxxo/tagave/commit/44603db))
- **Themes** (Settings › Appearance › Theme). Adaptive, Classic, Moody, Mono and Custom, with a colour, hue and second accent of your own. Your theme follows you to every device. The old "Adaptive colours" switch is now the Adaptive theme; browsers that had it off start on Classic. ([620eac9](https://github.com/xooxoxxo/tagave/commit/620eac9), [8ffa270](https://github.com/xooxoxxo/tagave/commit/8ffa270))
- **The player bar stays on the desktop**, lined up with your account; before anything plays its keys are off. ([74180a3](https://github.com/xooxoxxo/tagave/commit/74180a3))
- **Equalizer glow** (off by default, Settings › Appearance) is now an aurora along the foot of the window: three colours from the cover drift slowly and breathe with the music. ([f7957f0](https://github.com/xooxoxxo/tagave/commit/f7957f0))
- **On your phone.** tagave installs to the home screen (over HTTPS) and keeps playing with the phone locked or in the background; the next track starts on its own, and the lock screen and car keys skip tracks. For CarPlay and Android Auto, see [On your phone](https://github.com/xooxoxxo/tagave/blob/v0.15.0/docs/install.md). ([0baabbf](https://github.com/xooxoxxo/tagave/commit/0baabbf), [91e4e5f](https://github.com/xooxoxxo/tagave/commit/91e4e5f))
- **Files without album tags appear.** Each folder's untagged files form an album named after the folder, listed in Library care as "No album tags"; existing libraries are filled in at the next start. ([c93a4a5](https://github.com/xooxoxxo/tagave/commit/c93a4a5), [d6cc39a](https://github.com/xooxoxxo/tagave/commit/d6cc39a))

### Improved

- **New albums are identified right after a scan**, instead of waiting for the next sweep. ([63cf32a](https://github.com/xooxoxxo/tagave/commit/63cf32a))
- **Updates take the whole page**, the glyph edge to edge. ([075d443](https://github.com/xooxoxxo/tagave/commit/075d443))
- **Filter counts** fall back to live numbers if their rebuilds ever stop. ([032b544](https://github.com/xooxoxxo/tagave/commit/032b544))

### Fixed

- Re-scans no longer drop track links after tag writes. ([9d7a1f8](https://github.com/xooxoxxo/tagave/commit/9d7a1f8))
- Music Connections feeds no longer skip a change for a moment while Postgres tidies up. ([0825794](https://github.com/xooxoxxo/tagave/commit/0825794))
- A file whose tags contain stray NUL bytes no longer stops the rest of its folder from being read. ([b6eb76b](https://github.com/xooxoxxo/tagave/commit/b6eb76b))
- If moving a folder's cover image fails, a box cover above CD1/CD2 may be replaced by a fetched cover.

### For self-hosters

- **Migrations:** 0052–0053 and 0057 move-safe files; 0058 `audio_files` becomes `files` (a read-only `audio_files` view stays for this release only); 0059 per-person preferences; 0065 module ledger `installed_modules`; 0066 migrations recorded per module; 0067 filter-count tables renamed `album_filter_counts` and `filter_rail_state`.
- **Modules:** Music Connections, Listen elsewhere and Playlists keep their on/off state, now in `installed_modules`.

**All changes:** [v0.14.1...v0.15.0](https://github.com/xooxoxxo/tagave/compare/v0.14.1...v0.15.0)

## [v0.14.1](https://github.com/xooxoxxo/tagave/releases/tag/v0.14.1) (2026-10-27)

**Minor release (0.13 → 0.14.1); the 0.14.0 build stopped on a slow test and was never published.** A real queue and playlists, Now Playing, colours that follow the cover, "Listen elsewhere" links, cleaner buttons, and the fixes from a full sweep of the app.

### Before you update

- **Nothing to do.**
- **Going back to 0.13 means a restore.** This update changes the database (migrations 0054–0056). The updater takes a backup first and restores it on its own if the update fails; see [Going back](https://github.com/xooxoxxo/tagave/blob/v0.14.1/docs/operations.md).

### New

- **Queue.** Play next and Add to queue from any album or track, drag to reorder, Clear. The queue is kept on the server and follows you between devices; editing it on one device doesn't move playback, pressing Play does. ([c1518dc](https://github.com/xooxoxxo/tagave/commit/c1518dc), [6b2a1f6](https://github.com/xooxoxxo/tagave/commit/6b2a1f6), [9922a3c](https://github.com/xooxoxxo/tagave/commit/9922a3c))
- **Now Playing.** On desktop a full view with the cover, credits, Up next and History; on phones a mini bar that opens a full screen with Playing and Queue. Artist and album names link to their pages. ([6b2a1f6](https://github.com/xooxoxxo/tagave/commit/6b2a1f6), [7964b84](https://github.com/xooxoxxo/tagave/commit/7964b84))
- **Playlists** (module, on by default). Add tracks or albums from ⋮, a Playlists page with cover mosaics, rename, reorder, delete. Export and import `.tagave-playlist.json` (no file paths), and import `.m3u8` and `.xspf`; tracks that don't match stay as Missing. Turning the module off with "Delete its data" removes only its own tables and offers an export first. ([c1518dc](https://github.com/xooxoxxo/tagave/commit/c1518dc), [6b2a1f6](https://github.com/xooxoxxo/tagave/commit/6b2a1f6))
- **Adaptive colours** (on by default, Settings › Appearance). The accent and a faint page tint follow the playing cover; the player bar takes one quiet colour from it. Contrast is checked for every cover. **Equalizer glow** (off by default) lights the track bar with the music; on iPhone and iPad it breathes gently instead. ([a5095a6](https://github.com/xooxoxxo/tagave/commit/a5095a6), [9badc74](https://github.com/xooxoxxo/tagave/commit/9badc74))
- **Listen elsewhere** (module, off by default). Albums you don't own get a Listen control with links to Qobuz, Spotify, Apple Music, YouTube Music, Tidal, Bandcamp, Amazon or Deezer — exact album links where known, otherwise the artist page or a search. Each person picks their services. ([d54d339](https://github.com/xooxoxxo/tagave/commit/d54d339), [4c021c4](https://github.com/xooxoxxo/tagave/commit/4c021c4))

### Improved

- **Buttons.** Icons are centred, circles are whole, and every button has the same hover and press. ([05ba9f7](https://github.com/xooxoxxo/tagave/commit/05ba9f7))
- **Cover art.** Art inside the files and folder images (cover.jpg, folder.jpg) is picked up after a scan, before online art; accepting a match fetches its cover right away. ([10da8e3](https://github.com/xooxoxxo/tagave/commit/10da8e3), [1fa495a](https://github.com/xooxoxxo/tagave/commit/1fa495a))
- **Short albums.** The artwork under the tracklist also shows for 4- and 5-track albums when there is room. ([52ba850](https://github.com/xooxoxxo/tagave/commit/52ba850))
- **Search** ignores accents both ways: "bjork" finds Björk. ([6b16ffa](https://github.com/xooxoxxo/tagave/commit/6b16ffa))

### Fixed

- On a new install without a Discogs token, identification found nothing for hours; MusicBrainz now runs on the first pass and setup finishes. ([429afc8](https://github.com/xooxoxxo/tagave/commit/429afc8))
- "Identify now" queues the waiting albums and says what it did; "Retry selected" no longer fails. ([ad02f49](https://github.com/xooxoxxo/tagave/commit/ad02f49), [acf601c](https://github.com/xooxoxxo/tagave/commit/acf601c))
- Unknown pages and missing albums, artists or plans show "Not found" with a way back. ([e80d11f](https://github.com/xooxoxxo/tagave/commit/e80d11f))
- Sign-in no longer offers "Create owner account" once the owner exists; Playback never shows part of the player password. ([26efcc4](https://github.com/xooxoxxo/tagave/commit/26efcc4), [83bb880](https://github.com/xooxoxxo/tagave/commit/83bb880))
- Settings › Modules on installs without the updater lists the player as not available instead of an empty command. ([3f63757](https://github.com/xooxoxxo/tagave/commit/3f63757))
- Many smaller fixes to counts, plurals, labels and dates across Library care, Albums, Settings and Updates.

### For self-hosters

- **Migrations:** 0054 listen links, 0055 player queue state, 0056 playlists.
- **Modules:** `tagave-doctor purge-module listen-links` and `purge-module playlists` remove exactly their data, and refuse while the module is on.

**All changes:** [v0.13.1...v0.14.1](https://github.com/xooxoxxo/tagave/compare/v0.13.1...v0.14.1)

## [v0.14.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.14.0) (2026-10-27)

**Minor release (0.13 → 0.14).** A real queue and playlists, Now Playing, colours that follow the cover, "Listen elsewhere" links, cleaner buttons, and the fixes from a full sweep of the app.

### Before you update

- **Nothing to do.**
- **Going back to 0.13 means a restore.** This update changes the database (migrations 0054–0056). The updater takes a backup first and restores it on its own if the update fails; see [Going back](https://github.com/xooxoxxo/tagave/blob/v0.14.0/docs/operations.md).

### New

- **Queue.** Play next and Add to queue from any album or track, drag to reorder, Clear. The queue is kept on the server and follows you between devices; editing it on one device doesn't move playback, pressing Play does. ([c1518dc](https://github.com/xooxoxxo/tagave/commit/c1518dc), [6b2a1f6](https://github.com/xooxoxxo/tagave/commit/6b2a1f6), [9922a3c](https://github.com/xooxoxxo/tagave/commit/9922a3c))
- **Now Playing.** On desktop a full view with the cover, credits, Up next and History; on phones a mini bar that opens a full screen with Playing and Queue. Artist and album names link to their pages. ([6b2a1f6](https://github.com/xooxoxxo/tagave/commit/6b2a1f6), [7964b84](https://github.com/xooxoxxo/tagave/commit/7964b84))
- **Playlists** (module, on by default). Add tracks or albums from ⋮, a Playlists page with cover mosaics, rename, reorder, delete. Export and import `.tagave-playlist.json` (no file paths), and import `.m3u8` and `.xspf`; tracks that don't match stay as Missing. Turning the module off with "Delete its data" removes only its own tables and offers an export first. ([c1518dc](https://github.com/xooxoxxo/tagave/commit/c1518dc), [6b2a1f6](https://github.com/xooxoxxo/tagave/commit/6b2a1f6))
- **Adaptive colours** (on by default, Settings › Appearance). The accent and a faint page tint follow the playing cover; the player bar takes one quiet colour from it. Contrast is checked for every cover. **Equalizer glow** (off by default) lights the track bar with the music; on iPhone and iPad it breathes gently instead. ([a5095a6](https://github.com/xooxoxxo/tagave/commit/a5095a6), [9badc74](https://github.com/xooxoxxo/tagave/commit/9badc74))
- **Listen elsewhere** (module, off by default). Albums you don't own get a Listen control with links to Qobuz, Spotify, Apple Music, YouTube Music, Tidal, Bandcamp, Amazon or Deezer — exact album links where known, otherwise the artist page or a search. Each person picks their services. ([d54d339](https://github.com/xooxoxxo/tagave/commit/d54d339), [4c021c4](https://github.com/xooxoxxo/tagave/commit/4c021c4))

### Improved

- **Buttons.** Icons are centred, circles are whole, and every button has the same hover and press. ([05ba9f7](https://github.com/xooxoxxo/tagave/commit/05ba9f7))
- **Cover art.** Art inside the files and folder images (cover.jpg, folder.jpg) is picked up after a scan, before online art; accepting a match fetches its cover right away. ([10da8e3](https://github.com/xooxoxxo/tagave/commit/10da8e3), [1fa495a](https://github.com/xooxoxxo/tagave/commit/1fa495a))
- **Short albums.** The artwork under the tracklist also shows for 4- and 5-track albums when there is room. ([52ba850](https://github.com/xooxoxxo/tagave/commit/52ba850))
- **Search** ignores accents both ways: "bjork" finds Björk. ([6b16ffa](https://github.com/xooxoxxo/tagave/commit/6b16ffa))

### Fixed

- On a new install without a Discogs token, identification found nothing for hours; MusicBrainz now runs on the first pass and setup finishes. ([429afc8](https://github.com/xooxoxxo/tagave/commit/429afc8))
- "Identify now" queues the waiting albums and says what it did; "Retry selected" no longer fails. ([ad02f49](https://github.com/xooxoxxo/tagave/commit/ad02f49), [acf601c](https://github.com/xooxoxxo/tagave/commit/acf601c))
- Unknown pages and missing albums, artists or plans show "Not found" with a way back. ([e80d11f](https://github.com/xooxoxxo/tagave/commit/e80d11f))
- Sign-in no longer offers "Create owner account" once the owner exists; Playback never shows part of the player password. ([26efcc4](https://github.com/xooxoxxo/tagave/commit/26efcc4), [83bb880](https://github.com/xooxoxxo/tagave/commit/83bb880))
- Settings › Modules on installs without the updater lists the player as not available instead of an empty command. ([3f63757](https://github.com/xooxoxxo/tagave/commit/3f63757))
- Many smaller fixes to counts, plurals, labels and dates across Library care, Albums, Settings and Updates.

### For self-hosters

- **Migrations:** 0054 listen links, 0055 player queue state, 0056 playlists.
- **Modules:** `tagave-doctor purge-module listen-links` and `purge-module playlists` remove exactly their data, and refuse while the module is on.

**All changes:** [v0.13.1...v0.14.0](https://github.com/xooxoxxo/tagave/compare/v0.13.1...v0.14.0)

## [v0.13.1](https://github.com/xooxoxxo/tagave/releases/tag/v0.13.1) (2026-10-20)

**Patch release (0.13.0 → 0.13.1); the same changes as 0.13.0, which was published without its signed files and cannot be installed.** Updates you can watch, a tidier sidebar foot, short albums that fit the window, and docs at tagave.app/docs.

### Before you update

- **Nothing to do.** No database change in this release.
- **This update still shows the old progress view:** the updater that is running draws it. The new update view appears from the next update on.

### New

- **The update takes over Settings › Updates.** A slow lava-lamp glyph, drawn from the target version, grows with progress above the steps; it settles on success and tints on failure. Other people only see a calm "Updating" screen while the app restarts, and their page switches to the new version when nothing is playing. ([71d7380](https://github.com/xooxoxxo/tagave/commit/71d7380), [acd25ff](https://github.com/xooxoxxo/tagave/commit/acd25ff))
- **Steps roll in as they start,** each with one live line: what is downloading and how much, the backup's size, the migration being applied, how many parts run the new version. ([0e4d4e8](https://github.com/xooxoxxo/tagave/commit/0e4d4e8), [1e2592f](https://github.com/xooxoxxo/tagave/commit/1e2592f))
- **Account at the sidebar's foot.** One row, level with the player bar; it opens a compartment above it with Account, Listening, the theme and Sign out. ([3de534b](https://github.com/xooxoxxo/tagave/commit/3de534b), [93c8da6](https://github.com/xooxoxxo/tagave/commit/93c8da6))
- **Docs at tagave.app/docs.** Every guide and the changelog; help links in the app open there. ([0e2b4ca](https://github.com/xooxoxxo/tagave/commit/0e2b4ca), [79a302e](https://github.com/xooxoxxo/tagave/commit/79a302e))

### Improved

- **Short albums fit the window.** The artwork under a one-to-three-track album fills only the space left, so the page no longer scrolls. ([28198c4](https://github.com/xooxoxxo/tagave/commit/28198c4))
- **Album pages end with the music.** The Discogs credit moved to Album info › About. ([3de534b](https://github.com/xooxoxxo/tagave/commit/3de534b))

### Fixed

- Releases are published only once their signed files are attached (0.13.0 went out without them).
- The disk check counted every pinned image as 1 GB and the download line could only count layers; image sizes are read correctly now. ([cfd3448](https://github.com/xooxoxxo/tagave/commit/cfd3448))
- The update log no longer repeats the step line, and the backup-size check runs one at a time and ignores leftovers of a crashed backup. ([5396432](https://github.com/xooxoxxo/tagave/commit/5396432), [3da7911](https://github.com/xooxoxxo/tagave/commit/3da7911))
- On phones, the menu sheet no longer runs under the player bar. ([93c8da6](https://github.com/xooxoxxo/tagave/commit/93c8da6))

**All changes:** [v0.12.0...v0.13.1](https://github.com/xooxoxxo/tagave/compare/v0.12.0...v0.13.1)

## [v0.13.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.13.0) (2026-10-20)

**Minor release (0.12 → 0.13).** Updates you can watch, a tidier sidebar foot, short albums that fit the window, and docs at tagave.app/docs.

### Before you update

- **Nothing to do.** No database change in this release.
- **This update still shows the old progress view:** the updater that is running draws it. The new update view appears from the next update on.

### New

- **The update takes over Settings › Updates.** A slow lava-lamp glyph, drawn from the target version, grows with progress above the steps; it settles on success and tints on failure. Other people only see a calm "Updating" screen while the app restarts, and their page switches to the new version when nothing is playing. ([71d7380](https://github.com/xooxoxxo/tagave/commit/71d7380), [acd25ff](https://github.com/xooxoxxo/tagave/commit/acd25ff))
- **Steps roll in as they start,** each with one live line: what is downloading and how much, the backup's size, the migration being applied, how many parts run the new version. ([0e4d4e8](https://github.com/xooxoxxo/tagave/commit/0e4d4e8), [1e2592f](https://github.com/xooxoxxo/tagave/commit/1e2592f))
- **Account at the sidebar's foot.** One row, level with the player bar; it opens a compartment above it with Account, Listening, the theme and Sign out. ([3de534b](https://github.com/xooxoxxo/tagave/commit/3de534b), [93c8da6](https://github.com/xooxoxxo/tagave/commit/93c8da6))
- **Docs at tagave.app/docs.** Every guide and the changelog; help links in the app open there. ([0e2b4ca](https://github.com/xooxoxxo/tagave/commit/0e2b4ca), [79a302e](https://github.com/xooxoxxo/tagave/commit/79a302e))

### Improved

- **Short albums fit the window.** The artwork under a one-to-three-track album fills only the space left, so the page no longer scrolls. ([28198c4](https://github.com/xooxoxxo/tagave/commit/28198c4))
- **Album pages end with the music.** The Discogs credit moved to Album info › About. ([3de534b](https://github.com/xooxoxxo/tagave/commit/3de534b))

### Fixed

- The disk check counted every pinned image as 1 GB and the download line could only count layers; image sizes are read correctly now. ([cfd3448](https://github.com/xooxoxxo/tagave/commit/cfd3448))
- The update log no longer repeats the step line, and the backup-size check runs one at a time and ignores leftovers of a crashed backup. ([5396432](https://github.com/xooxoxxo/tagave/commit/5396432), [3da7911](https://github.com/xooxoxxo/tagave/commit/3da7911))
- On phones, the menu sheet no longer runs under the player bar. ([93c8da6](https://github.com/xooxoxxo/tagave/commit/93c8da6))

**All changes:** [v0.12.0...v0.13.0](https://github.com/xooxoxxo/tagave/compare/v0.12.0...v0.13.0)

## [v0.12.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.12.0) (2026-10-20)

**Minor release (0.11 → 0.12).** A cleaner Backups page with the version of every backup, reverse proxies that work without setup, a per-account sign-in limit, and critic scores as one list.

### Before you update

- **Nothing to do.** No database change in this release.
- **If you set `TRUST_PROXY` for 0.11:** you can remove it; proxies on private networks (Docker, your LAN) are now trusted without it. Keep it only for a proxy on a public address. ([01c99e3](https://github.com/xooxoxxo/tagave/commit/01c99e3))

### New

- **Backups page.** Each kind (Nightly, Before update, Manual) is one group of settings rows that save on their own, with its backups listed underneath: date · version · size · ⋯. The ⋯ menu has Download, Copy restore command and Delete; backups the next run removes are marked *Expires*. ([fc3f25a](https://github.com/xooxoxxo/tagave/commit/fc3f25a))
- **Backup versions.** New backups record the tagave version they were taken from; older ones show a version worked out from the update history (~0.10.0), and before-update backups show from → to. ([88b6531](https://github.com/xooxoxxo/tagave/commit/88b6531))
- **Critic scores as one list.** On the album's Reviews tab, critic scores and From the web read as one ledger, with outlet and source on each score; Clear, History and Delete sit together. ([a97bd32](https://github.com/xooxoxxo/tagave/commit/a97bd32), [4d31ee0](https://github.com/xooxoxxo/tagave/commit/4d31ee0))

### Improved

- **Reverse proxies need no setup.** Caddy, nginx, Traefik or a tunnel on the same Docker network or your LAN are trusted to name the visitor, so each visitor gets their own rate limits. Settings › System warns in one line only when a proxy on a public address sends headers tagave can't use. ([01c99e3](https://github.com/xooxoxxo/tagave/commit/01c99e3), [d6fd527](https://github.com/xooxoxxo/tagave/commit/d6fd527))
- **Sign-in limit per account.** 10 wrong passwords in 15 minutes per account, whatever address the attempts come from. ([01c99e3](https://github.com/xooxoxxo/tagave/commit/01c99e3))

### For self-hosters

- **`TRUST_PROXY`** is now an advanced option: unset trusts private addresses; `off` trusts none; a hop count or addresses/CIDRs as before. The docs recommend reaching tagave over a shared Docker network or binding its port to a private address (docs/security.md › Reverse proxy and client addresses).

**All changes:** [v0.11.0...v0.12.0](https://github.com/xooxoxxo/tagave/compare/v0.11.0...v0.12.0)

## [v0.11.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.11.0) (2026-10-20)

**Minor release (0.10 → 0.11).** Updates that finish clear themselves, a first-run setup checklist, a fixed Settings menu, page titles on phones, and security fixes.

### Before you update

**Requires attention:** behind a reverse proxy, set `TRUST_PROXY` after updating.

- **Behind a reverse proxy (Caddy, nginx, Traefik), set `TRUST_PROXY=1`** in `.env` (or the hop count, or the proxy's network). Without it, sign-in and API rate limits are one shared limit for everyone. `TRUST_PROXY=true` now means one hop; an invalid value stops the app at start. See docs/security.md › Reverse proxy and client addresses. ([0b7e648](https://github.com/xooxoxxo/tagave/commit/0b7e648))
- **Correction to the 0.10 notes:** rotating `APP_SECRET` no longer sends Music Connections links to re-approval; `tagave-doctor reseal` now re-encrypts their tokens. ([418b840](https://github.com/xooxoxxo/tagave/commit/418b840))
- **Going back to 0.10 means a restore.** This update changes the database (migration 0051). The updater takes a backup first and restores it on its own if the update fails; see [Going back](https://github.com/xooxoxxo/tagave/blob/v0.11.0/docs/operations.md).

### New

- **A finished update clears itself.** Once the new version runs, the update card disappears in every browser; failed or rolled-back updates still wait for you. ([767aef7](https://github.com/xooxoxxo/tagave/commit/767aef7))
- **Setup checklist on first run.** It shows on Home until the required steps are done, then leaves; it's no longer in the Settings menu. ([50e704b](https://github.com/xooxoxxo/tagave/commit/50e704b))
- **Settings menu stays put.** On desktop the section list and the Settings header stay fixed while the page scrolls. On phones, Settings is a list of sections, each with Back. ([ced60a4](https://github.com/xooxoxxo/tagave/commit/ced60a4))
- **Page titles on phones.** The top bar names the page (Albums, Artists, Settings…) instead of showing the app name. ([ced60a4](https://github.com/xooxoxxo/tagave/commit/ced60a4))

### Fixed

- The album Reviews tab fits the side sheet and phones again. ([1dc03db](https://github.com/xooxoxxo/tagave/commit/1dc03db))
- Library settings saved in the wrong format by some tools are repaired, so key re-encryption and player removal read them correctly. ([c8fa292](https://github.com/xooxoxxo/tagave/commit/c8fa292), [fd024a4](https://github.com/xooxoxxo/tagave/commit/fd024a4), [d75cd6d](https://github.com/xooxoxxo/tagave/commit/d75cd6d))
- Music Connections: wantlist decisions limited to 30 a minute per person, invalid tokens can't load the database, refreshed links get exactly the scope asked for, and ended links are cleaned up. ([7c352bd](https://github.com/xooxoxxo/tagave/commit/7c352bd), [0b7e648](https://github.com/xooxoxxo/tagave/commit/0b7e648), [4859a32](https://github.com/xooxoxxo/tagave/commit/4859a32), [454dc56](https://github.com/xooxoxxo/tagave/commit/454dc56))
- Pasting a release on Identify no longer rewrites a linked app's suggestion. ([8ebcbc6](https://github.com/xooxoxxo/tagave/commit/8ebcbc6))

### For self-hosters

- **Migration:** 0051 library settings object.
- **`TRUST_PROXY`:** hop count or CIDRs; `true` = 1 hop.

**All changes:** [v0.10.0...v0.11.0](https://github.com/xooxoxxo/tagave/compare/v0.10.0...v0.11.0)

## [v0.10.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.10.0) (2026-10-20)

**Minor release (0.9 → 0.10).** A new album page with Shuffle and a ⋮ drawer, far less text on every page, scrobbling that catches up when you connect, cleaner player removal, and Music Connections (off until you turn it on).

### Before you update

**Requires attention:** check free disk space before you start, and delete old before-update backups once afterwards.

- **Free disk for the cover change.** Migration 0046 moves cover thumbnails into their own table and needs about 3× their size free on the database disk while it runs (about 0.9 GB on a 27,000-album library). The update refuses to start if there isn't enough; `TAGAVE_SKIP_MIGRATION_SPACE_CHECK=1` skips the check. ([b2bd335](https://github.com/xooxoxxo/tagave/commit/b2bd335), [a1db9e7](https://github.com/xooxoxxo/tagave/commit/a1db9e7))
- **A short pause during the update.** Migration 0048 adds a change log to seven tables; expect seconds to about a minute on a large library. ([74f05cf](https://github.com/xooxoxxo/tagave/commit/74f05cf))
- **Old before-update backups.** Backups the 0.9 updater made show under *Manual* on Settings › Backups and are never deleted automatically. Delete them once by hand.
- **Your own backup scripts:** if you run `pg_dump` yourself, add `--exclude-table-data=public.cover_thumbs` (and `public.provider_cache` for routine dumps).
- **Music Connections is off by default.** Turn it on in Settings › Modules. If you later rotate `APP_SECRET`, every link goes back to *Needs re-approval*. ([b441a56](https://github.com/xooxoxxo/tagave/commit/b441a56))
- **Going back to 0.9 means a restore.** This update changes the database (migrations 0046–0050). The updater takes a backup first and restores it on its own if the update fails; to return later, follow [Going back](https://github.com/xooxoxxo/tagave/blob/v0.10.0/docs/operations.md).

### New

- **Album page.** Centred cover, genre and year, title, artist, one facts line and a short excerpt with *More*. Shuffle and Play below; the tracks follow straight after. ⋮ in the header opens a drawer on phones (a menu on desktop) with the album's actions, *Album info* (About, Reviews) and the Maintenance switch, which replaces the wrench. ([15e979c](https://github.com/xooxoxxo/tagave/commit/15e979c), [7a79782](https://github.com/xooxoxxo/tagave/commit/7a79782), [5a05e41](https://github.com/xooxoxxo/tagave/commit/5a05e41))
- **Shuffle.** Plays the album in a random order; shuffled plays count as listens like any other. ([eab8d5f](https://github.com/xooxoxxo/tagave/commit/eab8d5f))
- **Scrobbling catches up.** Connecting Last.fm or ListenBrainz sends your plays from the last 14 days. Settings › Listening shows when each service last received a play. ([91e68a8](https://github.com/xooxoxxo/tagave/commit/91e68a8), [3e49928](https://github.com/xooxoxxo/tagave/commit/3e49928))
- **Music Connections** (module, off by default). Link tagave to another app you run, such as a critic-review aggregator: see critic scores on albums, accept or dismiss wantlist suggestions, and fill missing MusicBrainz identities. Links are approved in the browser, scoped and revocable; nothing in your library is overwritten. ([052e0b9](https://github.com/xooxoxxo/tagave/commit/052e0b9), [5cdf932](https://github.com/xooxoxxo/tagave/commit/5cdf932), [62204a2](https://github.com/xooxoxxo/tagave/commit/62204a2))
- **Update progress.** Settings › Updates shows what each step is doing and says why a step stalled. ([746236e](https://github.com/xooxoxxo/tagave/commit/746236e), [734c9e5](https://github.com/xooxoxxo/tagave/commit/734c9e5))

### Improved

- **Less text everywhere.** About half the words are gone: pages show labels and values, explanations moved to the docs, dates are short ("19 Oct, 22:21"), passing health checks fold into one "OK" line, and the Discogs notice shows only where Discogs is used. ([ff53bfa](https://github.com/xooxoxxo/tagave/commit/ff53bfa), [51285a1](https://github.com/xooxoxxo/tagave/commit/51285a1))
- **Scrobbling settings.** A saved Last.fm key shows as one line with Replace and Remove; your own connection is right below it. ([4105de2](https://github.com/xooxoxxo/tagave/commit/4105de2))
- **Removing the player.** *Delete its data* now also removes the player's rows in tagave and the connected Last.fm and ListenBrainz accounts. Your listens stay unless you tick *Also delete the listens the player recorded*. A server of your own in Settings › Playback keeps its data. ([1e71295](https://github.com/xooxoxxo/tagave/commit/1e71295), [254bf10](https://github.com/xooxoxxo/tagave/commit/254bf10))
- **Smaller backups, one per update.** Cover thumbnails and the provider cache are left out of backups and rebuilt after a restore; an update takes one database backup instead of two. ([53b5253](https://github.com/xooxoxxo/tagave/commit/53b5253), [ed69ead](https://github.com/xooxoxxo/tagave/commit/ed69ead))
- **Faster covers.** Thumbnails are served with an ETag and rebuilt in the background when missing. ([57956dd](https://github.com/xooxoxxo/tagave/commit/57956dd), [6b577bc](https://github.com/xooxoxxo/tagave/commit/6b577bc))

### Fixed

- With the player off, plays waiting to be reported were marked as never to report. ([bb86cd4](https://github.com/xooxoxxo/tagave/commit/bb86cd4))
- Enough requests from different addresses could reset the limits on Settings › Users and invite links. ([e84053c](https://github.com/xooxoxxo/tagave/commit/e84053c))
- The app can no longer be shown inside another site's frame. ([a0a392d](https://github.com/xooxoxxo/tagave/commit/a0a392d))
- An interrupted update now points at the backup the app took. ([5e19dad](https://github.com/xooxoxxo/tagave/commit/5e19dad))

### For self-hosters

- **Migrations:** 0046 cover thumbs, 0047–0050 Music Connections (OAuth, change log, links, landing).
- **New settings:** `MC_TRUSTED_PUBLIC_HOSTS` (`.env.example`), `TAGAVE_UPDATER_STALL_SECONDS` (default 120, `compose.yml`).
- **Before-update backups:** existing installs keep 5, new installs 3; the minimum is now 1. ([3718702](https://github.com/xooxoxxo/tagave/commit/3718702))
- **Installer:** `disable-module player` asks whether to delete play history (`--delete-history`). ([88250fa](https://github.com/xooxoxxo/tagave/commit/88250fa))
- **Releases:** notes like these are now written per release in `release-notes/`, and CI refuses a release without them. ([a9dbd9e](https://github.com/xooxoxxo/tagave/commit/a9dbd9e))

**All changes:** [v0.9.0...v0.10.0](https://github.com/xooxoxxo/tagave/compare/v0.9.0...v0.10.0)

## [v0.9.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.9.0) (2026-10-16)

**Minor release (0.8 → 0.9).** tagave now has several people with their own roles, playback and scrobbling; optional parts install from Settings › Modules; every release is signed. Liner is now called tagave everywhere.

### Before you update

- **Going back to 0.8 means a restore.** This update changes the database (migrations 0042–0045). The updater takes a backup first and restores it on its own if the update fails; to return to 0.8 later, follow [Going back](https://github.com/xooxoxxo/tagave/blob/v0.9.0/docs/operations.md).
- **Split install (file worker on another computer):** stop `worker-files` there first, update the app computer, then the music computer.
- **Accounts called "viewer" become "listener".** Nothing to do; they keep read access and gain playback if the player is on.
- **Old `LINER_*` settings still work** and log a one-time warning. The updater renames them in `.env` for you. They stop working in 0.10.

### New

- **People and roles.** Invite people from Settings › Users with a one-time link. Roles: *owner* (everything), *editor* (edit the library), *listener* (browse and play). Every API route now checks the role; anything unlisted is refused. ([a19494a](https://github.com/xooxoxxo/tagave/commit/a19494a), [ad58058](https://github.com/xooxoxxo/tagave/commit/ad58058))
- **Your own playback.** Each person gets their own player account, queue and listen history. Phone apps (Subsonic clients) sign in with a per-person app password from Settings › Listening. ([3a17aba](https://github.com/xooxoxxo/tagave/commit/3a17aba), [8b8b785](https://github.com/xooxoxxo/tagave/commit/8b8b785))
- **Scrobbling to Last.fm and ListenBrainz.** The owner adds one Last.fm API key in Settings › Playback › Scrobbling; each person then connects their own account in Settings › Listening. Plays from phone apps count too. ([ca35e04](https://github.com/xooxoxxo/tagave/commit/ca35e04), [74bb32e](https://github.com/xooxoxxo/tagave/commit/74bb32e))
- **Settings › Modules.** Turn the player on or off with one click, no terminal. Needs the in-app updater; without it the page shows the one command to run. ([d084f8a](https://github.com/xooxoxxo/tagave/commit/d084f8a), [cf437c3](https://github.com/xooxoxxo/tagave/commit/cf437c3))
- **Signed releases.** Each release ships a manifest signed with the project's release key, listing every image by digest. The updater and the installer refuse a release that is unsigned, altered or older than the one you run. ([cf437c3](https://github.com/xooxoxxo/tagave/commit/cf437c3), [935060e](https://github.com/xooxoxxo/tagave/commit/935060e))
- **Disk space warnings.** Settings › Storage shows free space; the owner sees a notice at 85 % full, and the doctor fails at 95 %. An update the disk can't take is refused before it starts. ([2cd8584](https://github.com/xooxoxxo/tagave/commit/2cd8584), [c6dc762](https://github.com/xooxoxxo/tagave/commit/c6dc762), [6d1b9c5](https://github.com/xooxoxxo/tagave/commit/6d1b9c5))
- **Backups by kind.** Settings › Backups shows nightly, manual, before-update and before-restore backups separately, each with its own retention. ([8550cae](https://github.com/xooxoxxo/tagave/commit/8550cae), [25f37d5](https://github.com/xooxoxxo/tagave/commit/25f37d5))

### Improved

- **Album page.** Tracks / Editions / About / Activity appear in Maintenance only; the details are two short lines; Play sits in the title row and says how far the player's first scan is. ([b37134d](https://github.com/xooxoxxo/tagave/commit/b37134d))
- **Updates clean up after themselves.** Old images are removed after a successful update. ([7dc16fe](https://github.com/xooxoxxo/tagave/commit/7dc16fe))

### Fixed

- Settings › Storage said "Only the owner can see this page" for every error; it now says what failed, e.g. the database being down. ([e88dcba](https://github.com/xooxoxxo/tagave/commit/e88dcba))
- The updater wrote `.env` and `compose.yml` as root; it now keeps each file's owner and mode. ([f9de5ca](https://github.com/xooxoxxo/tagave/commit/f9de5ca))
- An update could hang while the updater replaced itself; it now waits and says so. ([51c51e1](https://github.com/xooxoxxo/tagave/commit/51c51e1), [a0794bf](https://github.com/xooxoxxo/tagave/commit/a0794bf))
- The doctor could hang creating the backup or cache folder. ([e5b25ed](https://github.com/xooxoxxo/tagave/commit/e5b25ed))
- Removing a person ends their player access and their invite links. ([c6a2cb4](https://github.com/xooxoxxo/tagave/commit/c6a2cb4))
- One-time links and Last.fm tokens no longer appear in the request log. ([4acfa0a](https://github.com/xooxoxxo/tagave/commit/4acfa0a))

### For self-hosters

- **Rename.** Packages are `@tagave/*`; settings are `TAGAVE_*` (`LINER_VERSION` is now `TAGAVE_BUILD_VERSION`); the CLI is `tagave-doctor` (`liner-doctor` still works); new backups are `tagave-<time>.pgdump`, old `liner-*` dumps are still listed and restorable. ([85f852f](https://github.com/xooxoxxo/tagave/commit/85f852f), [3544dca](https://github.com/xooxoxxo/tagave/commit/3544dca))
- **Migrations:** 0042 tagave names, 0043 users and roles, 0044 per-person player, 0045 retired player accounts.
- **Images are pinned by digest** in `compose.yml` (`TAGAVE_DIGEST_*`). The release key's public half is in `deploy/release-keys/` (key id `71fba65e021ad172`).
- **Installer:** `./install-tagave.sh enable-module player` / `disable-module player`; keeps the newest 3 pre-update dumps.

**All changes:** [v0.8.0...v0.9.0](https://github.com/xooxoxxo/tagave/compare/v0.8.0...v0.9.0)

## [v0.8.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.8.0) (2026-10-15)

**Minor release (0.7 → 0.8).** tagave can now play your albums, through an optional player you turn on with one command or a Subsonic server you already run.

### Before you update

- **Going back to 0.7 means a restore.** This update changes the database (migration 0041). The updater takes a backup first and restores it on its own if the update fails; to return to 0.7 later, follow [Roll back](https://github.com/xooxoxxo/tagave/blob/v0.8.0/docs/operations.md#roll-back).
- **The player stays off.** Nothing changes for you unless you turn it on; the new `TAGAVE_PLAYER_*` settings are written only by `enable-player`.

### New

- **Play albums in tagave.** Play and Play from here on the album page, a player bar at the bottom of every page that keeps playing while you browse, the next track loaded ahead, Space to pause, and your keyboard's or phone's media keys. The bar only appears once a player is set up and answers. ([a636864](https://github.com/xooxoxxo/tagave/commit/a636864), [33e465a](https://github.com/xooxoxxo/tagave/commit/33e465a))
- **Settings › Playback.** Choose the bundled player or your own Navidrome (or any Subsonic-compatible server), and pick a streaming quality per device. ([a636864](https://github.com/xooxoxxo/tagave/commit/a636864))
- **The player keeps up with your edits.** After tagave writes tags, it asks the player to rescan just that folder. ([33e465a](https://github.com/xooxoxxo/tagave/commit/33e465a))

### Improved

- tagave calls itself tagave in messages, the API docs and the user agent it sends to MusicBrainz, Discogs and the Cover Art Archive. Setting names, `liner-doctor` and the database name are unchanged. ([f2feac5](https://github.com/xooxoxxo/tagave/commit/f2feac5))

### For self-hosters

- **Turning the player on.** `./install-tagave.sh enable-player` (or `--with-player` when installing) adds the `player` profile, generates Navidrome's admin password and encryption key into `.env` only, and starts it; `disable-player` turns it off and asks before deleting its data. Single-computer installs only for now; on a split install, run your own Navidrome and use Settings › Playback. See [Play your music](https://github.com/xooxoxxo/tagave/blob/v0.8.0/docs/install.md#play-your-music-optional-player). ([772d958](https://github.com/xooxoxxo/tagave/commit/772d958), [f746b64](https://github.com/xooxoxxo/tagave/commit/f746b64))
- **The player is unmodified Navidrome 0.64.0.** It reads the music folder read-only (even with `--music-writable`), keeps its data in the `player-data` volume, and is capped at 512 MB and one core. Its port, 4533 by default (`--player-port`), is meant for phone apps at home: never forward it from your router. ([772d958](https://github.com/xooxoxxo/tagave/commit/772d958))
- **Updates and the player.** When a release pins a new Navidrome, the update copies the player's data first and a roll back puts it back. A player that does not come back after an update only warns. ([772d958](https://github.com/xooxoxxo/tagave/commit/772d958))
- **Migration:** 0041 player (track map, play events, scan requests).
- **New settings** in `compose.yml`: `TAGAVE_PLAYER_URL`, `TAGAVE_PLAYER_USER`, `TAGAVE_PLAYER_PASSWORD`, `TAGAVE_PLAYER_ENCRYPTION_KEY`, `TAGAVE_PLAYER_PORT`, `TAGAVE_PLAYER_IMAGE` (an override; not supported).

**All changes:** [v0.7.7...v0.8.0](https://github.com/xooxoxxo/tagave/compare/v0.7.7...v0.8.0)

## [v0.7.7](https://github.com/xooxoxxo/tagave/releases/tag/v0.7.7) (2026-10-15)

_Generated from the commits; not edited by hand._

**Patch release (0.7.6 → 0.7.7).**

### Before you update

- Nothing to do before this update.

### New

- **web:** Notice a newer server build and reload safely after an update ([949e18e](https://github.com/xooxoxxo/tagave/commit/949e18e))

### Fixed

- **api:** Answer a missing build asset with 404, not the app shell ([6752d58](https://github.com/xooxoxxo/tagave/commit/6752d58))
- **web:** Plain empty states on Home ([8720d30](https://github.com/xooxoxxo/tagave/commit/8720d30))

**All changes:** [v0.7.6...v0.7.7](https://github.com/xooxoxxo/tagave/compare/v0.7.6...v0.7.7)

## [v0.7.6](https://github.com/xooxoxxo/tagave/releases/tag/v0.7.6) (2026-10-13)

_Generated from the commits; not edited by hand._

**Patch release (0.7.5 → 0.7.6).**

### Before you update

- **Going back to 0.7.5 means a restore.** This update changes the database (migration 0040). The updater takes a backup first and restores it on its own if the update fails; to return to 0.7.5 later, follow [Going back](https://github.com/xooxoxxo/tagave/blob/v0.7.6/docs/operations.md).

### New

- **api:** Albums matched by tags belong to their artist ([83d642f](https://github.com/xooxoxxo/tagave/commit/83d642f))
- **web:** The new artist page, name first or like albums ([69c9ed2](https://github.com/xooxoxxo/tagave/commit/69c9ed2))
- **web:** A Storybook component library with story tests ([eae9837](https://github.com/xooxoxxo/tagave/commit/eae9837))

### Fixed

- **core:** Artist dates come from MusicBrainz life-span ([6baf7d4](https://github.com/xooxoxxo/tagave/commit/6baf7d4))
- **web:** The segmented control and tab pill sit dead centre ([c6d6860](https://github.com/xooxoxxo/tagave/commit/c6d6860))
- **worker:** Enrich an artist under a library that holds its albums ([e7990cd](https://github.com/xooxoxxo/tagave/commit/e7990cd))

### For self-hosters

- **Migrations:** 0040 artist tag albums.

**All changes:** [v0.7.5...v0.7.6](https://github.com/xooxoxxo/tagave/compare/v0.7.5...v0.7.6)

## [v0.7.5](https://github.com/xooxoxxo/tagave/releases/tag/v0.7.5) (2026-10-11)

_Generated from the commits; not edited by hand._

**Patch release (0.7.4 → 0.7.5).**

### Before you update

- Nothing to do before this update.

### New

- **web:** Opt-in freeze diagnostics in the browser console ([2a13c2b](https://github.com/xooxoxxo/tagave/commit/2a13c2b))

### Fixed

- **web:** Short-album artwork no longer freezes the album page ([d354b9f](https://github.com/xooxoxxo/tagave/commit/d354b9f))
- **web:** The live job stream comes back after a 502 ([a0d6b4f](https://github.com/xooxoxxo/tagave/commit/a0d6b4f))

**All changes:** [v0.7.4...v0.7.5](https://github.com/xooxoxxo/tagave/compare/v0.7.4...v0.7.5)

## [v0.7.4](https://github.com/xooxoxxo/tagave/releases/tag/v0.7.4) (2026-10-11)

_Generated from the commits; not edited by hand._

**Patch release (0.7.3 → 0.7.4).**

### Before you update

- Nothing to do before this update.

### Fixed

- **web:** Passkey re-verification can be stopped and never waits on the sign-in request ([0fb6beb](https://github.com/xooxoxxo/tagave/commit/0fb6beb))
- **web:** Settings › Updates matches the other Settings pages ([def8af6](https://github.com/xooxoxxo/tagave/commit/def8af6))

**All changes:** [v0.7.3...v0.7.4](https://github.com/xooxoxxo/tagave/compare/v0.7.3...v0.7.4)

## [v0.7.3](https://github.com/xooxoxxo/tagave/releases/tag/v0.7.3) (2026-10-11)

_Generated from the commits; not edited by hand._

**Patch release (0.7.2 → 0.7.3).**

### Before you update

- Nothing to do before this update.

### Fixed

- **web:** Sizes under 1 KB show whole bytes; 0.7.3 ([5d61e34](https://github.com/xooxoxxo/tagave/commit/5d61e34))

**All changes:** [v0.7.2...v0.7.3](https://github.com/xooxoxxo/tagave/compare/v0.7.2...v0.7.3)

## [v0.7.2](https://github.com/xooxoxxo/tagave/releases/tag/v0.7.2) (2026-10-11)

_Generated from the commits; not edited by hand._

**Patch release (0.7.1 → 0.7.2).**

### Before you update

- **Settings in `deploy/compose.yml`:** added `TAGAVE_MUSIC_MODE`.

### For self-hosters

- **installer:** --music-writable mounts the music read-write for tag writes ([60518b3](https://github.com/xooxoxxo/tagave/commit/60518b3))

**All changes:** [v0.7.1...v0.7.2](https://github.com/xooxoxxo/tagave/compare/v0.7.1...v0.7.2)

## [v0.7.1](https://github.com/xooxoxxo/tagave/releases/tag/v0.7.1) (2026-10-11)

_Generated from the commits; not edited by hand._

**Patch release (0.7.0 → 0.7.1).**

### Before you update

- **Going back to 0.7.0 means a restore.** This update changes the database (migration 0039). The updater takes a backup first and restores it on its own if the update fails; to return to 0.7.0 later, follow [Going back](https://github.com/xooxoxxo/tagave/blob/v0.7.1/docs/operations.md).
- **Settings in `deploy/compose.yml`:** added `TAGAVE_INSTALL_DIR`, `TAGAVE_UPDATER_HEALTH_TIMEOUT`, `TAGAVE_UPDATER_MIN_FREE_MB`, `TAGAVE_UPDATER_URL`.

### New

- **auth:** Step-up for one-time sensitive actions (5 minutes) ([9247305](https://github.com/xooxoxxo/tagave/commit/9247305))
- **updates:** Start and follow an in-app update from Settings > Updates ([79c6994](https://github.com/xooxoxxo/tagave/commit/79c6994))

### For self-hosters

- **Migrations:** 0039 auth step up.
- **installer:** --with-updater, enable-updater and disable-updater; docs ([16dffe3](https://github.com/xooxoxxo/tagave/commit/16dffe3))
- **updater:** Opt-in updater service behind the compose profile "updater" ([879c524](https://github.com/xooxoxxo/tagave/commit/879c524))

**All changes:** [v0.7.0...v0.7.1](https://github.com/xooxoxxo/tagave/compare/v0.7.0...v0.7.1)

## [v0.7.0](https://github.com/xooxoxxo/tagave/releases/tag/v0.7.0) (2026-10-11)

_Generated from the commits; not edited by hand._

**Minor release (0.6 → 0.7).**

### Before you update

- **Going back to 0.6 means a restore.** This update changes the database (migrations 0035–0038). The updater takes a backup first and restores it on its own if the update fails; to return to 0.6 later, follow [Going back](https://github.com/xooxoxxo/tagave/blob/v0.7.0/docs/operations.md).
- **Settings in `.env.example`:** added `ALLOWED_ORIGINS`, `TRUST_PROXY`.
- **Settings in `deploy/compose.yml`:** added `ALLOWED_ORIGINS`, `PUBLIC_URL`, `TRUST_PROXY`.

### New

- **auth:** @liner/auth with Better Auth, migration 0035 and the session bridge (L1 wip) ([24e5fa1](https://github.com/xooxoxxo/tagave/commit/24e5fa1))
- **auth:** L1 zero-lockout tests, PUBLIC_URL everywhere, 12-char setup password ([45f4c83](https://github.com/xooxoxxo/tagave/commit/45f4c83))
- **auth:** L3 server side - TOTP, backup codes, revocable trusted devices, reseal ([a7a06ba](https://github.com/xooxoxxo/tagave/commit/a7a06ba))
- **auth:** L4 server side - passkeys and security keys, doctor PUBLIC_URL check ([295a34d](https://github.com/xooxoxxo/tagave/commit/295a34d))
- **review:** Match percent, auto-accept rules, pasted editions ([4c9c190](https://github.com/xooxoxxo/tagave/commit/4c9c190))
- **web:** One page shell, inline back button, contextual Maintenance ([c3a2f4a](https://github.com/xooxoxxo/tagave/commit/c3a2f4a))
- **web:** Raindrop sliding pill for tabs and segmented controls ([f5f5b30](https://github.com/xooxoxxo/tagave/commit/f5f5b30))
- **web:** Pill settles like a small spring, overshoot capped at 3px ([076d336](https://github.com/xooxoxxo/tagave/commit/076d336))
- **web:** Kiosk Home, smooth cover hover, tinted placeholders ([ab81b17](https://github.com/xooxoxxo/tagave/commit/ab81b17))
- **web:** Plan page field filter collapses to one fixed-height line ([033d979](https://github.com/xooxoxxo/tagave/commit/033d979))
- **web:** Fix tags wizard help is a shortcuts popover, not a growing panel ([f9390e4](https://github.com/xooxoxxo/tagave/commit/f9390e4))
- **web:** Album page flow with docking header keys ([365e6d5](https://github.com/xooxoxxo/tagave/commit/365e6d5))
- **web:** L2 sign-in and sign-out on the Better Auth client ([d9e5726](https://github.com/xooxoxxo/tagave/commit/d9e5726))
- **web:** L3 Settings > Security - authenticator app, backup codes, trusted devices, password ([302d827](https://github.com/xooxoxxo/tagave/commit/302d827))
- **web:** L4 passkeys - Security section, passkey sign-in with conditional UI, Protect your account step ([be9eb8e](https://github.com/xooxoxxo/tagave/commit/be9eb8e))
- **web:** Sidebar padding, search placement, wordmark and short-album art settings ([a9dd25f](https://github.com/xooxoxxo/tagave/commit/a9dd25f))
- **web:** Album sections switcher sticks under the header on desktop ([d5f1ab0](https://github.com/xooxoxxo/tagave/commit/d5f1ab0))
- **web:** Review matches compares the edition with what's on disk ([8239dc3](https://github.com/xooxoxxo/tagave/commit/8239dc3))
- Archive finished tag plans; Create plan becomes a plus beside the title ([3226590](https://github.com/xooxoxxo/tagave/commit/3226590))
- Settings > Storage with disk use and tag-change cleanup ([b4045e4](https://github.com/xooxoxxo/tagave/commit/b4045e4))

### Improved

- **web:** Lazy routes, markdown off the album page, one job stream per browser ([6be1b37](https://github.com/xooxoxxo/tagave/commit/6be1b37))
- Precomputed artists list, cheap gap counts, scan-root counts, album detail ([dfeebe4](https://github.com/xooxoxxo/tagave/commit/dfeebe4))

### Fixed

- **api:** Setup-required works without the auth pool (system route tests) ([4051095](https://github.com/xooxoxxo/tagave/commit/4051095))
- **api:** Survive DB connection drops; precompressed, cached static files ([de9c1bc](https://github.com/xooxoxxo/tagave/commit/de9c1bc))
- **api:** Boss test uses pg-boss 12 stop options ([10a5aab](https://github.com/xooxoxxo/tagave/commit/10a5aab))
- **deploy:** Coolify PUBLIC_URL reads the declared SERVICE_URL_APP_3000 ([8072e2b](https://github.com/xooxoxxo/tagave/commit/8072e2b))
- **deploy:** Workers get @liner/auth; manifests copied with their folders ([fdc1235](https://github.com/xooxoxxo/tagave/commit/fdc1235))
- **web:** "Use this edition" waits for the server, then moves the copy once ([b581389](https://github.com/xooxoxxo/tagave/commit/b581389))
- **web:** Give the editions action column a real width ([c32e8f4](https://github.com/xooxoxxo/tagave/commit/c32e8f4))
- **web:** Back after Fix tags no longer reopens the finished wizard ([1328ab0](https://github.com/xooxoxxo/tagave/commit/1328ab0))
- **web:** Tag changes list stacks on phones instead of one letter per line ([337e8f8](https://github.com/xooxoxxo/tagave/commit/337e8f8))
- **web:** Shortcuts popover fits inside the wizard on a phone ([61d5c0b](https://github.com/xooxoxxo/tagave/commit/61d5c0b))
- **web:** Shortcut keys use the kbd radius token ([b5a7399](https://github.com/xooxoxxo/tagave/commit/b5a7399))
- **web:** Kiosk Home fits with its footer; album title reads its own direction ([f6deea0](https://github.com/xooxoxxo/tagave/commit/f6deea0))
- **web:** Album upkeep block takes no room when empty ([f717d08](https://github.com/xooxoxxo/tagave/commit/f717d08))
- **web:** Detail app bar padding and 30px back key; Enriching where the biography lands ([0ec71b3](https://github.com/xooxoxxo/tagave/commit/0ec71b3))
- **web:** Drop the slogan lines ([6f4ab8d](https://github.com/xooxoxxo/tagave/commit/6f4ab8d))
- **web:** Album page on desktop - sections above the tracks, flat header ([fda1ae3](https://github.com/xooxoxxo/tagave/commit/fda1ae3))
- **worker:** Back off retries, keep outages from deferring releases ([37d8c2a](https://github.com/xooxoxxo/tagave/commit/37d8c2a))
- Rr12 merge follow-ups for pg-boss 12 and the page shell contract ([74ca31b](https://github.com/xooxoxxo/tagave/commit/74ca31b))

### For self-hosters

- **Migrations:** 0035 perf indexes artist list, 0036 better auth, 0037 tag plan archive, 0038 auto accept rules.
- Log caps, Postgres sized for the VM, systemd units for split workers ([791e1b2](https://github.com/xooxoxxo/tagave/commit/791e1b2))

**All changes:** [v0.6.1...v0.7.0](https://github.com/xooxoxxo/tagave/compare/v0.6.1...v0.7.0)

## [v0.6.1](https://github.com/xooxoxxo/tagave/releases/tag/v0.6.1) (2026-10-02)

_Generated from the commits; not edited by hand._

**Patch release (0.6.0 → 0.6.1).**

### Before you update

- Nothing to do before this update.

### Fixed

- **ci:** Explicit ifs in the installer test ([10860b9](https://github.com/xooxoxxo/tagave/commit/10860b9))
- **worker:** Replace an album's tracks atomically under a per-album lock ([b817fc3](https://github.com/xooxoxxo/tagave/commit/b817fc3))

**All changes:** [v0.6.0...v0.6.1](https://github.com/xooxoxxo/tagave/compare/v0.6.0...v0.6.1)
