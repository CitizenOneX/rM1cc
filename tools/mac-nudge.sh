#!/bin/sh
# Runs ON THE MAC, as the only thing the tablet's SSH key may do (it is the
# forced command for that key in ~/.ssh/authorized_keys; see
# tools/setup-remote-start.sh). Asks launchd to start the host in the
# logged-in desktop session: a program started directly from an SSH session
# cannot use the Claude login, which is kept in the login keychain.
LABEL=dev.rm1cc.host
FROM="${SSH_CONNECTION%% *}"
if pgrep -f "^node .*console.ts --tablet --pick --headless" >/dev/null 2>&1; then
    echo "already running"
    exit 0
fi
[ -n "$FROM" ] || { echo "not called over ssh" >&2; exit 1; }
# Where the tablet called from, which is where the host connects back to.
echo "$FROM" > "$HOME/.config/rm1cc/from"
if launchctl kickstart "gui/$(id -u)/$LABEL" 2>&1; then
    echo "started"
else
    echo "could not start (is someone logged in at the Mac? was tools/setup-remote-start.sh run?)" >&2
    exit 1
fi
