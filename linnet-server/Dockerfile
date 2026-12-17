# syntax=docker/dockerfile:1
# Linnet web — multi-stage image: the built SPA + the axum server, sharing the
# linnet-core engine with the desktop app. Deliberately builds ONLY linnet-server
# + linnet-core (never the tauri `linnet-desktop` crate), so no webkit/system build deps.
# Build context = the repo root (see linnet-server/docker-compose.yml).

# ---- 1. build the web app → dist/ ----
FROM node:22-slim AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# vite build only — NOT `npm run build` (which also runs `tsc`, a dev-time
# typecheck gate that flags node:* imports in *.test.ts in this clean image).
# esbuild/vite strips types and bundles only the app; the typecheck is run
# separately in dev/CI.
RUN npx vite build

# ---- 2. build the server binary ----
FROM rust:1-slim AS server
WORKDIR /app
COPY linnet-core ./linnet-core
COPY linnet-server ./linnet-server
# A minimal 2-member workspace so cargo never resolves/builds src-tauri (which
# would pull tauri + its system deps). The repo's Cargo.lock keeps the tested
# versions; cargo only drops the entries this smaller workspace doesn't use.
RUN printf '[workspace]\nmembers = ["linnet-core", "linnet-server"]\nresolver = "2"\n' > Cargo.toml
COPY Cargo.lock ./
RUN cargo build --release -p linnet-server

# ---- 3. slim runtime ----
FROM debian:bookworm-slim AS runtime
WORKDIR /app
COPY --from=server /app/target/release/linnet-server /usr/local/bin/linnet-server
COPY --from=web /app/dist /app/dist
# Vault is bind-mounted at /vault (see compose), which runs this as the vault's
# owner. Run as root, new files and folders would belong to root.
ENV LINNET_WEB_DIR=/app/dist \
    LINNET_VAULT=/vault \
    LINNET_PORT=8799 \
    LINNET_HOST=0.0.0.0
EXPOSE 8799
CMD ["linnet-server"]
