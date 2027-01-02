#!/usr/bin/env bash
# Shared macOS .app bundle helpers sourced by packaging/mac/build.sh and packaging/mac/install-icon.sh.

# Prints a POSIX-shell single-quoted literal safe against command substitution and word splitting.
sh_single_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# Builds AppIcon.icns from a PNG logo using macOS sips + iconutil.
# Usage: build_mac_icns <logo_png> <resources_dir> <scratch_dir> [allow_png_fallback:0|1]
build_mac_icns() {
  local logo="$1"
  local res_dir="$2"
  local scratch_dir="$3"
  local allow_fallback="${4:-0}"
  local iconset="$scratch_dir/AppIcon.iconset"
  local logo_size entry sz

  if [ -f "$logo" ] && command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
    mkdir -p "$iconset"
    logo_size="$(sips -g pixelWidth "$logo" 2>/dev/null | awk '/pixelWidth/ {print $2}')"
    logo_size="${logo_size:-256}"
    for entry in 16:16x16 32:16x16@2x 32:32x32 64:32x32@2x 128:128x128 256:128x128@2x 256:256x256 512:256x256@2x 512:512x512 1024:512x512@2x; do
      sz="${entry%%:*}"
      # Avoid upscaling past the source logo size; macOS scales cleanly when needed.
      [ "$sz" -le "$logo_size" ] || continue
      if [ "$allow_fallback" = "1" ]; then
        sips -z "$sz" "$sz" "$logo" --out "$iconset/icon_${entry#*:}.png" >/dev/null 2>&1 || true
      else
        sips -z "$sz" "$sz" "$logo" --out "$iconset/icon_${entry#*:}.png" >/dev/null
      fi
    done
    if [ "$allow_fallback" = "1" ]; then
      iconutil -c icns -o "$res_dir/AppIcon.icns" "$iconset" 2>/dev/null || cp "$logo" "$res_dir/AppIcon.png"
    else
      iconutil -c icns -o "$res_dir/AppIcon.icns" "$iconset"
    fi
  elif [ "$allow_fallback" = "1" ] && [ -f "$logo" ]; then
    cp "$logo" "$res_dir/AppIcon.png"
  else
    echo "bundle-lib.sh: cannot build AppIcon.icns from $logo" >&2
    return 1
  fi
}

