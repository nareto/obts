FROM --platform=$BUILDPLATFORM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY tests ./tests
COPY frontend ./frontend
COPY obsidian-plugin ./obsidian-plugin
COPY scripts ./scripts
RUN npm run build

FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS prod-deps

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS runtime

RUN apt-get update \
  && apt-get -y upgrade --no-install-recommends \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
  OBTS_DATA_DIR=/var/lib/obts \
  OBTS_HOST=0.0.0.0 \
  OBTS_PORT=3000

WORKDIR /app
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY openapi ./openapi
COPY docs ./docs

RUN mkdir -p /var/lib/obts \
  && chown -R node:node /var/lib/obts /app

USER node
EXPOSE 3000
VOLUME ["/var/lib/obts"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node dist/src/cli.js health ready --json >/dev/null || exit 1
CMD ["node", "dist/src/cli.js", "serve"]
