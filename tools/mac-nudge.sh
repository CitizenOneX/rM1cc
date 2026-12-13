#!/bin/sh
# Runs ON THE MAC, as the only thing the tablet's SSH key may do (it is the
# forced command for that key in ~/.ssh/authorized_keys; see
# tools/setup-remote-start.sh). Starts the host with the tablet as its only
# front end, connecting back to whichever address the tablet called from.
# The host leaves when the tablet does (Left+Right held for 2 s).
HERE="$(cd "$(dirname "$0")/.." && pwd)"
LOG="$HOME/Library/Logs/rm1cc.log"
FROM="${SSH_CONNECTION%% *}"
if pgrep -f "console.ts --tablet --pick --headless" >/dev/null 2>&1; then
    echo "already running"
    exit 0
fi
[ -n "$FROM" ] || { echo "not called over ssh" >&2; exit 1; }
echo "--- $(date '+%F %T') start requested from $FROM" >> "$LOG"
# A login shell, so node and the tools Claude runs are found as in a terminal.
RM1CC_HOSTNAME="$FROM" nohup "${SHELL:-/bin/sh}" -lc "exec node '$HERE/host/src/console.ts' --tablet --pick --headless" >> "$LOG" 2>&1 < /dev/null &
echo "started"
