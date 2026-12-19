# How rM1cc works

For someone changing the code, or working out what state a tablet is in.
The README covers using it.

## The two halves

```
 Mac                                             reMarkable 1
┌─────────────────────────────────────┐         ┌──────────────────────────────┐
│ host (Node, TypeScript)             │   SSH   │ rm1cc (Rust, static ARMv7)   │
│                                     │  stdio  │                              │
│  Agent SDK ─► transcript            │◄───────►│  draws pages to /dev/fb0     │
│  Markdown ─► layout ─► pages        │         │  chooses e-ink refreshes     │
│  panels: keys, prompts, writing     │         │  pen ink, key presses,       │
│  pictures ─► dithered rows          │         │  stroke recognition          │
└─────────────────────────────────────┘         └──────────────────────────────┘
```

- **The host decides everything that is shown.** It keeps the conversation,
  parses Markdown, wraps and paginates it for the tablet's grid, and sends
  finished pages and row patches. The tablet never reflows text.
- **The tablet does what must be instant.** Ink under the pen, the press
  of a key, and reading a stroke as a character happen there; the result
  (a tap, a character, a drawing's strokes) goes to the host.
- **The link is one SSH command.** The host runs
  `ssh rm1 /home/root/rm1cc/launch rm1cc` and the two programs talk over its
  stdin and stdout: length-prefixed JSON messages, listed with their fields
  in `host/src/proto.ts` and `tablet/src/proto.rs`. `RM1CC_TRACE=1` prints
  them. No port is opened on the tablet.
- **Claude** is the Agent SDK's Claude Code process on the Mac, using the
  login `claude` already has. `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`
  are removed from its environment.

### Screen

The screen is 1404 × 1872, driven through the i.MX EPDC framebuffer. Text
sits on a grid of 28 × 60 pixel cells: 48 columns by 29 rows under a status
bar, the bottom two rows holding the keys. Code and keys use JetBrains
Mono on the grid; prose uses Patrick Hand, proportionally, measured on the
host with the tablet's own metrics.

Text and line art are drawn in pure black and white and refreshed with the
fast waveforms (A2, DU). A picture with mid-tones is sent four bits a pixel
and any refresh touching its rows uses the 16-level waveform (GC16), which
is slower and flashes.

### Taking and returning the screen

`tools/launch` (on the tablet as `/home/root/rm1cc/launch`) stops the
reMarkable interface (`xochitl`), runs the renderer as a transient systemd
unit, and starts xochitl again however the renderer ends: a clean exit, a
crash, or a kill.

- xochitl allows only four starts in ten minutes; one more and the tablet
  reboots. `launch` clears that counter before each restart.
- If the link drops, the renderer exits and xochitl returns. The host keeps
  the conversation, retries, and redraws when the tablet is back.
- After a sleep the renderer keeps the screen for up to a minute for the
  host to reconnect.
- Left + Right held for two seconds always leaves.

### Starting from the tablet

`rm1cc-starter.service` runs `/home/root/rm1cc/starter`, which watches the
buttons while xochitl has the screen. On Left + Right held for two seconds
it runs `/home/root/rm1cc/nudge`, which calls the Mac over SSH (dropbear's
client) with a key that may run one command there. That command starts the
host through a launchd agent, and the host connects back. Away from the
cable the call goes through Tailscale, which runs on the tablet in
userspace mode (`rm1cc-tailscaled.service`): the kernel has no tun device.

## What is installed where

On the tablet:

| Where | What |
|---|---|
| `/home/root/rm1cc/` | `rm1cc` (renderer), `launch`, `inject` (test input), and with remote start: `starter`, `nudge`, `mac.conf`, `tailscale/`. Also `graffiti-user.txt` (strokes taught with Fix) and optionally `idle-minutes` |
| `/home/root/.ssh/` | Your key in `authorized_keys`; `id_rm1cc`, the tablet's own key for calling the Mac |
| `/etc/systemd/system/` | `rm1cc-starter.service`, `rm1cc-tailscaled.service` (only from the two setup scripts; both take `--remove`) |

`/home` survives reMarkable system updates. `/etc` does not: after an update
run the setup scripts again. The root filesystem has about 12 MB free, so
nothing else goes there.

On the Mac:

| Where | What |
|---|---|
| `~/.ssh/config` | The `rm1` alias |
| `~/.ssh/authorized_keys` | The tablet's key, restricted to `~/.config/rm1cc/nudge` |
| `~/Library/LaunchAgents/dev.rm1cc.host.plist` | Starts the host when the tablet asks |
| `~/.config/rm1cc/` | `host`, `nudge` (which checkout to run), `checkout` (a branch being tried), `from` (the tablet's last address), `own-sessions`, `prompts`, and optionally `folders`, `machine` |
| `~/Library/Logs/rm1cc.log` | Output of sessions started from the tablet |

## Two settings worth changing on the tablet

`tools/doctor.sh` checks both.

**Password logins.** The tablet accepts its root password over SSH on every
network it joins. To allow keys only, make `/etc/default/dropbear` read
`DROPBEAR_EXTRA_ARGS=" -s"`. Do it so a mistake cannot lock you out:

1. Keep one SSH session open, and save the original file under `/home`.
2. Arm a revert first:
   `systemd-run --on-active=10min --unit=dropbear-revert cp /home/root/rm1cc/dropbear.orig /etc/default/dropbear`
3. Edit the file, open a new connection with the key, and check that a
   password is refused.
4. If all is well, `systemctl stop dropbear-revert.timer`.

A system update puts the original file back.

**Automatic updates.** An update replaces the root filesystem and may change
how the screen is driven; rm1cc has only been run on OS 3.29.1.0. To hold
updates, add `AutoUpdate=false` under `[General]` in
`/home/root/.config/remarkable/xochitl.conf` and restart xochitl.

## Getting out of trouble

- **Stuck in rm1cc**: hold Left + Right for two seconds. Failing that, hold
  Power until the tablet restarts; it comes up in its own interface.
- **Blank screen after powering on with Home held**: that is the processor's
  USB recovery mode. Hold Power for ten seconds, then press it once.
- **The Mac cannot reach the tablet over USB**: if the Mac was locked when
  the cable went in, macOS may not have created the network interface.
  Unplug and plug in again.
- **Locked out of SSH**: key login is unaffected by turning passwords off.
  If `authorized_keys` itself is broken, a system update restores the stock
  SSH settings, with the password.

## Device facts

Measured on the tablet this was built on.

| | |
|---|---|
| Model | reMarkable 1, i.MX6 SoloLite, one ARMv7 core at up to 996 MHz |
| Memory | 477 MB, no swap |
| OS | 3.29.1.0, kernel 5.4.70, BusyBox userland, systemd, no package manager |
| Storage | `/` 228 MB (about 12 MB free); `/home` 6.5 GB |
| Pen | Wacom digitizer, `/dev/input/event0` |
| Buttons | gpio-keys, `/dev/input/event1`: Left, Home, Right, Power |
| Touch | `/dev/input/event2` |
| Sleep | `systemctl suspend`; the Power button wakes it; Wi-Fi returns in about ten seconds |

## Shared sessions

A session with Remote Control connected lives on Anthropic's side as a
numbered stream of events. One process on the Mac (the worker, started by
`claude rc` or a terminal session) runs its turns; claude.ai, the phone and
the desktop app are clients that read the stream and post to it. For such a
session the host does not start Claude at all: `host/src/shared.ts` joins
as another client, using the client library the Agent SDK ships
(`@anthropic-ai/claude-agent-sdk/browser`), and `Session` feeds the same
events to the rest of the host.

- **Which sessions.** Claude Code keeps a record of each running session in
  `~/.claude/sessions/`, with its id on claude.ai when Remote Control is
  connected. Those are the ones marked shared.
- **Login.** The client signs in with the Claude Code login: its access
  token is read from the macOS Keychain (`Claude Code-credentials`) for
  each connection, held in memory only, never logged or stored. Claude Code
  renews it every few hours; a dropped link is rejoined with a fresh read.
- **Joining.** The host asks for the session's newest events, takes the
  permission mode and command list from the latest turn's start, and joins
  after the newest event. The earlier conversation is shown from the local
  transcript, as for any resumed session. (Joining from the beginning would
  replay the stored history, old permission requests included.)
- **Permission requests** reach every client. When another client answers,
  nothing says so directly; the tool call's result arriving withdraws the
  prompt here.
- **Cloud sessions** are the same thing with the worker in a container at
  Anthropic. The host lists the open ones from the service
  (`GET /v1/code/sessions`), and starts one with `POST /v1/code/sessions`,
  naming the account's cloud environment (found in
  `/v1/environment_providers`) and passing the note about the tablet as
  `append_system_prompt`. Nothing on the Mac records them: opening one
  reads its earlier messages from the service's stored events
  (`GET /v1/code/sessions/<id>/events?limit=1000`, newest first; 1000 is
  the most it gives) and shows the last 30 prompts and replies.
- **Sessions run here, with Remote Control** (`host/src/worker.ts`). When
  Claude Code's `remoteControlAtStartup` setting is on, the host also
  becomes the Remote Control worker of each session it runs, through the
  Agent SDK's worker interface (`@anthropic-ai/claude-agent-sdk/bridge`,
  marked alpha). It passes everything the session says to the other
  clients, passes their prompts into the session, asks them permission
  questions alongside the tablet (the first answer counts, the others are
  withdrawn), and takes their interrupt, mode and rename requests. The
  Remote Control id of each session is kept in `~/.config/rm1cc/remote-ids`,
  so picking a session up again reconnects to the same one (`--continue`
  in the terminal starts a new one).