# Writes canonical Contents/Info.plist and validates it with plutil when available.
# Usage: write_mac_info_plist <plist_path> <version> [bundle_id] [min_os]
write_mac_info_plist() {
  local plist_path="$1"
  local version="$2"
  local bundle_id="${3:-com.unswitch.app}"
  local min_os="${4:-14.0}"

  cat > "$plist_path" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleIdentifier</key>
	<string>$bundle_id</string>
	<key>CFBundleName</key>
	<string>Unswitch</string>
	<key>CFBundleDisplayName</key>
	<string>Unswitch</string>
	<key>CFBundleExecutable</key>
	<string>Unswitch</string>
	<key>CFBundleIconFile</key>
	<string>AppIcon</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleShortVersionString</key>
	<string>$version</string>
	<key>CFBundleVersion</key>
	<string>$version</string>
	<key>LSMinimumSystemVersion</key>
	<string>$min_os</string>
	<key>LSApplicationCategoryType</key>
	<string>public.app-category.productivity</string>
	<key>NSHighResolutionCapable</key>
	<true/>
	<key>NSAccessibilityUsageDescription</key>
	<string>Unswitch uses Accessibility to inspect and operate desktop apps when Computer Use is enabled and to read focused text fields for on-device ghost-text completions. The keyboard shortcut for skills reads the text you selected.</string>
	<key>NSCalendarsFullAccessUsageDescription</key>
	<string>Unswitch uses Calendar to read events and save changes you approve on a connected calendar.</string>
	<key>NSScreenCaptureUsageDescription</key>
	<string>Unswitch observes the active window on demand in memory (RAM only, never saved to disk) after you press Right Option to start watching, captures individual screenshots with secure password fields masked when Computer Use is enabled, and takes a picture of the part of the screen you select.</string>
	<key>NSInputMonitoringUsageDescription</key>
	<string>Unswitch uses Input Monitoring for the Right Option Fast-Forward hotkey, hardware Escape abort during Computer Use, and optional on-device ghost-text completions.</string>
	<key>NSAppleEventsUsageDescription</key>
	<string>Unswitch uses Automation only to bring an existing Unswitch browser window to the front when you click the Unswitch icon instead of opening a duplicate window.</string>
	<key>NSLocalNetworkUsageDescription</key>
	<string>Unswitch connects to model servers that you add by their address, on computers in your network.</string>
	<key>NSAppTransportSecurity</key>
	<dict>
		<key>NSAllowsLocalNetworking</key>
		<true/>
	</dict>
	<key>CFBundleDevelopmentRegion</key>
	<string>en</string>
	<key>NSServices</key>
	<array>
		<dict>
			<key>NSMenuItem</key>
			<dict>
				<key>default</key>
				<string>Send to Unswitch</string>
			</dict>
			<key>NSMessage</key>
			<string>sendToUnswitch</string>
			<key>NSPortName</key>
			<string>Unswitch</string>
			<key>NSRequiredContext</key>
			<dict/>
			<key>NSSendFileTypes</key>
			<array>
				<string>public.item</string>
			</array>
			<key>NSSendTypes</key>
			<array>
				<string>NSStringPboardType</string>
				<string>public.utf8-plain-text</string>
				<string>public.url</string>
			</array>
		</dict>
		<dict>
			<key>NSMenuItem</key>
			<dict>
				<key>default</key>
				<string>Run Unswitch skill…</string>
			</dict>
			<key>NSMessage</key>
			<string>runUnswitchSkill</string>
			<key>NSPortName</key>
			<string>Unswitch</string>
			<key>NSRequiredContext</key>
			<dict/>
			<key>NSSendFileTypes</key>
			<array>
				<string>public.item</string>
			</array>
			<key>NSSendTypes</key>
			<array>
				<string>NSStringPboardType</string>
				<string>public.utf8-plain-text</string>
				<string>public.url</string>
			</array>
		</dict>
	</array>
</dict>
</plist>
PLIST
  if command -v plutil >/dev/null 2>&1; then
    plutil -lint "$plist_path" >/dev/null
  fi
}

# Names the two entries of Services of Info.plist in the languages of Unswitch. macOS picks by its own language.
# Usage: write_mac_service_names <resources_dir>
write_mac_service_names() {
  local res_dir="$1"
  _write_service_names "$res_dir/en.lproj" "Send to Unswitch" "Run Unswitch skill…"
  _write_service_names "$res_dir/pt-BR.lproj" "Enviar para o Unswitch" "Executar habilidade do Unswitch…"
  _write_service_names "$res_dir/bg.lproj" "Изпращане до Unswitch" "Пускане на умение от Unswitch…"
  _write_service_names "$res_dir/fr.lproj" "Envoyer à Unswitch" "Lancer une compétence Unswitch…"
  _write_service_names "$res_dir/de.lproj" "An Unswitch senden" "Unswitch-Fähigkeit ausführen…"
  _write_service_names "$res_dir/it.lproj" "Invia a Unswitch" "Esegui abilità di Unswitch…"
  _write_service_names "$res_dir/es.lproj" "Enviar a Unswitch" "Ejecutar habilidad de Unswitch…"
}

_write_service_names() {
  mkdir -p "$1"
  printf '"Send to Unswitch" = "%s";\n"Run Unswitch skill…" = "%s";\n' "$2" "$3" > "$1/ServicesMenu.strings"
}

