# contact-crm — same shape as every service (see RULES.md).
# Build context is the repo root (see docker-compose.yml).
FROM node:24-alpine
RUN apk add --no-cache wget
WORKDIR /app
COPY packages/common/package.json ./packages/common/package.json
COPY services/contact-crm/package.json ./services/contact-crm/package.json
COPY packages/common ./packages/common
COPY services/contact-crm ./services/contact-crm
WORKDIR /app/packages/common
RUN npm install --omit=dev
WORKDIR /app/services/contact-crm
RUN npm install --omit=dev
CMD ["node", "src/index.ts"]
