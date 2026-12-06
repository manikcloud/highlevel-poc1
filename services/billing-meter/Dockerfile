# billing-meter — same shape as every service (see RULES.md).
# Build context is the repo root (see docker-compose.yml).
FROM node:24-alpine
RUN apk add --no-cache wget
WORKDIR /app
COPY packages/common/package.json ./packages/common/package.json
COPY services/billing-meter/package.json ./services/billing-meter/package.json
COPY packages/common ./packages/common
COPY services/billing-meter ./services/billing-meter
WORKDIR /app/packages/common
RUN npm install --omit=dev
WORKDIR /app/services/billing-meter
RUN npm install --omit=dev
CMD ["node", "src/index.ts"]
