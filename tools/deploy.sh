#!/bin/sh
# Copy a built tablet binary, or the launch script, to /home/root/rm1cc/ on the tablet.
# Usage: tools/deploy.sh <binary-name>|launch     (ssh host alias: rm1, override with RM1CC_HOST)
set -eu
BIN="$1"
HOST="${RM1CC_HOST:-rm1}"
HERE="$(dirname "$0")"
# `launch` is a script in tools/; everything else is a built binary.
if [ "$BIN" = launch ]; then SRC="$HERE/launch"; else SRC="$HERE/../tablet/target/armv7-unknown-linux-musleabihf/release/$BIN"; fi
[ -f "$SRC" ] || { echo "not built: $SRC" >&2; exit 1; }
# The tablet's dropbear has no sftp-server, so stream the file over ssh.
# Write to a new file and rename: overwriting in place corrupts a binary or
# script that is running at the time.
ssh -o BatchMode=yes "$HOST" "mkdir -p /home/root/rm1cc && cat > /home/root/rm1cc/$BIN.new && chmod 755 /home/root/rm1cc/$BIN.new && mv /home/root/rm1cc/$BIN.new /home/root/rm1cc/$BIN" < "$SRC"
echo "deployed $BIN to $HOST:/home/root/rm1cc/$BIN"
