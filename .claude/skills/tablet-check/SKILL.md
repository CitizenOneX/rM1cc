---
name: tablet-check
description: Check a change on the real reMarkable 1 - reach it, see whether it is in use, run a test host, tap and write with nobody at the tablet, capture the screen as a PNG, and switch which checkout the tablet runs. Use before saying a tablet-facing change works, when asked for a screenshot of the tablet, or when the tablet has to pick up new host or tablet code.
---

# Checking a change on the tablet

Unit tests (`cargo test`, `node --test`) do not show what the e-ink screen
does. A change to drawing, input or the wire protocol is checked on the
tablet itself, and all of it can be done from the Mac.

Run everything from the checkout being tested. `SK` below is this skill's
folder (`.claude/skills/tablet-check`).

## 1. Reach it, and check nobody is using it

```sh
. tools/tablet.sh        # sets $T (the ssh command), TABLET_UP, TABLET_AT
[ -n "$TABLET_UP" ] || echo "tablet not reachable"
$T 'systemctl is-active rm1cc'          # must print: inactive
pgrep -fl "console.ts --tablet"         # must print nothing
```

- **If either check shows a session, stop.** The user is on the tablet. Do
  not start a host over it, restart it or deploy; ask first.
- Not reachable usually means asleep: the tablet sleeps after 20 idle
  minutes and drops off the network. Only the user can wake it. Ask, then
  carry on with whatever does not need it.
- `TABLET_AT` is empty when the tablet answered on USB; it holds the
  address when it answered over the network.

## 2. Build and install

```sh
(cd host && npx tsc --noEmit && node --test)
. /Volumes/Projects/Tools/rust/env.sh
(cd tablet && cargo test --lib --target "$(rustc -vV | sed -n 's/host: //p')")
tools/build-tablet.sh          # cross-compiles for the tablet
tools/deploy.sh rm1cc          # only if tablet/ changed; also: inject, launch
```

A fresh worktree has no `host/node_modules`: run `npm ci` in `host/`
(`tools/use-checkout.sh` does it too).

## 3. Run a test host

The host reads prompts from stdin, so feed it from a fifo and keep its pid.
It takes the tablet's screen until it exits.

```sh
S=<scratchpad dir>
rm -f $S/in.fifo; mkfifo $S/in.fifo; (sleep 600 > $S/in.fifo &)   # keeps the fifo open
cd host
RM1CC_HOSTNAME=$TABLET_AT env -u ANTHROPIC_API_KEY nohup node src/console.ts --tablet <folder> \
  < $S/in.fifo > $S/host.log 2>&1 & echo $! > $S/host.pid
```

- `<folder>` is the working directory for the session: use a scratch
  folder, never a real project. `--pick` shows the start list instead;
  `--join=<id>` joins a Remote Control session.
- **Before every write to the fifo, check the host is alive**
  (`kill -0 $(cat $S/host.pid)`). A write to a fifo with no reader hangs
  the script for good. If it died, read `$S/host.log`.
- A prompt costs real plan usage. Keep test prompts tiny ("Reply with the
  single word alpha.").
- End with `echo /quit > $S/in.fifo`, then `kill $(cat $S/host.pid)` if it
  is still there. Kill only that pid.

## 4. Touch and write without hands

`/home/root/rm1cc/inject` on the tablet writes real input events.
Coordinates are screen pixels (1404 wide, 1872 high, origin top left).

```sh
$T '/home/root/rm1cc/inject touch 700 1800'          # a finger tap
$T '/home/root/rm1cc/inject pen 200,900 400,900 --step-ms 8'   # one pen stroke
$T '/home/root/rm1cc/inject glyph a 300 1000 80'     # a handwritten letter
$T '/home/root/rm1cc/inject key left'                # a hardware button
$T '/home/root/rm1cc/inject chord 2200'              # Left+Right held: leave
```

The text grid is 48 columns by 29 rows of 28x60 px cells; the bottom two
rows are soft keys. To find where a key is, capture the screen first and
read the position off the picture (the PNG is half size: double it).

## 5. Capture the screen

```sh
$T 'dd if=/dev/fb0 bs=2816 count=1872 2>/dev/null' > $S/shot.raw
python3 $SK/scripts/shot.py $S/shot.raw $S/shot.png            # half-size grey PNG
python3 $SK/scripts/shot.py $S/shot.raw $S/shot.png 0,120,1404,600   # pixellate x,y,w,h
```

- E-ink is slow. Wait a second or two after an action before capturing,
  and wait for the capture command to finish before reading the file: an
  old PNG of the same name looks like a result.
- Pixellate anything private (session names, the user's text) in a picture
  that goes into the repo or a PR. Look at the PNG before using it.
- The framebuffer is what was last drawn, not what the panel shows after a
  partial refresh went wrong. Ghosting needs the user's eyes.

## 6. Clean up

```sh
: > ~/.config/rm1cc/prompts     # test prompts are remembered and offered again
```

Test sessions leave transcripts under `~/.claude/projects/<folder name>`
and appear on the start list for 7 days. Tell the user which were created;
delete them only with their say-so.

## Letting the user try a branch

```sh
tools/use-checkout.sh ../<worktree>   # tablet now starts that checkout
tools/use-checkout.sh --main          # after the merge
tools/use-checkout.sh                 # which one is in use
```

It refuses while a session is open. The host on the Mac is a launch agent
(`dev.rm1cc.host`, log `~/Library/Logs/rm1cc.log`) started when the tablet
asks, and it keeps the code it loaded: **new host code is not running until
that process restarts.** Restarting the tablet's program alone reconnects
to the same old host. Once the user agrees to lose their open session:

```sh
launchctl kickstart -k "gui/$(id -u)/dev.rm1cc.host"
```

## Standing rules

- Do not install Toltec, stop xochitl outside a running session, or change
  system files on the tablet without asking.
- The root password file beside the repo is for installing an ssh key and
  nothing else. Never print or copy it.
- `ANTHROPIC_API_KEY` stays unset: sessions run on the user's plan.
- More device facts: `docs/internals.md`.
