# Build stage
FROM node:24-alpine AS builder

WORKDIR /app

# Install pnpm
RUN npm install -g pnpm@10.34.6

# Copy workspace manifests first so source-only edits reuse the dependency layer.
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

# Install dependencies (--ignore-scripts skips workspace prepare scripts whose
# sources are not copied yet; pnpm -r build compiles everything below).
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts --store-dir /pnpm/store

COPY packages ./packages

# Build all packages. The web bundle bakes in the same GIT_SHA and
# TAGAVE_BUILD_VERSION the server reports at /api/v1/version, so an open tab can tell
# it runs an older build after an update (web: services/buildCheck.ts).
ARG GIT_SHA=unknown
ARG TAGAVE_BUILD_VERSION=
RUN pnpm -r build

# The public release keys, as in the updater image (Settings › Modules
# checks the release's catalogue with them when there is no updater).
FROM scratch AS releasekeys
COPY deploy/release-keys/ /

# Runtime stage
FROM node:24-slim

WORKDIR /app

# pg_dump/pg_restore for the backup the app takes before it migrates, and for
# `tagave-doctor backup`. They must match the server major (postgres:16):
# Debian bookworm ships client 15,
# and pg_dump refuses a newer server, so take 16 from the PGDG repository.
RUN apt-get -o Acquire::Retries=3 update \
    && apt-get -o Acquire::Retries=3 install -y --no-install-recommends ca-certificates curl \
    && install -d /usr/share/postgresql-common/pgdg \
    && curl -fsSL --retry 5 --retry-delay 2 --retry-all-errors --connect-timeout 15 --max-time 60 \
         https://www.postgresql.org/media/keys/ACCC4CF8.asc \
         -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
    && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" \
         > /etc/apt/sources.list.d/pgdg.list \
    && apt-get -o Acquire::Retries=3 update \
    && apt-get -o Acquire::Retries=3 install -y --no-install-recommends postgresql-client-16 \
    && apt-get purge -y --auto-remove curl \
    && rm -rf /var/lib/apt/lists/*

# Install pnpm in runtime
RUN npm install -g pnpm@10.34.6

# pnpm's per-package node_modules symlink farms make selective copies
# fragile; ship the whole built workspace.
COPY --from=builder /app ./
COPY --from=releasekeys / /opt/tagave/release-keys/

# Build identity (XO-313): deploy.sh passes the commit; readBuildInfo() reads it.
ARG GIT_SHA=unknown
ARG BUILT_AT=unknown
# Empty unless CI or deploy.sh passes it: readBuildInfo() then reads the
# root package.json, so a plain build never reports a stale version.
ARG TAGAVE_BUILD_VERSION=
ENV TAGAVE_GIT_SHA=$GIT_SHA \
    TAGAVE_BUILT_AT=$BUILT_AT \
    TAGAVE_BUILD_VERSION=$TAGAVE_BUILD_VERSION

# Nightly, manual and pre-migration backups (Settings › Backups). Mount a
# volume or a host folder here; compose does. VOLUME gives
# an older compose.yml without a /backups mount a persistent anonymous volume
# instead of the container layer; the app refuses to back up into a folder
# that is not a mount (TAGAVE_BACKUP_REQUIRE_MOUNT), since recreating the
# container would delete the dump.
RUN mkdir -p /backups
VOLUME /backups
ENV BACKUP_DIR=/backups \
    TAGAVE_BACKUP_REQUIRE_MOUNT=1

EXPOSE 3000

CMD ["node", "packages/api/dist/index.js"]
