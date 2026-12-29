# Exact versions, updated by hand. Keep bun-version in .github/workflows/ci.yml the same.
FROM oven/bun:1.4.2 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

FROM oven/bun:1.4.2 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.2-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/build ./build
# server.ts imports the terminal WebSocket code directly from src (Bun runs the TS as-is)
COPY package.json server.ts ./
COPY src/lib/server ./src/lib/server
USER bun
EXPOSE 3010
CMD ["bun", "server.ts"]