- **Who a prompt is from.** The service classes the sender of each event,
  and a worker run by Claude Code treats a prompt as the user's own only
  when that class is a person using one of Claude's apps. So when the host
  *joins* a session as a client, its prompts are presented to Claude as
  another session's; the host does not try to pass as one of the apps.
  When the host *is* the worker, it decides: tablet input is the user's,
  and so is every prompt from a client signed in with the same login,
  since that is the user in another window. The worker interface hands
  over the message without its sender class, so the host cannot tell
  claude.ai from another program signed in as the user; only a message
  relayed by another Claude session (`isSynthetic`, `inbound_origin`) is
  marked, and is passed on as relayed. Messages whose device signature
  fails a policy the service enforces are dropped by the SDK first.
- **This is not a documented interface.** The endpoints
  (`/v1/code/sessions/{id}/events` and `.../events/stream` on
  `api.anthropic.com`) are the ones Claude's own apps use. A Claude Code or
  service update can change them without notice. If joining fails, the host
  says so and returns to the list; sessions started on the tablet do not
  depend on any of this.

## Known limits

- One tablet at a time, and one session on it.
- Only typed prompts are kept in the prompt history; drawings are not.
- Commands that only print information (`/context`, say) run, but their
  output is not shown on the tablet.
- After waking, the Mac takes up to half a minute to find the tablet again
  over Wi-Fi.
- Not tested: other reMarkable models, other OS versions, hosts other than
  macOS.
