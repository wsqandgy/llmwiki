# syntax=docker/dockerfile:1
#
# The LLMWiki server. Built from this repository alone: the first stage compiles the
# packages exactly as they are published, the second holds nothing but the result.
#
#   docker compose up -d          (see docker-compose.yml)
#
# The data directory is the volume /data. The server runs as the unprivileged account
# "node" that the official image provides, and writes nowhere else.
ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.json ./
COPY packages ./packages
COPY scripts ./scripts
COPY skills ./skills
RUN npm ci --ignore-scripts --no-audit --no-fund && node scripts/build-packages.mjs

FROM node:${NODE_VERSION}-bookworm-slim
ENV NODE_ENV=production \
    LLMWIKI_DATA_DIR=/data
COPY --from=build /src/build/server /opt/llmwiki
COPY --from=build /src/build/contracts /opt/llmwiki/node_modules/@llmwiki/contracts
COPY docker/entrypoint.sh /usr/local/bin/llmwiki-entrypoint
RUN ln -s /opt/llmwiki/dist/bin.js /usr/local/bin/llmwiki-server \
 && chmod 0755 /usr/local/bin/llmwiki-entrypoint \
 && mkdir -p /data \
 && chown node:node /data \
 && chmod 0700 /data
USER node
VOLUME /data
EXPOSE 8787
# Ready means the database answers, not merely that the process is up.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/readyz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
ENTRYPOINT ["llmwiki-entrypoint"]
