# syntax=docker/dockerfile:1
# EnterpriseGrid: Express + node:sqlite API with the Angular UI, in one non-root image.

# Stage 1: the Angular app (web/) -> web/dist/web/browser
FROM node:22-alpine AS web
WORKDIR /build
COPY web/package.json web/package-lock.json ./web/
RUN npm --prefix web ci --no-audit --no-fund
# The UI imports the shared domain code from ../src/domain.
COPY src/domain ./src/domain
COPY web ./web
RUN npm --prefix web run build

# Stage 2: compile the server (TypeScript -> dist/)
FROM node:22-alpine AS server
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
RUN npx tsc -p tsconfig.json && npm prune --omit=dev

# Stage 3: runtime
FROM node:22-alpine AS app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8790 \
    EG_DB=/data/enterprisegrid.db \
    EG_BACKUP_DIR=/data/backups
WORKDIR /app
COPY package.json LICENSE ./
COPY --from=server /build/node_modules ./node_modules
COPY --from=server /build/dist ./dist
COPY public ./public
COPY --from=web /build/web/dist ./web/dist
RUN addgroup -S grid && adduser -S -G grid -u 10001 grid \
 && mkdir -p /data/backups && chown -R grid:grid /data
USER grid
VOLUME ["/data"]
EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s \
  CMD wget -qO- http://127.0.0.1:8790/api/v1/health >/dev/null || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/src/server/main.js"]
