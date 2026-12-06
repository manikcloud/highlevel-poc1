# carrier-simulator — same shape as every service (see RULES.md).
# Build context is the repo root (see docker-compose.yml).
FROM node:24-alpine
RUN apk add --no-cache wget
WORKDIR /app
COPY packages/common/package.json ./packages/common/package.json
COPY services/carrier-simulator/package.json ./services/carrier-simulator/package.json
COPY packages/common ./packages/common
COPY services/carrier-simulator ./services/carrier-simulator
WORKDIR /app/packages/common
RUN npm install --omit=dev
WORKDIR /app/services/carrier-simulator
RUN npm install --omit=dev
CMD ["node", "src/index.ts"]
