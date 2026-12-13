# Sourced by the other tools: how to reach the tablet from the Mac.
#
# Sets HOST (the ssh alias: rm1, or RM1CC_HOST) and T (the ssh command to
# use). The alias points at the USB address. With the cable unplugged the
# same tablet is tried at the address it last asked for a session from
# (~/.config/rm1cc/from), then at its Tailscale name (rm1, or RM1CC_TAILNET).
# If none answers, T stays the plain alias and TABLET_UP is empty.
HOST="${RM1CC_HOST:-rm1}"
T="ssh -o BatchMode=yes $HOST"
TABLET_UP=
TABLET_AT=
if [ -n "${RM1CC_HOSTNAME:-}" ]; then
    _try="$RM1CC_HOSTNAME"
else
    _try="- $(cat "$HOME/.config/rm1cc/from" 2>/dev/null) ${RM1CC_TAILNET:-rm1}"
fi
for _a in $_try; do
    if [ "$_a" = - ]; then _o=""; else _o="-o HostName=$_a -o HostKeyAlias=${RM1CC_HOSTKEY:-10.11.99.1}"; fi
    if ssh -o BatchMode=yes -o ConnectTimeout=4 $_o "$HOST" true 2>/dev/null; then
        T="ssh -o BatchMode=yes $_o $HOST"
        TABLET_UP=1
        [ "$_a" = - ] || TABLET_AT="$_a"
        break
    fi
done
unset _try _a _o