# Puts the Unswitch menu of Finder into the app. macOS finds it there, and the person turns it on in System Settings.
# Usage: add_mac_finder_menu <app> <program> <logo_png> <version> [min_os]
add_mac_finder_menu() {
  local bundle="$1/Contents/PlugIns/UnswitchFinder.appex"
  local res_dir="$bundle/Contents/Resources"
  mkdir -p "$bundle/Contents/MacOS" "$res_dir"
  cp "$2" "$bundle/Contents/MacOS/UnswitchFinder"
  chmod 0755 "$bundle/Contents/MacOS/UnswitchFinder"
  sips -z 16 16 "$3" --out "$res_dir/Menu.png" >/dev/null
  sips -z 32 32 "$3" --out "$res_dir/Menu@2x.png" >/dev/null
  _write_finder_menu_names "$res_dir/en.lproj" "Send to Unswitch" "All skills…"
  _write_finder_menu_names "$res_dir/pt-BR.lproj" "Enviar para o Unswitch" "Todas as habilidades…"
  _write_finder_menu_names "$res_dir/bg.lproj" "Изпращане до Unswitch" "Всички умения…"
  _write_finder_menu_names "$res_dir/fr.lproj" "Envoyer à Unswitch" "Toutes les compétences…"
  _write_finder_menu_names "$res_dir/de.lproj" "An Unswitch senden" "Alle Fähigkeiten…"
  _write_finder_menu_names "$res_dir/it.lproj" "Invia a Unswitch" "Tutte le abilità…"
  _write_finder_menu_names "$res_dir/es.lproj" "Enviar a Unswitch" "Todas las habilidades…"
  cat > "$bundle/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleIdentifier</key>
	<string>com.unswitch.app.finder</string>
	<key>CFBundleName</key>
	<string>Unswitch</string>
	<key>CFBundleDisplayName</key>
	<string>Unswitch</string>
	<key>CFBundleExecutable</key>
	<string>UnswitchFinder</string>
	<key>CFBundlePackageType</key>
	<string>XPC!</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleShortVersionString</key>
	<string>$4</string>
	<key>CFBundleVersion</key>
	<string>$4</string>
	<key>CFBundleSupportedPlatforms</key>
	<array>
		<string>MacOSX</string>
	</array>
	<key>CFBundleDevelopmentRegion</key>
	<string>en</string>
	<key>LSMinimumSystemVersion</key>
	<string>${5:-14.0}</string>
	<key>NSExtension</key>
	<dict>
		<key>NSExtensionAttributes</key>
		<dict/>
		<key>NSExtensionPointIdentifier</key>
		<string>com.apple.FinderSync</string>
		<key>NSExtensionPrincipalClass</key>
		<string>FinderMenu</string>
	</dict>
</dict>
</plist>
PLIST
  if command -v plutil >/dev/null 2>&1; then
    plutil -lint "$bundle/Contents/Info.plist" >/dev/null
  fi
}

_write_finder_menu_names() {
  mkdir -p "$1"
  printf '"Send to Unswitch" = "%s";\n"All skills…" = "%s";\n' "$2" "$3" > "$1/Localizable.strings"
}

# Escapes a string for double-quoted arguments passed to `security -i` on stdin.
_security_i_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

# Extracts the normalized designated requirement expression (`identifier ...`) for a signed macOS bundle or binary.
mac_app_designated_req() {
  local target="$1" req_out
  [ -e "$target" ] || return 0
  command -v codesign >/dev/null 2>&1 || return 0
  req_out="$(codesign -d -r - "$target" 2>/dev/null || true)"
  awk '/^designated => / && !found { sub(/^designated => /, ""); print; found=1 }' <<< "$req_out"
}

# Returns 0 when `target` is ad-hoc signed (`Signature=adhoc`), 1 otherwise.
mac_app_is_adhoc() {
  local target="$1" info_out
  [ -e "$target" ] || return 1
  command -v codesign >/dev/null 2>&1 || return 1
  info_out="$(codesign -dvv "$target" 2>&1 || true)"
  grep -Eq '^Signature=adhoc$' <<< "$info_out"
}

