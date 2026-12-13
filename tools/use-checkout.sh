#!/bin/sh
# Choose which checkout the tablet runs: a branch to try before it is
# merged, or main again afterwards. Run on the Mac.
#
#   tools/use-checkout.sh <worktree>   try that checkout (e.g. ../fix-something)
#   tools/use-checkout.sh --main       back to main: update it and use it
#   tools/use-checkout.sh              say which checkout is in use
#
# Sessions started from the tablet (Left+Right for 2 s) then run that
# checkout's host, and its tablet program is built and installed if it
# differs from the one on the tablet. Nothing is changed while a session is
# open on the tablet: end it first.
set -eu
HERE="$(cd "$(dirname "$0")/.." && pwd)"
CONF="$HOME/.config/rm1cc"
. "$(dirname "$0")/tablet.sh"
MAIN="$(sed -n "s/^HERE='\(.*\)'$/\1/p" "$CONF/host" 2>/dev/null)"
[ -n "$MAIN" ] || { echo "remote start is not set up (run tools/setup-remote-start.sh first)" >&2; exit 1; }

if [ $# -eq 0 ]; then
  NOW="$(cat "$CONF/checkout" 2>/dev/null || true)"
  echo "in use: ${NOW:-$MAIN}${NOW:+  (trying; main is $MAIN)}"
  exit 0
fi

if [ "$1" = --main ]; then
  USE="$MAIN"
else
  USE="$(cd "$1" && pwd)"
  [ -f "$USE/host/src/console.ts" ] || { echo "not an rm1cc checkout: $USE" >&2; exit 1; }
fi

[ -n "$TABLET_UP" ] || { echo "cannot reach the tablet (USB, its last address, or Tailscale)" >&2; exit 1; }
if pgrep -f "console.ts --tablet" >/dev/null || [ "$($T 'systemctl is-active rm1cc' 2>/dev/null)" = active ]; then
  echo "a session is open on the tablet: end it first (hold Left+Right for 2 s)" >&2
  exit 1
fi

if [ "$1" = --main ]; then
  git -C "$USE" fetch -q origin
  git -C "$USE" merge -q --ff-only origin/main
fi

# The host's packages, when missing or out of date.
if [ ! -d "$USE/host/node_modules" ] || [ "$USE/host/package-lock.json" -nt "$USE/host/node_modules" ]; then
  echo "installing host packages in $USE/host"
  (cd "$USE/host" && npm ci --silent)
fi

# The tablet program, when this checkout's differs from the one installed.
"$USE/tools/build-tablet.sh" >/dev/null
BIN="$USE/tablet/target/armv7-unknown-linux-musleabihf/release/rm1cc"
if [ "$(shasum -a 256 < "$BIN" | cut -d' ' -f1)" = "$($T 'sha256sum < /home/root/rm1cc/rm1cc' | cut -d' ' -f1)" ]; then
  echo "tablet program: already this version"
else
  "$USE/tools/deploy.sh" rm1cc
fi

if [ "$1" = --main ]; then
  rm -f "$CONF/checkout"
  # main's own start script may have changed with the merge.
  sed "s|^HERE=.*|HERE='$MAIN'|" "$MAIN/tools/mac-host.sh" > "$CONF/host.new" && chmod 755 "$CONF/host.new" && mv "$CONF/host.new" "$CONF/host"
  echo "the tablet now runs main ($(git -C "$MAIN" log --oneline -1))"
else
  printf '%s\n' "$USE" > "$CONF/checkout"
  echo "the tablet now runs $USE ($(git -C "$USE" log --oneline -1))"
  echo "when done: tools/use-checkout.sh --main"
fi
