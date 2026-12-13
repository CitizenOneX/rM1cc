#!/bin/sh
# Check that the Mac and the tablet are set up the way rm1cc expects.
# Changes nothing. Usage: tools/doctor.sh     (ssh alias: rm1, or RM1CC_HOST)
HOST="${RM1CC_HOST:-rm1}"
TESTED_OS="3.29.1.0"
fail=0
ok()   { printf '  ok    %s\n' "$1"; }
warn() { printf '  WARN  %s\n' "$1"; fail=1; }

echo "Mac:"
if command -v node >/dev/null 2>&1; then
  major=$(node -p 'process.versions.node.split(".")[0]')
  if [ "$major" -ge 24 ]; then ok "node $(node -v)"; else warn "node $(node -v) is too old; 24 or newer is needed"; fi
else
  warn "node is not installed"
fi
if [ -n "${ANTHROPIC_API_KEY:-}" ]; then
  ok "ANTHROPIC_API_KEY is set in this shell (rm1cc removes it, so the subscription login is used)"
else
  ok "ANTHROPIC_API_KEY is not set"
fi
[ -d "$(dirname "$0")/../host/node_modules" ] && ok "host dependencies installed" || warn "run: cd host && npm install"

echo "Tablet ($HOST):"
if ! ssh -o BatchMode=yes -o ConnectTimeout=5 "$HOST" true 2>/dev/null; then
  warn "cannot log in with the key. Is the tablet plugged in, awake and unlocked? (If the Mac was locked when it was plugged in, unplug and replug.)"
  exit 1
fi
ok "key login works"

# Password logins must stay refused. An OS update can put the file back.
if ssh -o BatchMode=yes "$HOST" 'grep -q -- "-s" /etc/default/dropbear' 2>/dev/null; then
  ok "password login is disabled (dropbear -s)"
else
  warn "password login is ENABLED again (/etc/default/dropbear has lost -s). See PLAN.md section 3."
fi

os=$(ssh -o BatchMode=yes "$HOST" 'sed -n "s/^IMG_VERSION=//p" /etc/os-release' | tr -d '"')
if [ "$os" = "$TESTED_OS" ]; then ok "OS $os (tested)"; else warn "OS $os has not been tested (tested: $TESTED_OS)"; fi

if ssh -o BatchMode=yes "$HOST" 'grep -q "^AutoUpdate=false" /home/root/.config/remarkable/xochitl.conf'; then
  ok "automatic updates are off"
else
  warn "automatic updates are on: an update can change the display driver under us"
fi

for f in rm1cc launch; do
  ssh -o BatchMode=yes "$HOST" "test -x /home/root/rm1cc/$f" && ok "$f is deployed" || warn "$f is missing: run tools/build-tablet.sh, then tools/deploy.sh $f"
done

state=$(ssh -o BatchMode=yes "$HOST" 'systemctl is-active rm1cc; systemctl is-active xochitl' | tr '\n' ' ')
case "$state" in
  "active "*)       ok "rm1cc is running on the tablet now" ;;
  "inactive active "*) ok "the tablet is showing its normal interface" ;;
  *)                warn "unexpected state (rm1cc, xochitl): $state" ;;
esac
batt=$(ssh -o BatchMode=yes "$HOST" 'cat /sys/class/power_supply/bq27441-0/capacity')
ok "battery $batt%"
df=$(ssh -o BatchMode=yes "$HOST" 'df -h /home | tail -n 1' | awk '{print $4}')
ok "free space on /home: $df"

# Optional: starting from the tablet, and Tailscale. Reported, never a failure.
echo "Starting from the tablet (optional):"
note() { printf '  --    %s\n' "$1"; }
remote=$(ssh -o BatchMode=yes "$HOST" 'systemctl is-active rm1cc-starter; systemctl is-active rm1cc-tailscaled; D=/home/root/rm1cc/tailscale; [ -x $D/tailscale ] && $D/tailscale --socket=$D/tailscaled.sock ip -4 2>/dev/null | head -n 1' | tr '\n' ' ')
set -- $remote
[ "${1:-}" = active ] && ok "the button listener is running (hold Left+Right for 2 s)" || note "button listener not set up (tools/setup-remote-start.sh)"
if nc -z -G 2 localhost 22 2>/dev/null; then ok "the Mac accepts SSH (Remote Login)"; else note "Remote Login is off on the Mac, so the tablet cannot ask it to start"; fi
grep -q " rm1cc-tablet\$" "$HOME/.ssh/authorized_keys" 2>/dev/null && ok "the tablet's key is authorised for the start command only" || note "the tablet's key is not authorised on the Mac"
if [ "${2:-}" = active ]; then
  [ -n "${3:-}" ] && ok "Tailscale on the tablet: $3" || note "Tailscale is running on the tablet but not signed in"
else
  note "Tailscale is not set up on the tablet (tools/setup-tailscale.sh)"
fi

[ "$fail" = 0 ] && echo "All good." || echo "Something needs attention (see WARN above)."
exit $fail
