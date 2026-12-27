# OpenRev — self-hosted, revenue-first web analytics
# docker run -d -p 3000:3000 -v openrev-data:/data ghcr.io/crowdlinker/openrev

# dist/ is the same for every processor, so it's built once, on the machine's own. Emulating arm64, npm ci crashes and hangs.
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=3000 \
    HOST=0.0.0.0
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist ./dist
# Takes a person out of an archive of old visits: docs/tracking/privacy-and-cookies.md
COPY scripts/forget-visitor.mjs ./scripts/
RUN mkdir -p /data && chown -R node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null || exit 1
CMD ["node", "dist/server/node.js"]
