#!/bin/sh
# Install (or reinstall) kid-cal's launchd jobs for this checkout.
#
# The plists in the repo are templates: __REPO_DIR__ and __NODE_BIN__ are filled in here with
# this checkout's absolute path and the node on your PATH (override with NODE_BIN=...), then
# the rendered copies are written to ~/Library/LaunchAgents and (re)loaded.
#
# Usage: sh scripts/install-launchd.sh [com.kid-cal] [com.kid-cal-watchdog]   (default: both)
set -eu

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
AGENTS_DIR="$HOME/Library/LaunchAgents"

if [ -z "$NODE_BIN" ]; then
  echo "node not found on PATH; set NODE_BIN=/path/to/node" >&2
  exit 1
fi

# Both values go into a sed replacement delimited by '|'.
case "$REPO_DIR$NODE_BIN" in
  *'|'*|*'&'*) echo "Paths containing '|' or '&' are not supported" >&2; exit 1 ;;
esac

[ "$#" -gt 0 ] || set -- com.kid-cal com.kid-cal-watchdog

mkdir -p "$AGENTS_DIR"
for label in "$@"; do
  template="$REPO_DIR/$label.plist"
  dest="$AGENTS_DIR/$label.plist"
  if [ ! -f "$template" ]; then
    echo "No such job: $label" >&2
    exit 1
  fi

  sed -e "s|__REPO_DIR__|$REPO_DIR|g" -e "s|__NODE_BIN__|$NODE_BIN|g" "$template" > "$dest"
  launchctl unload "$dest" 2>/dev/null || true
  launchctl load "$dest"
  echo "Installed $dest"
done
