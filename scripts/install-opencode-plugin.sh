#!/bin/sh
# Install the OpenCode session-capture plugin into the OpenCode config dir.
# Idempotent: copies only when the source and installed file differ.
set -eu

src="$(dirname "$0")/../opencode-plugin/distill-capture.ts"
dest="${OPENCODE_CONFIG_DIR:-$HOME/.config/opencode}/plugins/distill-capture.ts"

mkdir -p "$(dirname "$dest")"
if [ -f "$dest" ] && cmp -s "$src" "$dest"; then
  echo "distill-capture.ts already up to date at $dest"
  exit 0
fi
cp "$src" "$dest"
echo "installed $dest"
echo "OpenCode reloads plugins on config change; use /reload (or restart the service) if needed."
