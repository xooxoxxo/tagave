# Share your library outside your home

This guide puts tagave on a public https address, so the people you invite can listen from anywhere: in the browser, as an app on their home screen, and in Subsonic phone apps.

The guided way is a Cloudflare Tunnel. Your own https reverse proxy works too ([below](#your-own-reverse-proxy-instead)).

## What you get

- **Invite-only accounts.** Nobody can sign up, unless a login service (OIDC) has **Anyone can join** on: then anyone it lets in joins as a listener. Check that setting and its **Group** (Settings › People › Sign-in service) before you publish the address. Each person signs in with their own account and password, and can add a passkey or an authenticator app.
- **A setup code.** A fresh install on a public address asks for a one-time code before it creates the owner, so a stranger who finds it first cannot claim it. See [Finish setup](#finish-setup).
- **Phone apps at the same address.** With the bundled player on, tagave answers Subsonic apps itself at `https://music.example.com`. Port 4533 no longer needs to be reachable from anywhere but this computer.
- **Cast works.** A Chromecast needs an https address with a public certificate. A tunnel gives you one.
- **Checks.** Settings › Status and `tagave-doctor` warn about plain http, owners and editors without a second sign-in step, a player port open on your network, and a tunnel that is not connected.

Every listener streams through Cloudflare, you included if you use the public address at home. Read [the CDN terms](#the-cdn-terms) before you invite many people.

## Cloudflare Tunnel, step by step

You need a Cloudflare account (the free plan is enough) and a domain on it. The examples use `music.example.com`.

1. **Create the tunnel.** In the Cloudflare dashboard, open **Networking › Tunnels** and press **Create a tunnel**. Give it a name. Cloudflare shows an install command with a long token in it. Copy only the token: the long string at the end of the command. You do not run the command: tagave runs `cloudflared` for you.
2. **Add the route.** Leave the install-command screen and go back to **Networking › Tunnels**. Click the tunnel's name, then its **Routes** tab, **Add route › Published application**. (**Networking › Routes** is another page, for private networks.) Set **Subdomain** to `music`, **Domain** to `example.com`, leave the path empty, and set **Service URL** to `http://app:3000`. Press **Add route**.
3. **Turn it on in tagave.** Open **Settings › Remote access**, enter **Address** (`https://music.example.com`), paste **Tunnel token**, and press **Turn on** ([From Settings](#from-settings)). This needs the [in-app updater](security.md#the-in-app-updater). Or, from the install folder:

   ```sh
   ./install-tagave.sh enable-tunnel --public-url https://music.example.com
   ```

   It asks for the token and does not show it as you type. To read it from a file instead, put the token in a file only you can read and add `--tunnel-token-file FILE`. The token never goes on the command line.

`enable-tunnel` says what it changes and asks first (`--yes` skips the question, `--no-start` writes the settings and starts nothing). It:

- keeps the token in `secrets/tunnel-token` in the install folder, mode 600, mounted read-only into `cloudflared`;
- sets `PUBLIC_URL` to the public address. See [Changing the address](#changing-the-address);
- sets `ALLOW_INSECURE_HTTP=false`, so the first account cannot be made over plain http on the app's port;
- publishes the player's port on this computer only (`TAGAVE_PLAYER_BIND=127.0.0.1`). `--keep-player-port` leaves it on your network, on the address `TAGAVE_PLAYER_BIND` names if you set one;
- starts `cloudflared` (compose profile `tunnel`), recreating it when the token is new, and restarts the app;
- waits up to a minute for `cloudflared` to connect, then says whether it connected and whether the public address answers.

It works on the roles `all` and `app`. The app's own port (`TAGAVE_PORT`, 3100) stays published on the host's addresses. Block it with your provider's firewall: ufw does not close Docker's ports.

`./install-tagave.sh disable-tunnel` removes the tunnel. It keeps the token file unless you add `--delete-data`, and it leaves `PUBLIC_URL` as it is. If Docker cannot remove `cloudflared`, it stops and changes nothing.

Settings › Status shows **Tunnel** as passed once `cloudflared` is connected.

### From Settings

Before you press **Turn on**, the page lists who the change affects. The token goes only into files in `secrets/`, mode 600.

- **The address check.** Before tagave changes its address, it asks `https://music.example.com/api/v1/tunnel/proof` for an answer only this install can give. If the address answers with something else, tagave's address does not change. Behind Cloudflare Access, let `/api/v1/tunnel/proof` through Access, or use `enable-tunnel`.
- **Sign-in.** **Turn on** and **Turn off** ask you to confirm again (passkey, authenticator app or password) in this session. A move to another address (**Turn on**, **Change address**, **Turn off**) needs a password on your account, plus an authenticator app if you have a passkey. A passkey alone is enough when the host name stays the same and the address is https or localhost. A login service (OIDC) does not count.
- **Replace token.** The new token runs on a second, temporary `cloudflared` first. The running one is replaced only once the new one connects, and from then on the new token is kept. A token for another tunnel is refused while the tunnel is on, and so is any token when the running `cloudflared` does not name its tunnel: turn it off first.
- **Change address** keeps the saved token. While `cloudflared` runs, it is checked the same way first; if it does not connect, nothing changes: use **Replace token**.
- **Turn off** asks for **Address after**: the address from before the tunnel, or empty when `enable-tunnel` turned it on. tagave switches to that address and keeps `cloudflared` running. Within 10 minutes, open Settings › Remote access at that address (the page links to it) and sign in there anew: only then does tagave stop `cloudflared`, and delete the token if you set **Delete the saved token** to On. An address that goes through the same tunnel is refused. With no sign-in in time, the tunnel address is put back.

### Finish setup

On a public address, the setup wizard asks for a **Setup code** on the Owner account step. The code is in the app's log once at start (`Setup code: ABCD-EFGH`). To print it again, run either of these from the install folder:

```sh
./install-tagave.sh status
docker compose exec app node packages/doctor/dist/cli.js setup-code
```

Run `tagave-doctor setup-code` in the app container, as above. Elsewhere it may answer `No setup pending`, because it looks for the code in `CACHE_DIR`. The code ends when the owner exists.

## Cloudflare settings for the free plan

tagave limits sign-in tries and phone-app logins itself. These settings add a layer in front and keep Cloudflare from getting in the way. Each one is a single rule in your zone's dashboard.

**A rate limiting rule.** The free plan allows one. Use it for sign-in only. In **Security rules**, press **Create rule › Rate limiting rules**:

- match **URI Path** contains `/api/auth/`;
- **With the same characteristics**: IP;
- **When rate exceeds**: 30 requests per 10 seconds;
- **Choose action**: Block, **Duration** 10 seconds.

Leave `/rest/` out of it. The rule counts every request, not only failed ones, and a phone app loading covers or syncing an album sends many. A block would stop playback for everyone behind your home's address. tagave limits failed phone-app logins itself ([Phone apps](#phone-apps)).

**A country rule (optional).** In **Security rules**, press **Create rule › Custom rules**. Match **Country** is not in the countries your listeners are in, and choose **Block**. A listener who travels is then blocked too.

**Bot Fight Mode off.** It cannot be skipped for some paths, and it challenges phone apps and other clients that are not browsers. Phone apps then fail to sign in. Leave it off.

**A Cache Rule.** On the **Cache Rules** page, press **Create rule**. Match **URI Path** contains `/rest/`, or **URI Path** contains `/api/v1/player/`, and under **Cache eligibility** select **Bypass cache**. Cloudflare does not cache these paths by default, and tagave marks the phone-app answers `private, no-store`. The rule keeps it that way if you change other cache settings later.

## Phone apps

Each person who wants a phone app:

1. Opens **Your settings › Listening** in tagave and sets a **Phone password** (at least 12 characters). The **Player account** group shows their **User name** and the **Server address**.
2. In the app, enters the server address (`https://music.example.com`), that user name and that password.

Symfonium, Amperfy, play:Sub, Substreamer and Tempus need nothing else. The address is the same at home and away.

Phone-app logins are limited: 10 failed tries per user name and 30 per address in 15 minutes, then the app gets HTTP 429 until the time is up. Each person can stream or download 6 tracks at once (`TAGAVE_PHONE_MAX_STREAMS`), and the whole server 48 (`TAGAVE_PHONE_MAX_STREAMS_TOTAL`). Apps that download whole albums for offline use may need their parallel downloads set to 6 or fewer. A person whose tagave account is turned off can no longer sign in from any app.

After 10 wrong passwords for one user name, phone apps for that name pause for the rest of the 15 minutes. Only a request with the exact credential that worked in the last minute gets through; apps that send a new salt with each request pause too.

## Listen from a terminal

Use the same public address with `tagave login https://music.example.com`. Open the link on a phone or computer, check the device code and approve it with your tagave account. The terminal has its own sign-in under **Account & security → Trusted devices**. If the owner put Cloudflare Access in front of tagave, the CLI also supports an Access service token. [Terminal player setup](terminal-player.md#sign-in-and-play-an-album)

## Check a tunnel problem

Open **Settings → Remote access** and read the result of the last change. Expand **Log** for connector details. If the public address check fails, compare the hostname and the service URL in the Cloudflare route with the values in [the setup steps](#cloudflare-tunnel-step-by-step). A connected tunnel can still point to the wrong service.

If **Turn off** is waiting for confirmation, open the return address shown on the page and sign in there in a browser within ten minutes. If time runs out, tagave puts the tunnel address back. For a failed token change, read the result before retrying. It tells you if anything stayed changed.

## Changing the address

`enable-tunnel` makes the public address tagave's address everywhere, at home too.

- **An old http address stops signing in.** With an https `PUBLIC_URL`, the session cookie is sent over https only, so a browser at `http://192.168.1.10:3100` cannot stay signed in. Use the public address, or an https name on your tailnet.
- **An old https address keeps working** for password sign-in. `enable-tunnel` adds it to `ALLOWED_ORIGINS`.
- **Passkeys must be added again** at the new address. A passkey belongs to one host name. `tagave-doctor` warns while old ones remain.
- **A login service (OIDC)** needs the new redirect URI: `https://music.example.com/api/auth/callback/oidc`.

## The CDN terms

Cloudflare's terms for the Free, Pro and Business plans let it limit a site that serves "video or a disproportionate percentage of pictures, audio files, or other large files" without its paid services. The Tunnel FAQ says this covers published application routes, so it covers tagave on a tunnel. Private routes (the Cloudflare One Client) are exempt.

No case of Cloudflare enforcing this against a music server is known. It is still a risk you take on, and the more people stream, the larger it is. For heavy use, or if you get a notice:

- [Tailscale](https://tailscale.com) or WireGuard for your listeners;
- Cloudflare private routes, where every listener installs the Cloudflare One Client;
- your own https reverse proxy on a forwarded port ([below](#your-own-reverse-proxy-instead)).

tagave's own protection is the same behind any of them.

## Optional: Cloudflare Access for a small group

Cloudflare Access can ask for a login before anyone reaches tagave. The free plan covers 50 people, and every person who logs in through Access takes one of those seats. tagave's own sign-in is still what guards your library. Access only adds a second door.

1. Add a self-hosted Access application for `music.example.com` with an **Allow** policy that lists your listeners' emails.
2. Phone apps and cast devices cannot log in to Access. Add a second self-hosted application for the paths `/rest/*`, `/api/v1/player/cast/*` and `/api/v1/player/cast-cover/*` on the same host, with a **Bypass** policy for everyone.

Cloudflare does not log Bypass requests. On those paths, tagave's own checks are the only guard: phone-app logins with their limits, and cast links signed for one track and one person.

## Uploads over 100 MB

Cloudflare refuses requests larger than 100 MB on the free plan. Large uploads to the Drop pool fail through the tunnel. Add albums to the Drop pool from your home network or over a VPN.

## Your router

- **With a tunnel,** forward no port. `cloudflared` connects out to Cloudflare.
- **With your own front,** forward only port 443 to your reverse proxy. Turn on your router's country blocking and intrusion detection, if it has them (UniFi and most others do).
- **To keep home streams off Cloudflare,** add a local DNS record that points `music.example.com` at a reverse proxy on your network. That proxy must serve https with a certificate for `music.example.com`, because tagave's address is https. A record that points straight at port 3100 does not work.

## One-click platforms

The Portainer, Dokploy and Coolify templates, and the Compose Manager stack on Unraid, do not include the tunnel. Add this service to the stack, next to `app`:

```yaml
  tunnel:
    image: cloudflare/cloudflared:2026.10.7
    command: ["tunnel", "--no-autoupdate", "run"]
    environment:
      TUNNEL_TOKEN: ${TUNNEL_TOKEN:?set TUNNEL_TOKEN to the tunnel token}
    restart: unless-stopped
```

Set `TUNNEL_TOKEN` as a secret variable in the platform. A token in an environment variable shows in `docker inspect`; where the platform has file secrets, mount the token as a file and set `TUNNEL_TOKEN_FILE` to its path instead. Set `PUBLIC_URL` to `https://music.example.com` and `ALLOW_INSECURE_HTTP=false` (most templates default to `true`). On Coolify, `PUBLIC_URL` comes from the app service's domain (`SERVICE_URL_APP_3000`): set that domain to `https://music.example.com` instead. The route's **Service URL** is `http://app:3000`. These templates have no bundled player, so phone apps use a player server of your own.

## Your own reverse proxy instead

Caddy, nginx, Traefik or a tunnel to a VPS work the same way: tagave's setup code, sign-in limits, phone-app gateway and checks do not depend on Cloudflare. Set `PUBLIC_URL` to the https address, forward only 443, and follow [Behind a reverse proxy](install.md#behind-a-reverse-proxy) and [Security: Reverse proxy and client addresses](security.md#reverse-proxy-and-client-addresses).

**Tailscale Funnel** makes a `*.ts.net` address public. tagave treats `*.ts.net` as private and does not run the public-address checks for it. Finish setup before you turn Funnel on.
