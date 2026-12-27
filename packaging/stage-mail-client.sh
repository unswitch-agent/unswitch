#!/usr/bin/env bash
# Stage the publisher's public desktop registrations before signing the release.
set -euo pipefail
export LC_ALL=C

if [[ $# -ne 1 || ! -f "$1/package.json" ]]; then
  echo "Expected the staged app directory." >&2
  exit 1
fi
file="$1/microsoft-mail-client-id"
if [[ -e "$file" || -L "$file" ]]; then
  echo "Expected a fresh stage without a Microsoft mail client ID." >&2
  exit 1
fi

calendar="$1/google-calendar-desktop.json"
if [[ -e "$calendar" || -L "$calendar" ]]; then
  echo "Expected a fresh stage without a Google desktop registration." >&2
  exit 1
fi
# Accept only an installed-app registration. A web-client secret must never be shipped.
if [[ -n "${UNSWITCH_GOOGLE_CALENDAR_DESKTOP:-}" ]]; then
  node - "$calendar" <<'JS'
const fs = require("node:fs");
try {
  const config = JSON.parse(process.env.UNSWITCH_GOOGLE_CALENDAR_DESKTOP);
  const { client_id: clientId, client_secret: clientSecret } = config.installed;
  if (config.web || typeof clientId !== "string" || !/^\d+(?:-[A-Za-z0-9_-]+)?\.apps\.googleusercontent\.com$/.test(clientId) ||
      typeof clientSecret !== "string" || !/^[!-~]{1,1024}$/.test(clientSecret)) throw new Error("Invalid desktop client");
  fs.writeFileSync(process.argv[2], JSON.stringify({ clientId, clientSecret }), { flag: "wx" });
} catch {
  console.error("Expected a Google desktop OAuth registration in UNSWITCH_GOOGLE_CALENDAR_DESKTOP.");
  process.exitCode = 1;
}
JS
fi

dropbox="$1/dropbox-client-id"
if [[ -e "$dropbox" || -L "$dropbox" ]]; then
  echo "Expected a fresh stage without a Dropbox app key." >&2
  exit 1
fi
key=${UNSWITCH_DROPBOX_CLIENT_ID:-}
if [[ -n "$key" ]]; then
  if [[ ! "$key" =~ ^[a-z0-9]{15}$ ]]; then
    echo "UNSWITCH_DROPBOX_CLIENT_ID must be a Dropbox app key." >&2
    exit 1
  fi
  (set -o noclobber; printf '%s' "$key" > "$dropbox")
  chmod 0644 "$dropbox"
fi

id=${UNSWITCH_MICROSOFT_MAIL_CLIENT_ID:-}
[[ -n "$id" ]] || exit 0
if [[ ! "$id" =~ ^[[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12}$ ]]; then
  echo "UNSWITCH_MICROSOFT_MAIL_CLIENT_ID must be a Microsoft application UUID." >&2
  exit 1
fi
set -o noclobber
printf '%s' "$id" > "$file"
chmod 0644 "$file"
