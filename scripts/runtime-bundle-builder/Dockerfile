# Each toolchain version is set once here; change it together with its image digest.
ARG GO_VERSION=1.25.6
ARG RUST_VERSION=1.88.0
ARG BUN_VERSION=1.4.5
FROM golang:${GO_VERSION}@sha256:06d1251c59a75761ce4ebc8b299030576233d7437c886a68b43464bad62d4bb1 AS go
FROM rust:${RUST_VERSION}-slim-bookworm@sha256:38bc5a86d998772d4aec2348656ed21438d20fcdce2795b56ca434cf21430d89 AS rust
FROM oven/bun:${BUN_VERSION}@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS bun

# This Noble base predates the signed APT snapshot used below.
FROM ubuntu:noble-20250127@sha256:72297848456d5d37d1262630108ab308d3e9ec7ed1c3286a32fe09856619a782 AS builder
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ARG BUILDPLATFORM
ARG TARGETPLATFORM
ARG TARGETARCH
ARG BUNDLE_PLATFORM
RUN test "$BUILDPLATFORM" = "$TARGETPLATFORM" \
    && case "$BUNDLE_PLATFORM:$TARGETARCH" in linux-x64:amd64|linux-arm64:arm64) true;; *) false;; esac
COPY --from=bun /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY prerequisites.sh /tmp/prerequisites.sh
RUN bash /tmp/prerequisites.sh && rm /tmp/prerequisites.sh
COPY --from=go /usr/local/go /usr/local/go
COPY --from=rust /usr/local/rustup /usr/local/rustup
COPY --from=rust /usr/local/cargo /usr/local/cargo
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
ARG GO_VERSION
ARG RUST_VERSION
ARG BUN_VERSION
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo \
    GOTOOLCHAIN=local TZ=UTC LANG=C.UTF-8
RUN --network=none case "$TARGETARCH" in \
      amd64) RUST_TRIPLE=x86_64-unknown-linux-gnu ;; \
      arm64) RUST_TRIPLE=aarch64-unknown-linux-gnu ;; \
      *) echo "Unsupported Rust target architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
    && RUST_TOOLCHAIN="$RUSTUP_HOME/toolchains/$RUST_VERSION-$RUST_TRIPLE" \
    && test -x "$RUST_TOOLCHAIN/bin/rustc" \
    && test -x "$RUST_TOOLCHAIN/bin/cargo" \
    && ln -s "$RUST_TOOLCHAIN" /usr/local/rust-toolchain
ENV PATH=/usr/local/go/bin:/usr/local/rust-toolchain/bin:$PATH
RUN --network=none test "$(go env GOVERSION)" = "go$GO_VERSION" \
    && test "$(rustc --version | cut -d ' ' -f2)" = "$RUST_VERSION" \
    && test "$(cargo --version | cut -d ' ' -f2)" = "$RUST_VERSION" \
    && test "$(bun --version)" = "$BUN_VERSION"
WORKDIR /build
COPY scripts/ scripts/
COPY plugins/ plugins/
ARG REPOSITORY
RUN bun scripts/entry.js "$BUNDLE_PLATFORM" "$REPOSITORY"

FROM scratch AS bundle
COPY --from=builder /out/ /
