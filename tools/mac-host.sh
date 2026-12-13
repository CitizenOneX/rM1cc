#!/bin/sh
# Runs ON THE MAC, started by launchd (agent dev.rm1cc.host) when the tablet
# asks. Runs the host with the tablet as its only front end; it ends when
# the tablet leaves (Left+Right held for 2 s). Output: ~/Library/Logs/rm1cc.log
HERE="$(cd "$(dirname "$0")/.." && pwd)"
# tools/use-checkout.sh can point the Mac at another checkout (a branch being
# tried before it is merged) by naming it in this file.
TRY="$(cat "$HOME/.config/rm1cc/checkout" 2>/dev/null)"
if [ -n "$TRY" ] && [ -f "$TRY/host/src/console.ts" ]; then HERE="$TRY"; fi
FROM="$(cat "$HOME/.config/rm1cc/from" 2>/dev/null)"
[ -n "$FROM" ] || { echo "no tablet address recorded" >&2; exit 1; }
echo "--- $(date '+%F %T') start requested from $FROM, running $HERE"
# A login shell, so node and the tools Claude runs are found as in a terminal.
RM1CC_HOSTNAME="$FROM" exec "${SHELL:-/bin/sh}" -lc "exec node '$HERE/host/src/console.ts' --tablet --pick --headless"