# Store the password independently in the login Keychain. Never update an
# existing item, and always read it back before retiring a legacy sidecar.
_read_signing_password() {
  /usr/bin/security find-generic-password -a "$1" -s com.unswitch.local-signing -w "$2" 2>/dev/null
}

_save_signing_password() {
  local cert="$1" login="$2" password="$3" saved
  [[ "$cert" =~ ^[A-F0-9]{40}$ && "$password" =~ ^[0-9a-f]{64}$ ]] || return 1
  saved="$(_read_signing_password "$cert" "$login" || true)"
  if [ -z "$saved" ]; then
    printf 'add-generic-password -a "%s" -s com.unswitch.local-signing -w "%s" "%s"\n' \
      "$cert" "$password" "$(_security_i_escape "$login")" | /usr/bin/security -i >/dev/null 2>&1 || return 1
    saved="$(_read_signing_password "$cert" "$login" || true)"
  fi
  [ "$saved" = "$password" ]
}

# Creates (once) or reuses a per-user persistent self-signed macOS Code Signing identity inside a
# dedicated 0700/0600 keychain under `broker-private/signing/`.
#
# Because macOS TCC stores the app's Designated Requirement (`identifier "com.unswitch.app" and
# certificate leaf = H"<sha1>"`), signing every future update/reinstall with the same local
# certificate preserves Accessibility, Input Monitoring, Screen Recording, and Automation grants
# automatically without requiring an Apple Developer ID or Keychain popups.
#
# On success, sets:
#   LOCAL_SIGNING_KEYCHAIN  path to the unlocked dedicated signing keychain
#   LOCAL_SIGNING_SHA1      40-char uppercase hex SHA-1 fingerprint of the signing identity
# Caller MUST invoke `lock_local_mac_signing_keychain` when finished (e.g., via an EXIT trap).
ensure_local_mac_signing_identity() {
  LOCAL_SIGNING_KEYCHAIN=""
  LOCAL_SIGNING_SHA1=""
  LOCAL_SIGNING_REQUIRED=0
  LOCAL_SIGNING_LIST_MODIFIED=0
  LOCAL_SIGNING_PREV_KEYCHAINS=()

  if [ "${UNSWITCH_DISABLE_LOCAL_SIGNING:-0}" = "1" ]; then
    return 1
  fi
  if ! command -v codesign >/dev/null 2>&1 || ! command -v security >/dev/null 2>&1; then
    return 1
  fi

  local data_dir signing_dir kc_path pass_path sha_path login item
  data_dir="${UNSWITCH_DATA_DIR:-$HOME/Library/Application Support/Unswitch}"
  signing_dir="${UNSWITCH_LOCAL_SIGNING_DIR:-$data_dir/broker-private/signing}"
  if [ -L "$signing_dir" ] || [ -L "$(dirname "$signing_dir")" ]; then
    LOCAL_SIGNING_REQUIRED=1
    echo "bundle-lib.sh: refusing symlinked local signing directory: $signing_dir" >&2
    return 1
  fi
  mkdir -p "$(dirname "$signing_dir")"
  chmod 0700 "$(dirname "$signing_dir")" 2>/dev/null || true
  mkdir -p "$signing_dir"
  chmod 0700 "$signing_dir" 2>/dev/null || true
  # Canonicalize signing_dir so macOS `security` and `codesign --keychain` always see `/private/...`
  # rather than `/var` or `/tmp` symlinks (required by macOS 15 Sequoia `codesign`).
  signing_dir="$(cd "$signing_dir" && pwd -P)"

  kc_path="$signing_dir/unswitch-local-signing.keychain-db"
  pass_path="$signing_dir/keychain.pass"
  sha_path="$signing_dir/cert.sha1"
  for item in "$kc_path" "$sha_path" "$pass_path"; do
    if [ -L "$item" ] || [ -e "$item" ]; then
      LOCAL_SIGNING_REQUIRED=1
      [ ! -L "$item" ] && [ -f "$item" ] && [ -O "$item" ] && [ "$(stat -f %l "$item")" = "1" ] || return 1
    fi
  done
  login="${UNSWITCH_LOCAL_SIGNING_LOGIN_KEYCHAIN:-$HOME/Library/Keychains/login.keychain-db}"
  if [ -z "${UNSWITCH_LOCAL_SIGNING_LOGIN_KEYCHAIN:-}" ] && [ ! -f "$login" ]; then
    login="$HOME/Library/Keychains/login.keychain"
  fi
  [ -f "$login" ] && [ ! -L "$login" ] && [ -O "$login" ] || return 1
  login="$(cd "$(dirname "$login")" && pwd -P)/$(basename "$login")"
  [[ "$login$kc_path" != *$'\n'* && "$login$kc_path" != *$'\r'* ]] || return 1

  local esc_kc esc_pass kc_pass existing_sha detected_sha identities_out
  esc_kc="$(_security_i_escape "$kc_path")"

  _attach_local_signing_keychain() {
    local target_kc="$1" line trimmed already_listed=0
    LOCAL_SIGNING_PREV_KEYCHAINS=()
    while IFS= read -r line; do
      trimmed="$(printf '%s' "$line" | sed 's/^[[:space:]]*"//; s/"[[:space:]]*$//')"
      [ -n "$trimmed" ] || continue
      LOCAL_SIGNING_PREV_KEYCHAINS+=("$trimmed")
      if [ "$trimmed" = "$target_kc" ]; then
        already_listed=1
      fi
    done < <(security list-keychains -d user 2>/dev/null || true)

    if [ "$already_listed" -eq 0 ]; then
      mkdir -p "$HOME/Library/Preferences" 2>/dev/null || true
      if [ "${#LOCAL_SIGNING_PREV_KEYCHAINS[@]}" -gt 0 ]; then
        if security list-keychains -d user -s "$target_kc" "${LOCAL_SIGNING_PREV_KEYCHAINS[@]}" >/dev/null 2>&1; then
          LOCAL_SIGNING_LIST_MODIFIED=1
        fi
      else
        if security list-keychains -d user -s "$target_kc" >/dev/null 2>&1; then
          LOCAL_SIGNING_LIST_MODIFIED=1
        fi
      fi
    fi
  }

  # Fast path: reuse an already-created persistent local signing keychain and identity.
  if [ "$LOCAL_SIGNING_REQUIRED" = 1 ]; then
    [ -f "$kc_path" ] || return 1
    existing_sha=""
    if [ -f "$sha_path" ]; then
      existing_sha="$(tr -d '[:space:]' < "$sha_path" 2>/dev/null | tr 'a-f' 'A-F' || true)"
      [[ "$existing_sha" =~ ^[A-F0-9]{40}$ ]] || return 1
    fi
    if [ -f "$pass_path" ]; then
      kc_pass="$(tr -d '\r\n' < "$pass_path" 2>/dev/null || true)"
    else
      [ -n "$existing_sha" ] || return 1
      kc_pass="$(_read_signing_password "$existing_sha" "$login" || true)"
    fi
    if [[ "$kc_pass" =~ ^[0-9a-f]{64}$ ]]; then
      esc_pass="$(_security_i_escape "$kc_pass")"
      if printf 'unlock-keychain -p "%s" "%s"\n' "$esc_pass" "$esc_kc" | /usr/bin/security -i >/dev/null 2>&1; then
        identities_out="$(security find-identity -p codesigning "$kc_path" 2>/dev/null || true)"
        detected_sha="$(awk '/"Unswitch Local Signing"/ && !found {print toupper($2); found=1}' <<< "$identities_out")"
        if [[ "$detected_sha" =~ ^[A-F0-9]{40}$ ]] && { [ -z "$existing_sha" ] || [ "$existing_sha" = "$detected_sha" ]; }; then
          LOCAL_SIGNING_KEYCHAIN="$kc_path"
          if [ -z "$existing_sha" ]; then
            (umask 077; set -C; printf '%s\n' "$detected_sha" > "$sha_path") || return 1
          fi
          if [ -f "$pass_path" ]; then
            _save_signing_password "$detected_sha" "$login" "$kc_pass" || return 1
            rm -f "$pass_path" || return 1
          fi
          _attach_local_signing_keychain "$kc_path"
          LOCAL_SIGNING_SHA1="$detected_sha"
          return 0
        fi
        security lock-keychain "$kc_path" >/dev/null 2>&1 || true
      fi
    fi
    # Existing keychain is damaged or unreadable; do not silently destroy it without warning.
    echo "Unable to unlock the existing Unswitch signing identity." >&2
    return 1
  fi

  # First-time setup: generate a persistent self-signed RSA-2048 Code Signing certificate.
  local openssl_bin=""
  if [ -x /usr/bin/openssl ]; then
    openssl_bin="/usr/bin/openssl"
  elif command -v openssl >/dev/null 2>&1; then
    openssl_bin="$(command -v openssl)"
  else
    return 1
  fi

  local tmp_dir p12_pass esc_p12 esc_p12_pass cert_sha1
  tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/unswitch-sign-init.XXXXXX")"
  chmod 0700 "$tmp_dir"
  # Ensure temporary private key material is wiped on every return path.
  local old_umask
  old_umask="$(umask)"
  umask 077

  kc_pass="$("$openssl_bin" rand -hex 32 2>/dev/null || true)"
  p12_pass="$("$openssl_bin" rand -hex 16 2>/dev/null || true)"
  if [ -z "$kc_pass" ] || [ -z "$p12_pass" ]; then
    rm -rf "$tmp_dir"
    umask "$old_umask"
    return 1
  fi

  cat > "$tmp_dir/cert.cnf" <<'CNF'
[req]
distinguished_name = dn
x509_extensions = v3_codesign
prompt = no

[dn]
CN = Unswitch Local Signing

[v3_codesign]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
subjectKeyIdentifier = hash
CNF

  if ! "$openssl_bin" req -x509 -newkey rsa:2048 -passout fd:3 3< <(printf '%s\n' "$p12_pass") -days 7300 \
    -keyout "$tmp_dir/key.pem" -out "$tmp_dir/cert.pem" \
    -config "$tmp_dir/cert.cnf" >/dev/null 2>&1; then
    rm -rf "$tmp_dir"
    umask "$old_umask"
    return 1
  fi

  cert_sha1="$("$openssl_bin" x509 -in "$tmp_dir/cert.pem" -noout -fingerprint -sha1 2>/dev/null | sed 's/.*=//;s/://g' | tr 'a-f' 'A-F')"
  if [ -z "$cert_sha1" ] || ! printf '%s' "$cert_sha1" | grep -Eq '^[A-F0-9]{40}$'; then
    rm -rf "$tmp_dir"
    umask "$old_umask"
    return 1
  fi

  # Prefer macOS LibreSSL/default PKCS#12 format; fall back to -legacy on OpenSSL 3 if needed.
  if ! "$openssl_bin" pkcs12 -export -inkey "$tmp_dir/key.pem" -in "$tmp_dir/cert.pem" \
    -out "$tmp_dir/id.p12" -passin fd:3 -passout fd:4 3< <(printf '%s\n' "$p12_pass") 4< <(printf '%s\n' "$p12_pass") >/dev/null 2>&1; then
    if ! "$openssl_bin" pkcs12 -export -legacy -inkey "$tmp_dir/key.pem" -in "$tmp_dir/cert.pem" \
      -out "$tmp_dir/id.p12" -passin fd:3 -passout fd:4 3< <(printf '%s\n' "$p12_pass") 4< <(printf '%s\n' "$p12_pass") >/dev/null 2>&1; then
      rm -rf "$tmp_dir"
      umask "$old_umask"
      return 1
    fi
  fi

  # Create directly at its final canonical path (never create-then-mv, which breaks securityd's
  # path/vnode cache on macOS 15 Sequoia and makes `codesign` report "no identity found").
  if ! _save_signing_password "$cert_sha1" "$login" "$kc_pass"; then
    rm -rf "$tmp_dir"
    umask "$old_umask"
    return 1
  fi
  LOCAL_SIGNING_REQUIRED=1
  if ! (set -C; printf '%s\n' "$cert_sha1" > "$sha_path"); then
    rm -rf "$tmp_dir"
    umask "$old_umask"
    return 1
  fi
  esc_pass="$(_security_i_escape "$kc_pass")"
  esc_p12="$(_security_i_escape "$tmp_dir/id.p12")"
  esc_p12_pass="$(_security_i_escape "$p12_pass")"

  if ! {
    printf 'create-keychain -p "%s" "%s"\n' "$esc_pass" "$esc_kc"
    printf 'set-keychain-settings "%s"\n' "$esc_kc"
    printf 'unlock-keychain -p "%s" "%s"\n' "$esc_pass" "$esc_kc"
    printf 'import "%s" -k "%s" -P "%s" -T /usr/bin/codesign -T /usr/bin/security\n' "$esc_p12" "$esc_kc" "$esc_p12_pass"
    printf 'set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "%s" "%s"\n' "$esc_pass" "$esc_kc"
  } | /usr/bin/security -i >/dev/null 2>&1; then
    rm -rf "$tmp_dir"
    umask "$old_umask"
    return 1
  fi

  rm -rf "$tmp_dir"
  chmod 0600 "$kc_path"
  umask "$old_umask"

  identities_out="$(security find-identity -p codesigning "$kc_path" 2>/dev/null || true)"
  if ! grep -qi "$cert_sha1" <<< "$identities_out"; then
    security lock-keychain "$kc_path" >/dev/null 2>&1 || true
    return 1
  fi

  _attach_local_signing_keychain "$kc_path"
  LOCAL_SIGNING_KEYCHAIN="$kc_path"
  LOCAL_SIGNING_SHA1="$cert_sha1"
  return 0
}

