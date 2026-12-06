# messaging-dispatcher — same shape as every service (see RULES.md).
# Build context is the repo root (see docker-compose.yml).
FROM node:24-alpine
RUN apk add --no-cache wget
WORKDIR /app
COPY packages/common/package.json ./packages/common/package.json
COPY services/messaging-dispatcher/package.json ./services/messaging-dispatcher/package.json
COPY packages/common ./packages/common
COPY services/messaging-dispatcher ./services/messaging-dispatcher
WORKDIR /app/packages/common
RUN npm install --omit=dev
WORKDIR /app/services/messaging-dispatcher
RUN npm install --omit=dev
CMD ["node", "src/index.ts"]
