#!/bin/sh
# Copy a built tablet binary to /home/root/rm1cc/ on the tablet.
# Usage: tools/deploy.sh <binary-name>     (ssh host alias: rm1, override with RM1CC_HOST)
set -eu
BIN="$1"
HOST="${RM1CC_HOST:-rm1}"
SRC="$(dirname "$0")/../tablet/target/armv7-unknown-linux-musleabihf/release/$BIN"
[ -f "$SRC" ] || { echo "not built: $SRC" >&2; exit 1; }
# The tablet's dropbear has no sftp-server, so stream the file over ssh.
ssh -o BatchMode=yes "$HOST" "mkdir -p /home/root/rm1cc && cat > /home/root/rm1cc/$BIN.new && chmod 755 /home/root/rm1cc/$BIN.new && mv /home/root/rm1cc/$BIN.new /home/root/rm1cc/$BIN" < "$SRC"
echo "deployed $BIN to $HOST:/home/root/rm1cc/$BIN"
