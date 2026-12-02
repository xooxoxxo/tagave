# Build stage — same libc as the runtime: sharp ships per-platform native
# binaries, and a musl (alpine) install does not load on the glibc runtime.
FROM node:24-slim AS builder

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

# Build all packages
RUN pnpm -r build

# Runtime stage
FROM node:24-slim

WORKDIR /app

# Audio tooling: fpcalc (libchromaprint-tools) for fingerprinting, flac and
# metaflac (flac) for files.split (a whole album in one file, split per
# track), and Python for the mutagen tag writer that tags.apply / tags.revert
# run.
RUN apt-get -o Acquire::Retries=3 update \
    && apt-get -o Acquire::Retries=3 install -y --no-install-recommends \
    ffmpeg \
    flac \
    libchromaprint-tools \
    python3 \
    python3-venv \
    && rm -rf /var/lib/apt/lists/*

# Install pnpm in runtime
RUN npm install -g pnpm@10.34.6

# pnpm's per-package node_modules symlink farms make selective copies
# fragile (the earlier selective COPY never booted); ship the built workspace.
COPY --from=builder /app ./

# tagWriter.ts prefers this venv over the system python3.
RUN python3 -m venv packages/tagwriter-py/.venv \
    && packages/tagwriter-py/.venv/bin/pip install --no-cache-dir 'mutagen==1.47.0'

# Build identity (XO-313): deploy.sh passes the commit; readBuildInfo() reads it.
ARG GIT_SHA=unknown
ARG BUILT_AT=unknown
# Empty unless CI or deploy.sh passes it: readBuildInfo() then reads the
# root package.json, so a plain build never reports a stale version.
ARG TAGAVE_BUILD_VERSION=
ENV TAGAVE_GIT_SHA=$GIT_SHA \
    TAGAVE_BUILT_AT=$BUILT_AT \
    TAGAVE_BUILD_VERSION=$TAGAVE_BUILD_VERSION \
    NODE_ENV=production

# Links /mnt/music to the music share in the parent layout, then runs CMD
# (docker/worker-entrypoint.sh says why).
COPY --chmod=0755 docker/worker-entrypoint.sh /usr/local/bin/tagave-worker-entrypoint
ENTRYPOINT ["/usr/local/bin/tagave-worker-entrypoint"]
CMD ["node", "packages/worker/dist/index.js"]
