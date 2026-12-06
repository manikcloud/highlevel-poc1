# lead-ingest — same shape as every service (see RULES.md).
# Build context is the repo root (see docker-compose.yml).
FROM node:24-alpine
RUN apk add --no-cache wget
WORKDIR /app
COPY packages/common/package.json ./packages/common/package.json
COPY services/lead-ingest/package.json ./services/lead-ingest/package.json
COPY packages/common ./packages/common
COPY services/lead-ingest ./services/lead-ingest
WORKDIR /app/packages/common
RUN npm install --omit=dev
WORKDIR /app/services/lead-ingest
RUN npm install --omit=dev
ENV PORT=3001
CMD ["node", "src/index.ts"]
