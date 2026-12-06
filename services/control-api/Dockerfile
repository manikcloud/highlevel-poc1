# control-api — same shape as every service (see RULES.md).
# Build context is the repo root (see docker-compose.yml).
FROM node:24-alpine
RUN apk add --no-cache wget
WORKDIR /app
COPY packages/common/package.json ./packages/common/package.json
COPY services/control-api/package.json ./services/control-api/package.json
COPY packages/common ./packages/common
COPY services/control-api ./services/control-api
WORKDIR /app/packages/common
RUN npm install --omit=dev
WORKDIR /app/services/control-api
RUN npm install --omit=dev \
    && rm -rf /usr/local/lib/node_modules/npm \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx
CMD ["node", "src/index.ts"]