lock_local_mac_signing_keychain() {
  if [ "${LOCAL_SIGNING_LIST_MODIFIED:-0}" = "1" ] && command -v security >/dev/null 2>&1; then
    if [ "${#LOCAL_SIGNING_PREV_KEYCHAINS[@]}" -gt 0 ]; then
      security list-keychains -d user -s "${LOCAL_SIGNING_PREV_KEYCHAINS[@]}" >/dev/null 2>&1 || true
    else
      security list-keychains -d user -s >/dev/null 2>&1 || true
    fi
    LOCAL_SIGNING_LIST_MODIFIED=0
  fi
  if [ -n "${LOCAL_SIGNING_KEYCHAIN:-}" ] && [ -f "$LOCAL_SIGNING_KEYCHAIN" ] && command -v security >/dev/null 2>&1; then
    security lock-keychain "$LOCAL_SIGNING_KEYCHAIN" >/dev/null 2>&1 || true
  fi
}

# Returns 0 only when Xcode or Command Line Tools are actually installed and expose a usable swiftc.
# Never invokes the /usr/bin/swiftc xcrun shim directly, because that triggers Apple's CLT popup on stock Macs.
has_mac_swiftc() {
  if [ "${UNSWITCH_SKIP_SWIFTC:-0}" = "1" ]; then
    return 1
  fi
  local xcode_select_bin dev_dir
  xcode_select_bin="${UNSWITCH_XCODE_SELECT_BIN:-/usr/bin/xcode-select}"
  [ -x "$xcode_select_bin" ] || return 1
  dev_dir="$("$xcode_select_bin" -p 2>/dev/null || true)"
  [ -n "$dev_dir" ] && [ -d "$dev_dir" ] || return 1
  if [ -x "$dev_dir/usr/bin/swiftc" ] || [ -x "$dev_dir/Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftc" ]; then
    return 0
  fi
  if [ -x /usr/bin/xcrun ] && /usr/bin/xcrun --find swiftc >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

# Computes a deterministic SHA-256 digest over the exact source files for a macOS Swift binary.
# Usage: mac_swift_sources_digest <launcher|finder|observer|input|calendar> <app_root>
mac_swift_sources_digest() {
  local kind="$1"
  local app_root="$2"
  local file base
  local files=()
  case "$kind" in
    launcher)
      files=("$app_root/packaging/mac/Launcher.swift" "$app_root/packaging/mac/LauncherProof.swift")
      ;;
    finder)
      files=("$app_root/packaging/mac/FinderMenu.swift" "$app_root/packaging/mac/LauncherProof.swift")
      ;;
    observer)
      if [ -d "$app_root/plugins/fastforward/native" ]; then
        while IFS= read -r file; do
          files+=("$file")
        done < <(find "$app_root/plugins/fastforward/native" -maxdepth 1 -type f -name '*.swift' | LC_ALL=C sort)
      fi
      ;;
    input)
      if [ -d "$app_root/plugins/fastforward/native/input-helper" ]; then
        while IFS= read -r file; do
          files+=("$file")
        done < <(find "$app_root/plugins/fastforward/native/input-helper" -maxdepth 1 -type f -name '*.swift' | LC_ALL=C sort)
      fi
      ;;
    calendar)
      files=(
        "$app_root/packaging/mac/Calendar.swift"
        "$app_root/packaging/mac/Calendar-Info.plist"
        "$app_root/packaging/mac/calendar.entitlements"
      )
      ;;
    *)
      echo "bundle-lib.sh: unknown macOS Swift helper kind: $kind" >&2
      return 1
      ;;
  esac
  [ "${#files[@]}" -gt 0 ] || { printf 'absent\n'; return 0; }
  {
    for file in "${files[@]}"; do
      base="$(basename "$file")"
      if [ -f "$file" ]; then
        printf '%s=%s\n' "$base" "$(shasum -a 256 "$file" | awk '{print tolower($1)}')"
      else
        printf '%s=absent\n' "$base"
      fi
    done
  } | shasum -a 256 | awk '{print tolower($1)}'
}

