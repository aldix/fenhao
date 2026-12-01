# syntax=docker/dockerfile:1

# Fenhao: one Node process, one SQLite file under /data.
#
#   docker compose up -d            (see compose.yaml)
#   docker build -t fenhao .
#
# Multi-arch: better-sqlite3 installs a prebuilt binary for linux/amd64 and
# linux/arm64 when one matches, and otherwise compiles from source, which is why
# the build stage carries python3, make and g++. Both stages use the same base
# image, so the compiled module matches the runtime's Node and glibc.

ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY app/package.json app/package-lock.json ./
# Full install: `tsx` runs the TypeScript sources directly (there is no build
# step), and it is a dev dependency.
RUN npm ci --no-audit --no-fund \
 && node -e "require('better-sqlite3')(':memory:').prepare('select 1').get()" \
 && npm cache clean --force

FROM ${NODE_IMAGE}
# poppler-utils: pdftotext, for the broker trade-report importer.
# tini: PID 1 that forwards signals, so `docker stop` is immediate.
# tzdata: so TZ (compose sets Asia/Taipei) applies.
RUN apt-get update \
 && apt-get install -y --no-install-recommends poppler-utils tini tzdata \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY app/package.json app/package-lock.json app/tsconfig.json ./
COPY app/src ./src
COPY app/scripts ./scripts
COPY app/bin ./bin
COPY docker/entrypoint.sh /usr/local/bin/fenhao-entrypoint

# All instance state lives in LEDGER_HOME. The directory is created here, owned
# by the unprivileged `node` user, so a new named volume inherits that owner.
RUN chmod 755 /usr/local/bin/fenhao-entrypoint \
 && mkdir -p /data \
 && chown node:node /data

ENV NODE_ENV=production \
    LEDGER_HOME=/data \
    HOST=0.0.0.0 \
    PORT=4321

USER node
VOLUME ["/data"]
EXPOSE 4321

# GET /login answers 200 with or without a passcode; Host 127.0.0.1 is always allowed.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4321)+'/login').then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/fenhao-entrypoint"]
CMD ["serve"]
