# syntax=docker/dockerfile:1

# Base image: Microsoft's TypeScript+Node devcontainer image. It works on both
# linux/amd64 and linux/arm64, gets monthly security patches, and ships the
# non-root `node` user (UID 1000, i.e. user ID 1000), zsh + Oh My Zsh, eslint
# global, and the `gh` CLI.
#
# We pin the image by digest, not by tag. That way a silent upstream retag can't
# change the build under us. This matches the Dockerfile.cli /
# gitnexus/Dockerfile.test convention and issue #1451.
#
# We pin it as a bare `name@digest` with NO `:tag` prefix on purpose. The
# production Dockerfiles use plain `docker build`, but this one is built by
# `@devcontainers/cli` / the VS Code Dev Containers resolver. That resolver's
# image-name parser rejects the combined `name:tag@sha256:...` form.
#
# The digest below is for `5.2.3-22-trixie` (Node 22.23.3). Workspace
# dependencies require at least Node 22.22.2 on the Node 22 line. It is the
# multi-arch manifest-list digest, so it still picks the right platform.
# Debian 13's libstdc++ supplies GLIBCXX_3.4.31, required by the packaged
# tree-sitter runtime. Debian 12's runtime is too old even with g++ installed.
# To refresh it when bumping the readable tag, run:
#   docker buildx imagetools inspect \
#     mcr.microsoft.com/devcontainers/typescript-node:5.2.3-22-trixie \
#     --format '{{json .Manifest.Digest}}'
FROM mcr.microsoft.com/devcontainers/typescript-node@sha256:e17cfac65d32af8e488fb00ee7b51b1e508b21958c05c8b652224a1f739deb08

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Bun's release version is pinned, and its release artifact is verified by
# SHA-256 below. Claude Code, Codex and Cursor are not installed here: they
# change with every vendor release, so post-create.sh installs them at container
# start (agent-clis.cjs). The image build never depends on those vendors.
ARG BUN_VERSION
ARG TZ=UTC
ARG USERNAME=node
ARG INSTALL_BROWSER_DEPS=false
ARG PLAYWRIGHT_VERSION

# Copy the build-only ARGs into runtime ENV so shells and lifecycle scripts can
# read them. We deliberately do not set CLAUDE_CONFIG_DIR here. Its one true
# value lives in devcontainer.json `containerEnv`, and the runtime value wins
# anyway.
ENV BUN_VERSION=${BUN_VERSION} \
    BUN_INSTALL=/home/${USERNAME}/.bun \
    TZ=${TZ} \
    DEVCONTAINER=true \
    POWERLEVEL9K_DISABLE_GITSTATUS=true

# Native build toolchain that gitnexus/postinstall needs. It compiles
# tree-sitter native bindings, the vendored Dart/Proto/Swift grammars, and the
# @ladybugdb/core N-API addon (a native Node add-on). python3, make, and g++ are
# required; libstdc++6 provides the C++ runtime for shipped native prebuilds.
# util-linux supplies findmnt/mount for the 9p helper; the remaining diagnostic
# tools support investigating process, memory and filesystem delays.
# This mirrors the apt block in the existing Dockerfile.cli /
# gitnexus/Dockerfile.test images.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        python3 make g++ libstdc++6 git curl ca-certificates bash unzip util-linux procps lsof strace time jq ripgrep \
    && rm -rf /var/lib/apt/lists/*

# UI profile: install OS dependencies at image-build time as root. Runtime
# browser downloads use the project's locked Playwright and a persistent volume.
COPY build-ca.sh /usr/local/share/gitnexus-devcontainer/build-ca.sh
RUN --mount=type=cache,target=/root/.npm \
    --mount=type=secret,id=NODE_EXTRA_CA_CERTS,uid=1000 \
    if [ "${INSTALL_BROWSER_DEPS}" = true ]; then \
        source /usr/local/share/gitnexus-devcontainer/build-ca.sh \
        && test -n "${PLAYWRIGHT_VERSION}" \
        && npm exec --yes --package="@playwright/test@${PLAYWRIGHT_VERSION}" -- playwright install-deps chromium \
        && rm -rf /var/lib/apt/lists/*; \
    fi

COPY bootstrap-native.cjs /usr/local/share/gitnexus-devcontainer/bootstrap-native.cjs

# Create and chown the named-volume mount points (~/.npm, ~/.local,
# /commandhistory) up front. That way an empty volume inherits `node:node`
# ownership the first time it is mounted. post-create.sh handles ownership on the
# CLI config volumes (~/.claude, ~/.codex, ~/.cursor) and ~/.local, including
# reused ones.
#
# ~/.local is a per-container named volume holding what the CLI installers put
# there (launchers in ~/.local/bin, packages in ~/.local/share), so they install
# once and survive rebuilds. A reused volume hides anything a newer image puts
# under ~/.local, so keep image-owned files out of it (Bun lives in ~/.bun).
RUN mkdir -p \
        /home/${USERNAME}/.npm \
        /home/${USERNAME}/.local/bin \
        /commandhistory \
    && chown -R ${USERNAME}:${USERNAME} \
        /home/${USERNAME}/.npm \
        /home/${USERNAME}/.local \
        /commandhistory

USER ${USERNAME}

# The CLI installers run at container start and put their launchers here.
ENV PATH=/home/${USERNAME}/.local/bin:${BUN_INSTALL}/bin:${PATH}

# Install Bun from its release artifact for BUN_VERSION, not from the bun.sh
# installer script, whose contents change independently of the release. The
# SHA-256 values are the glibc builds' entries in that release's published
# SHASUMS256.txt (https://github.com/oven-sh/bun/releases/download/bun-v<version>/SHASUMS256.txt).
# x64 takes the baseline build when the build machine has no AVX2 (the default
# build would crash with an illegal instruction), as bun.sh's installer did.
# When BUN_VERSION changes, replace all three values from the new release's file.
RUN --mount=type=secret,id=NODE_EXTRA_CA_CERTS,uid=1000 \
    source /usr/local/share/gitnexus-devcontainer/build-ca.sh \
    && case "$(dpkg --print-architecture)" in \
        amd64) if grep -qw avx2 /proc/cpuinfo; then \
                bun_target=linux-x64; bun_sha256=951ee2aee855f08595aeec6225226a298d3fea83a3dcd6465c09cbccdf7e848f; \
            else \
                bun_target=linux-x64-baseline; bun_sha256=a063908ae08b7852ca10939bbdc6ceed3ddabce8fb9402dce83d65d73b36e6c7; \
            fi ;; \
        arm64) bun_target=linux-aarch64; bun_sha256=a27ffb63a8310375836e0d6f668ae17fa8d8d18b88c37c821c65331973a19a3b ;; \
        *) echo "unsupported architecture for Bun: $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac \
    && bun_dir=$(mktemp -d) \
    && cd "$bun_dir" \
    && curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 --max-time 120 \
        "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-${bun_target}.zip" -o bun.zip \
    && echo "${bun_sha256}  bun.zip" | sha256sum --check --strict \
    && unzip -q bun.zip \
    && mkdir -p "${BUN_INSTALL}/bin" \
    && install -m 755 "bun-${bun_target}/bun" "${BUN_INSTALL}/bin/bun" \
    && ln -sf bun "${BUN_INSTALL}/bin/bunx" \
    && [[ "$("${BUN_INSTALL}/bin/bun" --version)" == "${BUN_VERSION}" ]] \
    && cd / \
    && rm -rf "$bun_dir"
