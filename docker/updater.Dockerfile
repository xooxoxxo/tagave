# tagave updater (opt-in, compose profile "updater"). A small image of its
# own rather than the app image: it needs the Docker CLI and the compose
# plugin, which the app image should not carry, and it needs nothing of the
# app (no web build, no pg_dump; backups and restores run inside the app
# container through `docker compose exec/run`).

# Build stage: compile packages/updater (no runtime dependencies).
FROM node:24-alpine AS builder

WORKDIR /app

RUN npm install -g pnpm@10.34.6

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/api/package.json ./packages/api/
COPY packages/auth/package.json ./packages/auth/
COPY packages/core/package.json ./packages/core/
COPY packages/db/package.json ./packages/db/
COPY packages/doctor/package.json ./packages/doctor/
COPY packages/music-connections/package.json ./packages/music-connections/
COPY packages/shared/package.json ./packages/shared/
COPY packages/updater/package.json ./packages/updater/
COPY packages/web/package.json ./packages/web/
COPY packages/worker/package.json ./packages/worker/

RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts --store-dir /pnpm/store --filter @tagave/updater...

COPY packages ./packages
RUN pnpm --filter @tagave/updater... build

# The public release keys (deploy/release-keys/*.pem). A test build swaps
# them with --build-context releasekeys=<folder>; a release build never does.
FROM scratch AS releasekeys
COPY deploy/release-keys/ /

# Runtime: the official Docker CLI image (docker + compose plugin) plus Node.
FROM docker:29-cli

RUN apk add --no-cache nodejs

WORKDIR /opt/tagave/updater
COPY --from=builder /app/packages/updater/package.json ./package.json
COPY --from=builder /app/packages/updater/dist ./dist

# The compose files of this release: an update copies them into the install
# folder, as install-tagave.sh update does.
COPY deploy/compose.yml deploy/compose.db-published.yml /opt/tagave/deploy/

# The keys every release manifest must be signed with (release.ts): an
# update or a module is refused unless its manifest verifies against one.
COPY --from=releasekeys / /opt/tagave/release-keys/

ARG GIT_SHA=unknown
ARG BUILT_AT=unknown
ARG TAGAVE_BUILD_VERSION=
ENV TAGAVE_GIT_SHA=$GIT_SHA \
    TAGAVE_BUILT_AT=$BUILT_AT \
    TAGAVE_BUILD_VERSION=$TAGAVE_BUILD_VERSION \
    NODE_ENV=production

ENTRYPOINT []
CMD ["node", "/opt/tagave/updater/dist/main.js"]
