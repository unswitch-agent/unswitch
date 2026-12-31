#!/usr/bin/env bash
# Creates per-user XDG desktop entry and hicolor icons for Unswitch on Linux.
set -euo pipefail

INSTALL_ROOT="${1:-${UNSWITCH_HOME:-$HOME/.local/lib/unswitch}}"
BIN_PATH="${2:-$HOME/.local/bin/unswitch}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_FALLBACK="$(cd "$SCRIPT_DIR/../.." && pwd)"
APP_ROOT="$INSTALL_ROOT/current"
if [ ! -f "$APP_ROOT/package.json" ]; then
  APP_ROOT="$REPO_FALLBACK"
fi

[ -f "$APP_ROOT/package.json" ] || { echo "install-icon.sh: cannot find Unswitch files under $APP_ROOT" >&2; exit 1; }

XDG_DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
APPS_DIR="$XDG_DATA/applications"
ICON_BASE="$XDG_DATA/icons/hicolor"
LOGO="$APP_ROOT/public/logo-symbol.png"

mkdir -p "$APPS_DIR"

NODE_BIN=""
for candidate in \
  "$INSTALL_ROOT/runtime/node/bin/node" \
  "$INSTALL_ROOT/runtime/node" \
  "$(command -v node 2>/dev/null || true)"; do
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then
    NODE_BIN="$candidate"
    break
  fi
done

if [ -f "$LOGO" ]; then
  resized=0
  if [ -n "$NODE_BIN" ] && [ -d "$APP_ROOT/node_modules/sharp" ]; then
    if "$NODE_BIN" -e '
      const sharp = require(process.argv[1]);
      const src = process.argv[2];
      const base = process.argv[3];
      const fs = require("node:fs");
      const path = require("node:path");
      (async () => {
        for (const sz of [64, 128, 256, 512]) {
          const dir = path.join(base, `${sz}x${sz}`, "apps");
          fs.mkdirSync(dir, { recursive: true });
          await sharp(src).resize(sz, sz, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toFile(path.join(dir, "unswitch.png"));
        }
      })().catch(() => process.exit(1));
    ' "$APP_ROOT/node_modules/sharp" "$LOGO" "$ICON_BASE" 2>/dev/null; then
      resized=1
    fi
  fi
  if [ "$resized" -eq 0 ]; then
    mkdir -p "$ICON_BASE/256x256/apps"
    cp "$LOGO" "$ICON_BASE/256x256/apps/unswitch.png"
  fi
fi

DESKTOP_FILE="$APPS_DIR/unswitch.desktop"
ESCAPED_BIN_PATH="$(printf '%s' "$BIN_PATH" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/%%/g')"
cat > "$DESKTOP_FILE" <<DESKTOP
[Desktop Entry]
Version=1.0
Type=Application
Name=Unswitch
Comment=Local-first personal assistant harness
Exec="${ESCAPED_BIN_PATH}" open
Icon=unswitch
Terminal=false
StartupNotify=true
StartupWMClass=unswitch
Categories=Utility;Office;Network;
Actions=skills;screen;

[Desktop Action skills]
Name=All skills…
Name[bg]=Всички умения…
Name[de]=Alle Fähigkeiten…
Name[es]=Todas las habilidades…
Name[fr]=Toutes les compétences…
Name[it]=Tutte le abilità…
Name[pt_BR]=Todas as habilidades…
Exec="${ESCAPED_BIN_PATH}" send --choose

[Desktop Action screen]
Name=Capture part of the screen
Name[bg]=Снимка на част от екрана
Name[de]=Teil des Bildschirms aufnehmen
Name[es]=Capturar parte de la pantalla
Name[fr]=Capturer une partie de l’écran
Name[it]=Cattura una parte dello schermo
Name[pt_BR]=Capturar parte da tela
Exec="${ESCAPED_BIN_PATH}" send --screen --choose
DESKTOP
chmod 0644 "$DESKTOP_FILE"

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t "$ICON_BASE" >/dev/null 2>&1 || true
fi

if [ "${UNSWITCH_SKIP_BWRAP_CHECK:-0}" != "1" ]; then
  BWRAP="$(command -v bwrap 2>/dev/null || true)"
  if [ -z "$BWRAP" ]; then
    echo "Warning: bubblewrap (bwrap) is not installed. Install it before starting Unswitch:" >&2
    echo "  Debian/Ubuntu: sudo apt install bubblewrap | Fedora: sudo dnf install bubblewrap | Arch: sudo pacman -S bubblewrap" >&2
  elif ! "$BWRAP" --unshare-user --ro-bind / / /bin/true >/dev/null 2>&1; then
    echo "Warning: bubblewrap user namespaces are restricted on this system (Ubuntu 24.04+ AppArmor)." >&2
    echo "To allow bubblewrap for Unswitch, run:" >&2
    cat >&2 <<'APPARMOR'
  sudo tee /etc/apparmor.d/bwrap <<'EOF'
  abi <abi/4.0>,
  include <tunables/global>
  profile bwrap /usr/bin/bwrap flags=(unconfined) {
    userns,
  }
  EOF
  sudo systemctl reload apparmor
APPARMOR
  fi
fi

echo "Installed Linux desktop entry at $DESKTOP_FILE"
