#!/bin/sh
# Install Tailscale on the tablet (under /home/root/rm1cc/tailscale) and run
# it at boot. Run on the Mac with the tablet reachable (ssh alias rm1, or
# RM1CC_HOST). Safe to run again; a tablet already signed in stays signed in.
#
#   tools/setup-tailscale.sh            install or update, then show how to sign in
#   tools/setup-tailscale.sh --remove   stop it and delete it (the tailnet still
#                                       lists the device until you remove it there)
#
# A system update may remove the unit file from /etc; run this again afterwards.
set -eu
HOST="${RM1CC_HOST:-rm1}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
T="ssh -o BatchMode=yes $HOST"
D=/home/root/rm1cc/tailscale
TS="$D/tailscale --socket=$D/tailscaled.sock"

if [ "${1:-}" = "--remove" ]; then
    $T "systemctl disable --now rm1cc-tailscaled 2>/dev/null; rm -f /etc/systemd/system/rm1cc-tailscaled.service; systemctl daemon-reload; rm -rf $D"
    echo "removed"
    exit 0
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
NAME=$(curl -sfL --max-time 20 'https://pkgs.tailscale.com/stable/?mode=json' | python3 -c 'import sys,json; print(json.load(sys.stdin)["Tarballs"]["arm"])')
echo "fetching $NAME"
curl -sfL --max-time 300 -o "$TMP/ts.tgz" "https://pkgs.tailscale.com/stable/$NAME"
WANT=$(curl -sfL --max-time 20 "https://pkgs.tailscale.com/stable/$NAME.sha256")
GOT=$(shasum -a 256 "$TMP/ts.tgz" | cut -d' ' -f1)
[ "$WANT" = "$GOT" ] || { echo "checksum mismatch for $NAME" >&2; exit 1; }
tar xzf "$TMP/ts.tgz" -C "$TMP"
DIR="$TMP/${NAME%.tgz}"

$T "mkdir -p $D/state; systemctl stop rm1cc-tailscaled 2>/dev/null || true"
for f in tailscale tailscaled; do
    $T "cat > $D/$f.new && chmod 755 $D/$f.new && mv $D/$f.new $D/$f" < "$DIR/$f"
done
$T "cat > /etc/systemd/system/rm1cc-tailscaled.service && systemctl daemon-reload && systemctl enable rm1cc-tailscaled 2>&1 | grep -v '^Created symlink'; systemctl restart rm1cc-tailscaled; sleep 4; systemctl is-active rm1cc-tailscaled; $TS version | head -n 1" < "$HERE/tools/rm1cc-tailscaled.service"
echo
echo "To sign the tablet in to your tailnet (once):"
echo "  ssh $HOST '$TS up --hostname=rm1 --accept-dns=false'"
echo "and open the address it prints. Then:"
echo "  ssh $HOST '$TS status'"
