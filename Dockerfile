# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# Stage 1: build (installs all deps incl. native, builds web + server bundle)
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# Install workspace deps first for better layer caching.
COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm ci

# Build both workspaces (web -> web/dist, server -> server/dist/server.cjs).
COPY . .
RUN npm run build

# ---------------------------------------------------------------------------
# Stage 2: runtime (bundled server + its production deps + web assets)
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

# Use the same root lockfile as the build; never resolve new production versions.
COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && npm ci --omit=dev --workspace server \
 && apt-get purge -y python3 make g++ \
 && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/* /root/.npm

# App artifacts.
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/server/drizzle ./server/drizzle
COPY --from=build /app/web/dist /app/web/dist
# License and third-party notices ship with every image.
COPY --from=build /app/LICENSE /app/THIRD_PARTY_NOTICES.md ./

WORKDIR /app
# Bake the commit into the image so /healthz can report which build is running.
ARG GIT_SHA=dev
ENV GIT_SHA=${GIT_SHA}
ENV PORT=8080
ENV DATA_DIR=/data
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/dist/server.cjs"]
