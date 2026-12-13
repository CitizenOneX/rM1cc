#!/bin/sh
# Set up starting a session from the tablet: hold Left+Right for 2 seconds
# while the tablet shows its own interface, and the Mac starts a session on
# it. Run on the Mac, from the checkout the Mac should run, with the tablet
# reachable (ssh alias rm1, or RM1CC_HOST). Safe to run again.
#
# On the Mac:
#   - ~/.config/rm1cc/nudge             runs tools/mac-nudge.sh of this checkout
#   - ~/.ssh/authorized_keys            the tablet's key, allowed to run only that
#   - ~/Library/LaunchAgents/dev.rm1cc.host.plist
#                                       runs tools/mac-host.sh when asked; it does
#                                       not run at login or by itself
# On the tablet:
#   - /home/root/.ssh/id_rm1cc          the tablet's key (made if missing)
#   - /home/root/rm1cc/{starter,nudge,mac.conf,rm1cc-starter.service}
#   - /etc/systemd/system/rm1cc-starter.service, enabled: started now and at boot
#     (a system update may remove it; run this again afterwards)
#
# The Mac must also accept SSH: System Settings > General > Sharing > Remote Login.
# Undo: tools/setup-remote-start.sh --remove
set -eu
HOST="${RM1CC_HOST:-rm1}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
T="ssh -o BatchMode=yes $HOST"
AUTH="$HOME/.ssh/authorized_keys"
MARK="rm1cc-tablet"
LABEL=dev.rm1cc.host
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

if [ "${1:-}" = "--remove" ]; then
    $T 'systemctl disable --now rm1cc-starter 2>/dev/null; rm -f /etc/systemd/system/rm1cc-starter.service; systemctl daemon-reload; rm -f /home/root/rm1cc/starter /home/root/rm1cc/nudge /home/root/rm1cc/rm1cc-starter.service' || true
    [ -f "$AUTH" ] && { grep -v " $MARK\$" "$AUTH" > "$AUTH.new" || true; mv "$AUTH.new" "$AUTH"; chmod 600 "$AUTH"; }
    rm -f "$HOME/.config/rm1cc/nudge" "$HOME/.config/rm1cc/host" "$HOME/.config/rm1cc/from"
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "removed (the tablet keeps its key and mac.conf)"
    exit 0
fi

put() { # put <local file> <name on tablet> <mode>
    $T "cat > /home/root/rm1cc/$2.new && chmod $3 /home/root/rm1cc/$2.new && mv /home/root/rm1cc/$2.new /home/root/rm1cc/$2" < "$1"
}
BIN="$HERE/tablet/target/armv7-unknown-linux-musleabihf/release/starter"
[ -f "$BIN" ] || { echo "not built: run tools/build-tablet.sh first" >&2; exit 1; }

# The tablet's key: made there, and the private half never leaves it.
PUB=$($T '[ -f /home/root/.ssh/id_rm1cc ] || dropbearkey -t ed25519 -f /home/root/.ssh/id_rm1cc >/dev/null 2>&1; dropbearkey -y -f /home/root/.ssh/id_rm1cc | grep "^ssh-"' | cut -d' ' -f1,2)
[ -n "$PUB" ] || { echo "could not read the tablet's public key" >&2; exit 1; }

mkdir -p "$HOME/.config/rm1cc" "$HOME/.ssh"
printf '#!/bin/sh\nexec "%s/tools/mac-nudge.sh"\n' "$HERE" > "$HOME/.config/rm1cc/nudge"
chmod 755 "$HOME/.config/rm1cc/nudge"
# A copy in the home folder: launchd may not run a script straight off another volume.
sed "s|^HERE=.*|HERE='$HERE'|" "$HERE/tools/mac-host.sh" > "$HOME/.config/rm1cc/host"
chmod 755 "$HOME/.config/rm1cc/host"
touch "$AUTH"; chmod 600 "$AUTH"
grep -v " $MARK\$" "$AUTH" > "$AUTH.new" || true
printf 'command="%s/.config/rm1cc/nudge",restrict %s %s\n' "$HOME" "$PUB" "$MARK" >> "$AUTH.new"
mv "$AUTH.new" "$AUTH"; chmod 600 "$AUTH"
echo "Mac: the tablet's key may run ~/.config/rm1cc/nudge and nothing else"

# The host itself is started by launchd in the desktop session, on request.
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
cat > "$PLIST" <<PLIST_END
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/sh</string><string>$HOME/.config/rm1cc/host</string></array>
  <key>RunAtLoad</key><false/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/rm1cc.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/rm1cc.log</string>
</dict>
</plist>
PLIST_END
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST" && echo "Mac: launch agent $LABEL installed (starts only when the tablet asks)"

put "$BIN" starter 755
put "$HERE/tools/tablet-nudge" nudge 755
put "$HERE/tools/rm1cc-starter.service" rm1cc-starter.service 644
# Keep an edited mac.conf; write a first one otherwise.
$T "[ -f /home/root/rm1cc/mac.conf ] || printf 'MAC_USER=%s\nMAC_ADDRS=\"%s\"\n' '$(id -un)' '10.11.99.2' > /home/root/rm1cc/mac.conf; cat /home/root/rm1cc/mac.conf"
# The unit file itself goes on the root filesystem: /home is not mounted yet
# when systemd reads its units at boot, so a link into /home would not load.
$T 'systemctl disable rm1cc-starter >/dev/null 2>&1; cp /home/root/rm1cc/rm1cc-starter.service /etc/systemd/system/ && systemctl daemon-reload && systemctl enable rm1cc-starter 2>&1 | grep -v "^Created symlink"; systemctl restart rm1cc-starter; systemctl is-active rm1cc-starter'
if nc -z -G 2 localhost 22 2>/dev/null; then echo "Mac: Remote Login is on"; else echo "Mac: Remote Login is OFF - turn it on in System Settings > General > Sharing"; fi
