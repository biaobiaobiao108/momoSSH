FROM oven/bun:1.5.0-alpine AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY app app
RUN bun run build

FROM oven/bun:1.5.0-alpine
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile --ignore-scripts && mkdir /data && chown bun:bun /data
COPY --from=build /app/dist dist
COPY server server
ENV DATA_DIR=/data KEY_FILE=/run/secrets/master
USER bun
EXPOSE 3000
CMD ["bun","server/index.ts"]
