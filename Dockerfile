# Build stage
FROM node:24.22.3-alpine3.24@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src/ ./src/

RUN npm run build

# Migration / seed stage for the Helm hook Jobs (built with `--target migrate`,
# pushed as <repository>-migrate). Reuses the builder (full deps incl. tsx, src/ for
# scripts that import it) and adds what the npm scripts read at runtime. Placed BEFORE
# the runner so a plain `docker build` (no --target) still yields the runtime image.
FROM builder AS migrate

COPY --chown=1000:0 scripts/ ./scripts/
COPY --chown=1000:0 migrations/ ./migrations/

# npm/tsx write only under HOME and the OS temp dir; /tmp is writable for any UID
# (the chart also mounts an emptyDir there and sets HOME=/tmp).
ENV HOME=/tmp NPM_CONFIG_UPDATE_NOTIFIER=false

# OpenShift restricted-v2: numeric non-root UID; the platform injects an arbitrary
# UID with GID 0, so files are owned by group 0. Nothing is written under /app.
USER 1000

CMD ["npm", "run", "migrate:up"]

# Production stage
FROM node:24.22.3-alpine3.24@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS runner

WORKDIR /app

ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --omit=dev

COPY --from=builder --chown=1000:0 /app/dist ./dist

# OpenShift restricted-v2: numeric UID so runAsNonRoot can be verified. At runtime
# the platform injects an arbitrary UID with primary GID 0, so ownership uses group 0
# and only paths written at runtime are made group-writable (g=u).
USER 1000

EXPOSE 4004

CMD ["node", "dist/server.js"]
