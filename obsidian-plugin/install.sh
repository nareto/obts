#!/usr/bin/env bash
# Installs the obts plugin into a vault folder on a Linux or macOS computer:
#   curl -fsSL <server>/install.sh | bash -s -- <vault folder>
# The server fills in its own address. Everything runs from main, which the last
# line calls, so that a truncated download runs nothing.
main() {
  set -eu
  server='__OBTS_SERVER_URL__'
  if [ "$#" -ne 1 ] || [ -z "$1" ]; then
    echo "obts: name the vault folder: curl -fsSL $server/install.sh | bash -s -- <vault folder>" >&2
    exit 1
  fi
  if [ ! -d "$1" ]; then
    echo "obts: the folder does not exist: $1" >&2
    exit 1
  fi

  config="$1/.obsidian"
  target="$config/plugins/obts"
  mkdir -p "$config/plugins"
  staging="$(mktemp -d "$config/plugins/.obts-install.XXXXXX")"
  trap 'rm -rf "$staging"' EXIT
  for file in SHA256SUMS main.js styles.css manifest.json; do
    curl -fsSL -o "$staging/$file" "$server/plugin/$file"
  done
  if command -v sha256sum >/dev/null 2>&1; then verify="sha256sum"; else verify="shasum -a 256"; fi
  if ! (cd "$staging" && $verify -c SHA256SUMS >/dev/null); then
    echo "obts: the download does not match the server's checksums; nothing was installed, try again" >&2
    exit 1
  fi

  mkdir -p "$target"
  if [ -e "$target/manifest.json" ]; then installed=yes; else installed=no; fi
  # The manifest comes last: it never announces a version whose code is missing.
  for file in main.js styles.css manifest.json; do
    mv -f "$staging/$file" "$target/$file"
  done
  if [ ! -e "$target/data.json" ]; then
    printf '{"serverUrl":"%s"}\n' "$server" > "$target/data.json"
  fi

  echo "obts: installed into $1"
  if [ ! -e "$config/community-plugins.json" ]; then
    printf '["obts"]\n' > "$config/community-plugins.json"
  elif ! grep -q '"obts"' "$config/community-plugins.json"; then
    echo 'obts: Enable "Obsidian True Sync" in Obsidian under Settings, Community plugins.'
  fi
  if [ "$installed" = yes ]; then
    echo 'obts: Restart Obsidian to use the new version.'
  else
    echo 'obts: Open the folder as a vault in Obsidian (restart it if it is already open), allow community plugins,'
    echo 'obts: then open the obts settings and choose "Set up sync".'
  fi
}

main "$@"
