# Features

tagave is a catalog brain for a large music archive. It identifies every album against MusicBrainz and Discogs, shows gaps in your collection, and keeps track of what you own.

## Listen on your own devices

With the music player enabled, each listener has a queue, likes, playlists and listening history. Start an album in the browser, open tagave on your phone to control it, or send playback to another available device. You can also use AirPlay or Chromecast. In the web player, the DJ module adds automatic transitions and a two-deck view with tempo sync, EQ, filter and echo.

| Where you want to listen | How to start |
|---|---|
| A Mac or Linux terminal | Sign in with a device code, search for an album, then play it. The player runs in the background. [Terminal player](terminal-player.md) |
| A browser away from home | The owner can add a public HTTPS address under **Settings → Remote access**. Each listener uses their own account. [Set up a Cloudflare Tunnel](remote-access.md#cloudflare-tunnel-step-by-step) |
| A Subsonic phone app | Set a phone password under **Your settings → Listening**, then enter the displayed address and username in the app. [Connect a phone app](remote-access.md#phone-apps) |

## Artist pages

Every artist linked to your library's albums has a profile showing their name, type (Person, Group, …), country, years active, and a biography excerpt from Wikipedia with full attribution and a link to the full article (CC BY-SA 4.0). Click any artist name to browse their discography as it appears in your library, grouped by type (Album, EP, Single, Live, Compilation, Other). Each release shows what you own: digital, physical, or both. Toggle **Follow** to curate your own artist list.

## Genres

Each album is tagged with effective genres (up to three) computed from Discogs and MusicBrainz data and weighted to surface the most relevant: top genres appear as chips, secondary styles as muted tags. Go to **Library care › Genre mapping** to customize the genre taxonomy: edit the whitelist (default: Rock, Electronic, Pop, Jazz, 13 more), add aliases to map niche styles to top-level categories (e.g., black metal → Metal), and adjust the maximum number of genres per album.

## Identification

tagave identifies albums against MusicBrainz and Discogs by matching metadata, cover art, and acoustic fingerprints. When a file's tags are wrong or missing, acoustic fingerprinting can identify it anyway. The matcher finds the exact pressing you have, not just the album, and handles multi-disc sets by pairing discs and working from disc numbers.

## Review queue

When identification finds ambiguous matches, they land in the review queue. You decide which one is correct using keyboard shortcuts, and the choice is recorded with the metadata so the same album will match correctly if scanned again.

## Gaps

tagave shows incomplete albums (missing tracks), duplicates (the same album in different formats or editions), and missing releases by artists you follow. Finding these gaps helps you know what to look for on your next record hunt.

## Physical collection

Sync your physical collection with Discogs so your shelf and your files are one catalogue. When you own an album both digitally and on vinyl, it appears in the library as owned in both formats.

No Discogs account? Keep records in tagave alone: **Add a record** starts from the barcode on the sleeve, tells you at once whether you already own it (on the shelf or on disk), and lists the pressings MusicBrainz and Discogs know. Every copy can carry its shelf location, purchase date, price and shop, and its matrix / runout etching, and these details never leave tagave. **Shelf without files** lists the records with no album on disk; with Lidarr connected, the owner can get one via Lidarr, or up to 25 at once.

## Record Store Mode

In a record shop with no signal, your phone still knows what you own. **Settings › Appearance › Offline pocket index** keeps a copy of your library on the device (on by default for an installed app or a touch screen). Offline, Search, the Collection list and the scanner answer from that copy.

**Scan** on the Collection page reads the barcode on a sleeve and says whether you own it, on the shelf or on disk. The camera needs https; without it, type the barcode by hand.

## Tag correction

tagave safely corrects tags in your music files using metadata from MusicBrainz and Discogs. The workflow is journaled and fully revertible: preview the changes before applying them, or revert to the old tags later. You can lock specific fields on an album to keep your custom values, and the locks survive reverts and are respected by future corrections.

## Album folders

The album page's **About** tab shows where the album lives on disk, relative to its music folder. From there you can list every album in that folder (**Show albums in this folder**, which filters the album grid by folder), copy the path, or open the folder itself.

**Open folder** appears once you tell tagave where your own computer sees each music folder: in **Settings › Library › Music folders**, set the folder's **Open-folder link**, for example `smb://nas/music/` or `file:///Volumes/music/`. tagave replaces the music folder's path on the server with that link and URL-encodes the rest of the album's path (so `#/!!!/2013 - Thr!!!Er` becomes `smb://nas/music/%23/!!!/2013%20-%20Thr!!!Er/`).

- `smb://` links open the folder in Finder (macOS) or File Explorer (Windows) on most systems, the first time after a confirmation from the browser.
- Browsers usually block `file://` links that come from a web page. **Copy path** is always there for that case.
- Only `smb`, `afp`, `nfs`, `file`, `http(s)`, `ftp` and `sftp` links are accepted.
