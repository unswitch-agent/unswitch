# Dedicated WSL 2 distro image (`Unswitch`) running Unswitch's Linux Vault Broker,
# Bubblewrap runtime sandbox, Gondolin VM, and optional native helpers on Windows.
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09
ARG TARGETARCH
RUN set -eu; \
    case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      arm64) QEMU_PKG=qemu-system-arm ;; \
      amd64) QEMU_PKG=qemu-system-x86 ;; \
      *) echo "Unsupported target architecture: ${TARGETARCH:-unknown}" >&2; exit 1 ;; \
    esac; \
    apt-get update && apt-get install -y --no-install-recommends "$QEMU_PKG" ipxe-qemu qemu-utils openssl ca-certificates bubblewrap git curl tar xz-utils procps libatomic1 gocryptfs fuse3 e2fsprogs lz4 cpio kmod \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --shell /bin/bash unswitch \
    && if getent group kvm >/dev/null; then usermod -aG kvm unswitch; fi

COPY --chown=root:root bundle/ /opt/unswitch/guest/
COPY --chown=root:root licenses/ /opt/unswitch/licenses/
# Reuse the SHA-256-verified Linux tarball from the installer manifest.
COPY node.tar.xz /tmp/node.tar.xz
RUN set -eu; \
    mkdir /tmp/node-dist; \
    tar -xJf /tmp/node.tar.xz --strip-components=1 -C /tmp/node-dist; \
    install -m 0755 /tmp/node-dist/bin/node /usr/bin/node; \
    mkdir -p /usr/include/node; \
    cp -a /tmp/node-dist/include/node/. /usr/include/node/; \
    cp -a /tmp/node-dist/lib/node_modules /usr/local/lib/; \
    install -m 0644 /tmp/node-dist/LICENSE /opt/unswitch/licenses/Node-LICENSE; \
    ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/bin/npm; \
    ln -sf /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/bin/npx; \
    rm -rf /tmp/node-dist /tmp/node.tar.xz
RUN set -eu; \
    case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      arm64) QEMU_PKG=qemu-system-arm ;; \
      amd64) QEMU_PKG=qemu-system-x86 ;; \
    esac; \
    for pkg in qemu-system-common "$QEMU_PKG" ipxe-qemu qemu-utils openssl ca-certificates bubblewrap git curl tar xz-utils procps libatomic1 gocryptfs fuse3 e2fsprogs lz4 cpio kmod; do \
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
