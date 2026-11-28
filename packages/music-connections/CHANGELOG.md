# Changelog

## 0.3.0

### Fixed

- `parseSince` no longer answers `410` for a cursor only because it is older than 90 days. A feed that had not changed for 90 days answered `410` on every pull, and a re-read of more than one page made `pull()` throw "410 on snapshot", so the consumer's copy stopped updating.

### Changed

- `parseSince` takes `purgedThrough` (epoch milliseconds or an ISO 8601 UTC time): the newest `changed_at` of any tombstone the provider has purged for that person and feed. A cursor at or before it gets `410`. Without it, no cursor gets `410`.
- `tombstoneDays` and `now` on `parseSince` are deprecated and ignored. They are still accepted, so existing callers type-check.
- The feed contract now says how to purge tombstones: keep them at least 90 days, purge one only when no live row of the same person and feed is at or before it, and record the newest purged time.

## 0.2.2

### Security

- Cloud metadata addresses that sat inside allowed ranges are now always blocked, for any host form: AWS IPv6 `fd00:ec2::254` (inside unique-local `fc00::/7`) and Alibaba `100.100.100.200` (inside CGNAT `100.64.0.0/10`), plus Azure WireServer `168.63.129.16` and Oracle `192.0.0.192`, including their IPv4-mapped and NAT64 forms.

## 0.2.1

### Fixed

- Installs as a git dependency under pnpm 9: `pnpm-workspace.yaml` now names the package itself (`packages: ["."]`), which pnpm 9 requires before it runs `prepare`.

## 0.2.0 (2026-10-16)

The protocol rules that each service had copied now live here, as small pure functions with tests.

### Added

- `scopes`: `providerScopes`, `parseScopeRequest` (offered scopes only, no repeats, `offline_access` only alongside a capability scope, `openid` refused), and the client-side `linkScopes`, `sharedCapabilities`, `pullableCapabilities`, `availableUngranted`, `capabilityScopes`.
- `hosts`: `isAllowedRedirect`, `isAllowedRegistration` (exactly one redirect URI), `isAllowedRemote`, `isPrivateHost`, `parseTrustedHosts`, `canonicalHttpUrl`.
- `address`: `classifyAddress`, `addressAllowed`, `checkResolvedAddresses`, `isLiteralLoopback`, `isTrustedName`, and a pure IP parser (`ipVersion`, `v4Bytes`, `v6Groups`).
- `origin`: `remoteOrigin`, `pinToOrigin`, `endpointsOf`, `revokeUrlFor`, `manifestUrl`, `MANIFEST_PATH`.
- `cursor`: `parseSince` (400 or 410) and `feedLimit`; `CURSOR_ID_BIGINT`, `CURSOR_ID_UUID`.
- `oauth`: `bearerToken`, `isPkceChallenge`, `isPkceVerifier`, `isLookupLength`.
- `limits`: named constants for token, client, state, cursor, URL, body-size and timeout limits.
- `LinkError` and `networkReason` (log-safe failure reasons), `readCapped`, `PROTOCOL`, `userAgentFor`.
- `music-connections/node`: `pinnedFetch`, `resolveTarget`, `nodeTransport`, `pinnedLookup`, `systemResolver`.

### Changed
- `pull()` never follows a redirect: it passes `redirect: "error"` to fetch and refuses any 3xx a custom fetch hands back, so a remote can't bounce the bearer token or the request to another host.

- The package builds to `dist` (`tsc -b`, also on `prepare`); `exports` give types and code from `dist`, and only `dist` is published.
- Dependency ranges accept zod 3.25+ or 4, TypeScript 5.9 or 7, and vitest 2 or 5.
- `MAX_FEED_PAGE_BYTES` moved to `limits` (still exported from the package root).
- `isAllowedRedirect` refuses IPv6 literals, `[::1]` included: `localhost` is the loopback name.
- A repeated value inside the `scope` string is now refused with `invalid_scope`; it used to be dropped silently.
- `[::1]` is refused as a redirect URI or remote; `localhost` still works.

## 0.1.0

- Capabilities, scopes and v1 schemas; cursor codec and feed page builder; pull client; conformance suite.
