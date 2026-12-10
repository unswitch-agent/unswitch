# Dedicated WSL 2 distro image (`Unswitch`) running Unswitch's Linux Vault Broker,
# Bubblewrap runtime sandbox, Gondolin VM, and optional native helpers on Windows.
FROM node:22.22.3-bookworm-slim@sha256:e21fc383b50d5347dc7a9f1cae45b8f4e2f0d39f7ade28e4eef7d2934522b752 AS node
RUN set -eu; mkdir -p /tmp/node-licenses; \
    for f in /usr/local/LICENSE /usr/local/share/doc/node/LICENSE; do \
      if [ -f "$f" ]; then cp "$f" /tmp/node-licenses/Node-LICENSE; break; fi; \
    done; \
    test -s /tmp/node-licenses/Node-LICENSE

FROM ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b
ARG TARGETARCH
COPY --from=node /usr/local/bin/node /usr/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/bin/npm \
    && ln -sf /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/bin/npx
RUN set -eu; \
    case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      arm64) QEMU_PKG=qemu-system-arm ;; \
      amd64) QEMU_PKG=qemu-system-x86 ;; \
      *) echo "Unsupported target architecture: ${TARGETARCH:-unknown}" >&2; exit 1 ;; \
    esac; \
    apt-get update && apt-get install -y --no-install-recommends "$QEMU_PKG" qemu-utils openssl ca-certificates bubblewrap git curl tar xz-utils procps libatomic1 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --shell /bin/bash unswitch \
    && if getent group kvm >/dev/null; then usermod -aG kvm unswitch; fi

COPY --chown=root:root bundle/ /opt/unswitch/guest/
COPY --chown=root:root licenses/ /opt/unswitch/licenses/
COPY --from=node --chown=root:root /tmp/node-licenses/ /opt/unswitch/licenses/
RUN set -eu; \
    case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      arm64) QEMU_PKG=qemu-system-arm ;; \
      amd64) QEMU_PKG=qemu-system-x86 ;; \
    esac; \
    for pkg in qemu-system-common "$QEMU_PKG" qemu-utils openssl ca-certificates bubblewrap git curl tar xz-utils procps libatomic1; do \
      test -s "/usr/share/doc/$pkg/copyright"; \
      cp "/usr/share/doc/$pkg/copyright" "/opt/unswitch/licenses/$pkg-copyright"; \
    done; \
    test -s /usr/share/common-licenses/LGPL-2; \
    cp /usr/share/common-licenses/LGPL-2 /opt/unswitch/licenses/LGPL-2.0.txt; \
    dpkg-query -W -f='${Package}\t${Version}\t${Source}\n' | LC_ALL=C sort > /opt/unswitch/licenses/ubuntu-packages.txt; \
    test -s /opt/unswitch/licenses/ubuntu-packages.txt
COPY wsl-controller /usr/local/libexec/unswitch-gondolin
COPY unswitch-wsl-start /usr/local/libexec/unswitch-wsl-start
COPY --chown=root:root verify-bundle.mjs /usr/local/libexec/unswitch-verify-bundle.mjs

RUN chmod 0755 /usr/local/libexec/unswitch-gondolin /usr/local/libexec/unswitch-wsl-start \
    && chmod 0644 /usr/local/libexec/unswitch-verify-bundle.mjs \
    && mkdir -p /opt/unswitch/app \
    && chown unswitch:unswitch /opt/unswitch/app \
    && chmod -R a+rX,go-w /opt/unswitch/guest /opt/unswitch/licenses \
    && chmod 755 /opt/unswitch/guest \
    && printf '%s\n' '[automount]' 'enabled=false' 'mountFsTab=false' '[interop]' 'enabled=false' 'appendWindowsPath=false' '[network]' 'generateResolvConf=true' '[user]' 'default=unswitch' > /etc/wsl.conf