# Returns 0 when a prebuilt macOS Swift helper is a regular non-symlink executable Mach-O matching
# the host architecture and the current checkout's source digest in sources.sha256.
# Usage: prebuilt_mac_helper_valid <kind> <bin_path> <manifest_path> <app_root> <arch>
prebuilt_mac_helper_valid() {
  local kind="$1"
  local bin_path="$2"
  local manifest_path="$3"
  local app_root="$4"
  local arch="$5"
  local expected_digest recorded_arch recorded_digest
  [ -f "$bin_path" ] && [ ! -L "$bin_path" ] && [ -x "$bin_path" ] || return 1
  [ -f "$manifest_path" ] && [ ! -L "$manifest_path" ] || return 1
  if command -v lipo >/dev/null 2>&1; then
    lipo -archs "$bin_path" 2>/dev/null | grep -qw "$arch" || return 1
  fi
  expected_digest="$(mac_swift_sources_digest "$kind" "$app_root")"
  [ -n "$expected_digest" ] && [ "$expected_digest" != "absent" ] || return 1
  recorded_arch="$(awk -F= '$1 == "arch" { print $2; exit }' "$manifest_path" 2>/dev/null || true)"
  recorded_digest="$(awk -F= -v k="$kind" '$1 == k { print $2; exit }' "$manifest_path" 2>/dev/null || true)"
  [ "$recorded_arch" = "$arch" ] && [ "$recorded_digest" = "$expected_digest" ]
}
