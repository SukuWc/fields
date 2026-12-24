# SailZone server image (Coolify at sailzone.app, see docs/deploy-coolify.md).
# Build stage: npm ci, build:app (landing + game -> dist-app/) and
# build:server (esbuild bundle incl. ws -> dist-server/server.mjs).
# sim-core stage: Rust, pinned by rust-toolchain.toml, builds sim_core.wasm
# (native sim core, docs/sim-core.md). The toolchain layer only rebuilds when
# rust-toolchain.toml changes, so the Docker layer cache keeps repeat builds
# short. rustup-init is pinned by version and sha256.
FROM debian:bookworm-slim AS simcore
# gcc and libc6-dev: the native addon (sim-core-native) is a host cdylib and
# needs a C linker; the wasm build alone would not.
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/*
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:$PATH
ARG TARGETARCH
ARG RUSTUP_VERSION=1.28.2
ARG RUSTUP_SHA256_AMD64=20a06e644b0d9bd2fbdbfd52d42540bdde820ea7df86e92e533c073da0cdd43c
ARG RUSTUP_SHA256_ARM64=e3853c5a252fca15252d07cb23a1bdd9377a8c6f3efa01531109281ae47f841c
RUN case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      amd64) RUSTUP_ARCH=x86_64-unknown-linux-gnu; RUSTUP_SHA256="$RUSTUP_SHA256_AMD64" ;; \
      arm64) RUSTUP_ARCH=aarch64-unknown-linux-gnu; RUSTUP_SHA256="$RUSTUP_SHA256_ARM64" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH:-$(dpkg --print-architecture)}" >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://static.rust-lang.org/rustup/archive/$RUSTUP_VERSION/$RUSTUP_ARCH/rustup-init" -o /tmp/rustup-init \
    && echo "$RUSTUP_SHA256  /tmp/rustup-init" | sha256sum -c - \
    && chmod +x /tmp/rustup-init && /tmp/rustup-init -y --profile minimal --default-toolchain none --no-modify-path \
    && rm /tmp/rustup-init
WORKDIR /src
COPY rust-toolchain.toml ./
# Channel, profile and the wasm32 target come from rust-toolchain.toml.
RUN rustup toolchain install
COPY sim-core ./sim-core
RUN rm -rf sim-core/target sim-core/pkg && cd sim-core && cargo build --locked --release --target wasm32-unknown-unknown \
    && mkdir -p /out && cp target/wasm32-unknown-unknown/release/sim_core.wasm /out/ \
    && cd /out && sha256sum sim_core.wasm > sim_core.wasm.sha256
# Native addon (SIM_BACKEND=native), same Debian bookworm as the Node stages,
# so its glibc matches the runtime. Portable by default; NATIVE_RUSTFLAGS
# (e.g. "-C target-cpu=native") only if the image is built on the CPU that runs it.
COPY sim-core-native ./sim-core-native
ARG NATIVE_RUSTFLAGS=""
RUN rm -rf sim-core-native/target sim-core-native/pkg && cd sim-core-native \
    && if [ -n "$NATIVE_RUSTFLAGS" ]; then export RUSTFLAGS="${RUSTFLAGS:+$RUSTFLAGS }$NATIVE_RUSTFLAGS"; fi \
    && cargo build --locked --release \
    && cp target/release/libsim_core_native.so /out/sim_core_native.node

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
# Coolify injects SOURCE_COMMIT (and sometimes COMMIT_SHA) as Docker build
# args for git-sourced apps. Declare them so they are visible in this stage;
# build-app.mjs picks the first non-empty (else "dev" when there is no .git).
ARG SOURCE_COMMIT=
ARG COMMIT_SHA=
ARG GIT_COMMIT=
ENV SOURCE_COMMIT=$SOURCE_COMMIT \
    COMMIT_SHA=$COMMIT_SHA \
    GIT_COMMIT=$GIT_COMMIT
# sim_core.wasm from the simcore stage: build:server copies it next to
# server.mjs (SIM_BACKEND=wasm), vite copies public/ into the static app.
COPY --from=simcore /out/sim_core.wasm /out/sim_core.wasm.sha256 ./sim-core/pkg/
COPY --from=simcore /out/sim_core.wasm /out/sim_core.wasm.sha256 ./public/
# build:server copies sim_core_native.node next to server.mjs when it is here.
COPY --from=simcore /out/sim_core_native.node ./sim-core-native/pkg/
RUN npm run build:app && npm run build:server

# Runtime: the bundle needs no node_modules.
FROM node:22-bookworm-slim
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY --from=build --chown=node:node /app/dist-server ./dist-server
COPY --from=build --chown=node:node /app/dist-app ./dist-app
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist-server/server.mjs", "--static", "dist-app"]
