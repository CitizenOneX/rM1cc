# rM1cc — an e-ink client for Claude Code on the reMarkable 1

Status: **M0–M8 built and running on the device (2026-12-13).** Plan approved
2026-12-12; decisions in §1. Sections 4–7 describe what was built, which
differs in places from the original plan; where it does, the reason is given.
How to use it is in `README.md`. What has only been tested with simulated
input, and what is still open, is in §11.

Claims below are marked **[measured]** (read off this device or this Mac today),
**[docs]** (checked against the current Agent SDK docs), or **[expected]**
(from libremarkable/FBInk and general rM1 knowledge; not yet confirmed on this
OS build because confirming means drawing to the screen).

---

## 1. Decisions (settled 2026-12-12)

| # | Question | Decision |
|---|---|---|
| 1 | Disable password SSH now | **Yes. Done** (§3) |
| 2 | Stop xochitl while the renderer runs | **Yes** |
| 3 | Automatic updates | **Off while developing. Done** (§2) |
| 4 | Renderer language | **Rust, static musl.** Toolchain lives on the Projects volume (§8) |
| 5 | Transport | **SSH stdio channel** |
| 6 | Free-writing box | **Explicit Send button; the ink goes to Claude as an image.** No auto-submit, no separate recogniser to start with (§6.3) |

Principle from review: keep it simple first, and add a fallback only when a
real problem shows up.

---

## 2. Device survey (read only)

### System

| Item | Value |
|---|---|
| Model | reMarkable 1.0, i.MX6 SoloLite, 1 core ARMv7 (Cortex-A9), NEON + VFPv3, hard-float |
| CPU frequency | 396 / 792 / 996 MHz, `ondemand` governor |
| RAM | 477 MB total; ~297 MB available with xochitl running; no swap |
| OS | 3.29.1.0 (Codex Linux 6.0.112 "wrynose"), build 20261028104944 |
| Kernel | 5.4.70-v1.6.4-rm10x |
| Userland | glibc 2.43, libstdc++ 6.0.36, Qt 6.10.3, systemd, BusyBox 1.37 |
| Tools present | `evtest`, `fbset`, `rsync`, `scp`, `wget`, `nc`, `systemd-run`. No Python, no `strace`, no package manager, no Toltec/Entware |

All [measured].

### Storage

| Mount | Size | Free | Notes |
|---|---|---|---|
| `/` (mmcblk1p2, ext4, rw) | 228 MB | **12 MB (94% full)** | Active root. Replaced wholesale by OS updates |
| mmcblk1p3 | 244 MB | — | Fallback root (A/B: `active_partition=2`, `fallback_partition=3`) |
| `/home` (mmcblk1p7) | 6.5 GB | **5.8 GB** | Survives updates. Everything of ours lives in `/home/root/rm1cc/` |

### Automatic updates

- As found: `update-engine.service` (binary: `fakeupdateengine_service`) and
  `swupdate.service` enabled and running, no opt-out key in `xochitl.conf`.
- **Now off.** Set `AutoUpdate=false` under `[General]` in `xochitl.conf`
  (with xochitl stopped for the edit). On restart xochitl stopped and
  disabled `update-engine.service` itself, so the OS honours the key. The
  same switch is in the tablet's settings UI; turn it back on there, or set
  the key to `true`, when development is done.
- The setting lives in `/home`, so it should survive an update, but the host
  will check `update-engine` on connect anyway.
- An update writes the other root partition and switches to it: changes under
  `/etc` are lost, `/home` (our binary, `authorized_keys`) is kept.

### Display

| Item | Value |
|---|---|
| Device | `/dev/fb0`, `mxc_epdc_fb` (driver `imx_epdc_fb`), panel firmware `epdc_ES103CS1.fw` |
| Geometry | 1404 × 1872 visible, 1408 × 3840 virtual, stride 2816 bytes |
| Pixel format | 16 bpp RGB565; `rotate` = 1 |
| Refresh | ~47 Hz panel timing; PMIC MAX17135 |
| Owner | xochitl, via Qt plugins `libepaper.so` / `libqsgepaper.so` |

Geometry is [measured]. The update interface is [expected], unchanged from
the standard i.MX EPDC ABI:

- `MXCFB_SEND_UPDATE` = `_IOW('F', 0x2E, struct mxcfb_update_data)`: region,
  waveform mode, update mode (partial/full), marker, temperature, flags.
- `MXCFB_WAIT_FOR_UPDATE_COMPLETE` = `_IOWR('F', 0x2F, struct mxcfb_update_marker_data)`:
  block until a marker finishes; this is how we time refreshes.
- Waveform mode numbers on rM1: `INIT`=0, `DU`=1, `GC16`=2, `GC16_FAST`=3,
  `A2`=4, `GL16`=5, `DU4`=7, `AUTO`=257.
- Flags of interest: force-monochrome (needed for A2/DU on non-binary source
  pixels) and the EPDC's own Y1/Y4 dithering.

**Confirmed on this device in M1** (`testcard`, 2026-12-12):

- `MXCFB_SEND_UPDATE` is accepted with the 72-byte struct (`0x4048462E`);
  `MXCFB_WAIT_FOR_UPDATE_COMPLETE` (`0xC008462F`) works.
- Time from request to refresh complete, partial updates:

  | Waveform (mode) | 960 × 170 patch | 64 × 64 patch |
  |---|---|---|
  | A2 (4) | 148 ms | 146 ms |
  | DU (1) | 324 ms | ~325 ms |
  | GC16 (2) | 865 ms | — |
  | GC16_FAST (3) | 865 ms | — |
  | mode 5 ("GL16") | ~3400 ms | — |
  | GC16 full screen | ~950 ms | — |

- Refresh time does not depend on region size. A2 is more than twice as fast
  as DU, so **A2 is the candidate for ink and key feedback**, subject to how
  its ghosting looks.
- GC16_FAST times the same as GC16 here.
- **Mode 5 takes over three seconds. Do not use it** until we know what the
  panel's waveform file maps it to. The "anti-aliased re-render with GL16"
  idea in §4 is on hold; GC16 partial is the fallback for greys.
- Pen, touch and button mappings in `tablet/src/device.rs` were checked by
  hand at the screen corners.

### Input

All [measured] with `evtest`.

| Device | Node | Axes / keys |
|---|---|---|
| Pen: Wacom I2C Digitizer | `/dev/input/event0` | X 0–20967, Y 0–15725 (landscape-oriented, needs rotating), pressure 0–4095, distance 0–255, tilt ±9000; `BTN_TOOL_PEN`, `BTN_TOOL_RUBBER`, `BTN_TOUCH`, `BTN_STYLUS`, `BTN_STYLUS2` |
| Buttons: gpio-keys | `/dev/input/event1` | `KEY_LEFT`, `KEY_HOME`, `KEY_RIGHT`, `KEY_POWER`, `KEY_WAKEUP` |
| Touch: cyttsp5_mt | `/dev/input/event2` | Multitouch protocol B, 32 slots, X 0–767, Y 0–1023 (needs scaling and, [expected], flipping), pressure and major/minor |

### Network and SSH

- `usb0` 10.11.99.1/29 (Mac gets 10.11.99.2 from `udhcpd`); `wlan0` on the LAN.
- Dropbear v2025.89, socket-activated: `dropbear.socket` listens on **port 22
  on all interfaces**, one `dropbear@.service` per connection.
- Arguments come from `/etc/default/dropbear`, currently
  `DROPBEAR_EXTRA_ARGS=" -B"` (allow blank-password logins). Root password
  login is enabled. No firewall tooling is installed.
- The root password is also stored in plain text in
  `/home/root/.config/remarkable/xochitl.conf` (`DeveloperPassword`); that is
  stock behaviour.

---

## 3. SSH access

### Done

- Dedicated key `~/.ssh/id_ed25519_rm1` (ed25519, no passphrase so the daemon
  can use it unattended), installed in `/home/root/.ssh/authorized_keys`.
- Key-only login confirmed over USB, and over Wi-Fi.
- `Host rm1` alias added to `~/.ssh/config` (`IdentitiesOnly yes`).
- **Password auth disabled** on 2026-12-12 using the procedure below. Both
  the USB and Wi-Fi addresses now offer `publickey` only; key login confirmed
  on both. The original file is kept at `/home/root/rm1cc/dropbear.orig`.

### How password auth was disabled

`/etc/default/dropbear` now reads:

```
DROPBEAR_EXTRA_ARGS=" -s"
```

`-s` disables password logins for everyone; dropping `-B` removes blank
passwords. Socket activation means the next connection picks it up with no
restart. A narrower alternative keeps passwords on USB only: bind the stock
socket to `10.11.99.1:22` and add a second socket/service pair for `wlan0`
with `-s`. I prefer the global `-s`: one line, and the key works on both paths.

Procedure, so a mistake can't lock us out:

1. Keep one SSH session open throughout.
2. Arm an automatic revert before editing:
   `systemd-run --on-active=10min --unit=dropbear-revert cp /home/root/rm1cc/dropbear.orig /etc/default/dropbear`.
3. Edit the file, then open a **new** connection with the key and confirm a
   password attempt is refused.
4. If good, `systemctl stop dropbear-revert.timer`. If not, wait ten minutes.

OS updates reset `/etc`, so password auth comes back after every update. The
host daemon will check the file on each connect and tell you when it has
reverted.

### Recovery over USB if it goes wrong

In order of effort:

1. Key login over USB still works: `-s` only removes passwords.
2. The auto-revert timer above restores the original file.
3. `authorized_keys` broken and password off: boot the fallback root, or let
   an OS update install a fresh root; both restore stock dropbear settings.
   The password still works there.
4. Last resort: i.MX USB recovery mode (hold the middle button while powering
   on, then load a recovery image with `uuu`/`imx_usb` and mount the eMMC).
   I haven't tested this on this device and would rather never need it.

---

## 4. Architecture

```
 Mac mini                                              reMarkable 1
┌──────────────────────────────────────────┐          ┌─────────────────────────────┐
│ rm1cc-host (Node 24, TypeScript)         │          │ rm1cc (Rust, static ARMv7)  │
│                                          │   SSH    │                             │
│  Agent SDK ──► transcript model          │  stdio   │  protocol ─► page store     │
│  query()        │                        │◄────────►│      │                      │
│  canUseTool     ▼                        │ over USB │      ▼                      │
│            layout + pagination ─► pages  │          │  renderer ─► /dev/fb0       │
│            of blocks                     │          │  refresh scheduler (EPDC)   │
│  input router ◄── keys, text, taps       │          │  input: pen, touch, buttons │
│  ink rasteriser ◄── strokes (→ image)    │          │  soft keys, Graffiti, ink   │
│  image pipeline (phase 2)                │          │                             │
└──────────────────────────────────────────┘          └─────────────────────────────┘
```

### Host daemon

- **TypeScript on Node** with `@anthropic-ai/claude-agent-sdk`. The SDK runs
  the Claude Code binary; Claude Code 2.1.345 and Node 24.8 are already on
  this Mac [measured].
- **Auth: your Ultra plan, no API key.** The SDK's Claude Code process uses
  the login already stored by `claude` on this Mac. `ANTHROPIC_API_KEY` is
  unset in this shell and absent from your shell profiles [measured]. The
  daemon will also strip `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from
  the environment it passes to the SDK (`options.env` replaces the subprocess
  environment [docs]) and refuse to continue if the session's init message
  reports an API key as the credential source.
  - Caveat [docs]: the SDK docs say third-party developers may not offer
    claude.ai login in their products and point to API keys. This is your own
    tool on your own machine using your own Claude Code login, which is a
    different situation, but the docs don't spell that case out. M2 is a
    five-minute smoke test that settles whether it works in practice.
- **One long-lived `query()` in streaming-input mode** (prompt is an async
  generator), so we can send follow-ups, `interrupt()`, and
  `setPermissionMode()` mid-session [docs]. `includePartialMessages: true`
  gives token-level stream events for live text.
- **Transcript model → layout → pages.** The host keeps the conversation as a
  list of items (user prompt, assistant text, code, tool call summary, tool
  result summary, image). Layout turns that into fixed-size pages of
  positioned blocks. The tablet never reflows anything.
- **No scrolling.** The transcript is paginated. Sending a prompt jumps to
  the page that holds it; the reply streams in below until that page is
  full, and then nothing moves until you press Right. (The first version
  followed the newest page, but text arrives far faster than it can be
  read.) The status bar shows `2/5 ▶` while there is more to read.

### Tablet renderer

- One process. The main thread owns `/dev/fb0` and does all drawing; reader
  threads feed it host messages, button presses, and pen and touch events.
  Another thread waits for panel refreshes to finish and sends the `ack`, so
  drawing never blocks and the pen and keys stay live during a refresh.
- Runs the latency-sensitive input locally: pen ink, soft-key press
  feedback, handwriting recognition. Everything else is host-driven: the
  host owns the text being written and all layout.

### Text and fonts

MVP uses **one monospaced family (regular + bold) on a cell grid**. Layout
on the host is then integer arithmetic with no font-metric mismatch between
host and tablet. The tablet rasterises glyphs once into a cache.

Settled on the device (M3/M4): the default cell is **28 × 60 px, giving
48 columns × 29 rows** on the full screen (the 14 px cell, 96 × 60, was far
too small to read). The cell width is a runtime setting (`config`), so
other sizes stay available. The fonts are JetBrains Mono **Medium** for
regular and **ExtraBold** for bold: text is drawn 1-bit (no anti-aliasing),
and the heavier weights read better that way. Proportional text for prose is a later
refinement: same protocol, host-side metrics table.

### Markdown

Claude replies in Markdown, and raw `**`, `#` and backticks would be noise on
the page. The host parses each reply (incrementally, as it streams) and the
layout emits styled blocks; the tablet never sees Markdown syntax.

| Markdown | On the page |
|---|---|
| Headings | Bold, larger size for `#`/`##`, blank row above |
| `**bold**`, `*italic*` | Bold; italic shown as underline (one font family in the MVP) |
| `inline code` | Inverted or boxed run, markers removed |
| Fenced code | `code` block: rule above and below, language tag, no wrapping of indentation |
| Lists, nested lists | Hanging indent with `•` / numbers |
| Block quotes | Left bar |
| Links | Link text, underlined; URL dropped unless it is the text |
| Tables | Column-aligned in the cell grid; too wide falls back to one row per record |
| Rules | `rule` block |

While a reply is still streaming, an unclosed marker (a lone `**` or an open
fence) is rendered as if it were closed at the end of the text so far, so
markers never flash on screen and get erased.

### Screen regions (portrait, 1404 × 1872, 48 × 29 cells at the default size)

| Region | Rows | Content |
|---|---|---|
| Status bar | (90 px) | Session state on the left; low battery and page `n/m ▶` on the right |
| Transcript | 27 | One page of the conversation |
| Key row | 2 | Esc, Mode, Refresh, Write |

Two things can cover the lower part of the transcript; the page above is
left as it is, and the hidden rows are redrawn when they go away:

- **A prompt** (permission or question): rule, title, a few lines, answer
  keys. Up to two thirds of the screen.
- **The writing panel**: rule, header, two lines of the text being written,
  a 7-row box (handwriting, or symbol keys) or a 14-row box (drawing), and
  its own key row in place of the usual one.

### Waveform policy

| Content | Waveform | Why |
|---|---|---|
| Pen ink, key-press feedback, cursor | A2 | Fastest black/white transitions, no flash |
| Streaming text, 1-bit glyphs | A2, partial, changed rows only | ~150 ms per update, no flash |
| Images | GC16, partial, on the image rect | 16 real grey levels |
| Page turn | A2 over the whole screen (~215 ms); GC16 full on the first page and every 6th turn (~930 ms) | Speed, with periodic ghost cleanup |
| Idle cleanup | GC16 full after a dirt budget is spent and the pen has been idle ~2 s | Never flashes mid-stroke |

A2 can only move pixels cleanly between pure black and pure white, so
**everything except images is drawn 1-bit, including the page shown by the
GC16 cleanup flash**: grey edge pixels left on the panel become ghosts on
the next A2 update. Anti-aliased text was tried with GC16 and dropped: the
~900 ms per page was not worth a difference that was hard to see. The
"GL16 re-render" idea is dropped too (mode 5 is unusable, see §2).

The refresh scheduler coalesces: stream text is batched per line at a floor
interval (start at 200 ms, tune in M4), an update to a region that is still
refreshing is merged into the next one, and every region keeps a "partial
updates since last GC16" counter that feeds the cleanup budget.

---

## 5. Wire protocol

### Transport

The host runs `ssh rm1 /home/root/rm1cc/launch` and speaks the protocol over
that channel's stdin/stdout.

- Authenticated and encrypted with the key from §3; no new listening port on
  the tablet.
- Identical over USB now and Wi-Fi later; only the `Host` entry changes.
- Lifetime is tied to the connection: if the host or cable goes away the
  renderer sees EOF, says so in the status bar, and exits, which brings
  xochitl back. The host then retries (§9).
- Cost: dropbear encryption on a 1 GHz core. Traffic is a few kB/s of text and
  occasional ~100 kB images, so I expect this to be negligible. M3 measures
  it; the fallback is a TCP socket bound to `10.11.99.1` only.

### Framing

```
u32 LE  length of payload
u8      kind      'J' = UTF-8 JSON message ('B', binary blob, is reserved for images)
u8      flags     reserved
u16 LE  reserved
payload
```

Everything so far is JSON, which keeps the link easy to log:
`RM1CC_TRACE=1` prints every message in both directions.

### Host → tablet

| `t` | Purpose | Key fields |
|---|---|---|
| `hello` | Protocol version | `proto` |
| `config` | Change the text size; answered with a new `hello` | `cell_w` |
| `page` | Replace the whole page | `id`, `status_left`, `status_right`, `blocks[]`, `wf`, `full` (cleanup flash) |
| `patch` | Redraw some rows of the page, and optionally the status bar | `id`, `rows[]`, `status?`, `wf` |
| `panel` | The bottom panel: text, soft keys, optional writing box, optional reference card. Stays until replaced | `top_row`, `blocks[]`, `keys[]`, `ink?`, `card?` |
| `panel_rows` | Redraw text rows of the panel only (the line being written) | `rows[]` |
| `ink` | Act on the drawing the tablet holds | `op`: `undo`, `clear`, `fetch` |
| `learn` | The last stroke was meant to be this character: remember it | `name` |
| `bye` | Clean shutdown | `reason` |

Blocks are `text` (`col`, `row`, lines of styled runs, already wrapped) and
`rule`. A run is `{s, b?, inv?, u?}`. One character is one cell, except a
combining mark, which is drawn over the cell before it. Keys are
`{id, label, col, row, w, h}` on the same grid.

### Tablet → host

| `t` | Purpose | Key fields |
|---|---|---|
| `hello` | Capabilities | `proto`, binary version, screen and cell size, `cols`, `rows`, `os`, `glyphs` (which characters the font has) |
| `ack` | A `page` or `patch` has finished refreshing | `id`, `draw_ms`, `refresh_ms` |
| `key` | Hardware button released | `left`, `right`, `home` |
| `tap` | Soft key tapped (finger or pen) | `key` |
| `glyph` | A handwritten stroke was read | a character, or `space`, `back`, `shift`, `tap`, `?` |
| `learned` | Answer to `learn` | `name`, `ok` |
| `ink` | The drawing changed | `strokes` (count) |
| `strokes` | The drawing, in answer to `fetch` | `w`, `h`, strokes as `x,y,…` |
| `status` | Battery, at start and every minute | `battery`, `charging` |
| `log` | Diagnostics | `msg` |
| `bye` | Leaving | `reason` (`exit chord`, …) |

The host sends one `page` or `patch` at a time and waits for its `ack`;
changes in the meantime are merged into the next one. That paces the stream
to what the panel can show (about 150–350 ms per update) however fast text
arrives.

---

## 6. Input panel

This is not a terminal emulator, so keys map to SDK actions rather than
escape sequences.

### 6.1 Keys

The key row, always present unless the writing panel is open:

| Key | Does |
|---|---|
| Esc | Dismisses an open prompt (a permission request is denied); otherwise interrupts the running turn |
| Mode: … | Cycles the permission mode: default → acceptEdits → plan |
| Refresh | Redraws the screen with a cleanup flash |
| Write | Opens the writing panel (so does the Home button) |

Hardware buttons: Left/Right turn pages, Home toggles the writing panel,
Left+Right held together for 2 s exits to xochitl. Home is never part of a
hold gesture: Home held while the tablet powers on puts the SoC into USB
recovery mode. Power does nothing while the renderer runs (§9).

A key inverts as soon as it is touched and acts on release. Holding it for
more than 1.5 s cancels: the way out of a key touched by mistake.

Not built: the original row of terminal-style keys (Enter, digits, arrows,
Ctrl+C) and prompt history. The prompts have their own answer keys, and the
writing panel has Send, so nothing needed them.

### 6.2 Handwriting (recognised on the tablet)

- A Graffiti-style single-stroke alphabet, recognised with **Protractor**
  (the closed-form $1 variant) with rotation limited to about ±23°. Full
  rotation invariance would merge strokes that differ only in direction:
  space, backspace and "i" are the same line.
- Letters go in the left two thirds of the box, digits in the right third.
  Strokes for space (→), backspace (←) and shift (↑: once for one capital,
  twice for caps lock). A tap is a full stop. There is deliberately no
  stroke for "send": a misread stroke must not be able to send a
  half-written prompt, so sending is always the Send key.
- **Fix** is correction and training in one. After a stroke is misread, or
  not read, tap Fix and then the character it should have been: the host
  puts the text right and the tablet stores that stroke as another template
  for the character, in `/home/root/rm1cc/graffiti-user.txt` (same format as
  the built-in file), loaded at every start.
- **Help** shows every stroke in place of the transcript, drawn from the
  recogniser's own templates, with a square where each stroke starts.
- **Sym** swaps the box for a page of 32 symbol keys. This replaces the
  planned punctuation strokes: simpler, and reliable for code symbols.
- The built-in templates are in `tablet/assets/graffiti.txt`, one line per
  stroke, a few points each, joined by a smooth curve.
- The stroke is inked as you write and rubbed out when it is read. The
  character goes to the host, which owns the text and redraws the input
  rows (a few milliseconds over USB, then one ~150 ms refresh).
- Only the pen writes in the box. A finger or palm there is ignored.

### 6.3 Drawing (goes to Claude as an image)

**Draw** turns the box into a larger canvas. Nothing tries to read it: the
model on the other side can see.

- Keys: **Undo** (last stroke), **Clear**, **Send**. No timer.
- The strokes stay on the tablet, even while the panel shows something
  else, until sent or cleared. Any text written in the other modes goes
  with them.
- **Send** fetches the strokes; the host renders a PNG (black on white,
  cropped to the ink) and sends text and image to Claude as one message.
  `RM1CC_KEEP_DRAWINGS=<folder>` keeps a copy of each.

Changed from the plan: there is no thumbnail chip and no separate confirm
step. The drawing is already in front of you when you press Send, so a
preview of it added nothing. The eraser end of the pen is not handled.

---

## 7. Permission prompts

The SDK's `canUseTool(toolName, input, { signal, suggestions })` callback
fires when a tool call falls through to a prompt, and for `AskUserQuestion`.

- Each call opens a prompt on the tablet and, at the same time, asks in the
  Mac terminal. Whichever answers first wins.
  - Title: `Allow <tool>?`. Body: the Bash command and its description; for
    Edit and Write the file (relative to the working folder) and the first
    lines removed and added; the URL for WebFetch. Long bodies are cut.
  - Keys: **Allow**; **Always** (only when the SDK offers rules for it),
    which allows and applies those rules; **Deny**; **Deny+note**, which
    opens the writing panel so the reason Claude is given can be
    handwritten (closing it without sending shows the question again).
  - On the Mac the same answers are `1`, `2`, `3`, or `3 not that file`.
- `AskUserQuestion`: each option is a full-width key; multi-select options
  toggle, with a **Done** key. **Other: write an answer** opens the writing
  panel; Send returns what was written as the answer (a prompt being
  drafted is put aside and comes back afterwards).
- If `signal` aborts, the prompt closes. Key ids carry the prompt's sequence
  number, so a late tap on an old prompt cannot answer a newer one.
- Calls already allowed by rules or the permission mode never reach the
  callback, so the Mode key always shows the current mode.

---

## 8. Language and toolchain for the tablet (ARMv7)

| | Rust + libremarkable | C++ + FBInk |
|---|---|---|
| Framebuffer / EPDC | rM1 support built in: mmap, update ioctls, waveform enums | The most mature e-ink library; handles many device quirks; actively maintained |
| Input | evdev wrappers for pen, touch and buttons with rM1 rotation handled | None; we write evdev code ourselves |
| Text | Bring a rasteriser (`fontdue` / `ab_glyph`) | Built-in bitmap fonts and TrueType via stb |
| Images | `png` / `image` crates | Built in, including dithering |
| Cross-compile from this Mac | `rustup target add armv7-unknown-linux-musleabihf`, link with `rust-lld`; no sysroot | Needs a GCC cross toolchain and sysroot, in practice a Docker image under colima |
| Linking | Fully static musl binary; independent of the device's glibc and Qt | Dynamic against device glibc 2.43, or a static build that takes more care |
| Safety for a long-running process that parses a protocol and input | Strong | Manual |
| Recognisers ($1/$N), protocol, scheduler | Comfortable: serde, enums, tests on the Mac | Fine, more boilerplate |
| Risk | libremarkable is lightly maintained and predates this 5.4 kernel | FBInk's rM1 path is better trodden; the toolchain is the pain |

**Recommendation: Rust, static musl.** The parts FBInk is best at (text and
image drawing) are parts we want to own anyway, because the host dictates
layout. What we need from a library is small: mmap, two ioctls, three evdev
readers. I'd start on libremarkable for those and keep the door open to
replacing it with ~300 lines of our own if the 5.4 kernel disagrees with it.
A static binary in `/home` is also the best defence against OS updates.
FBInk remains the reference when a waveform behaves unexpectedly; its `fbink`
CLI is a useful second opinion in M1.

Build setup: the Mac's internal disk is short of space, so the toolchain is
installed on the Projects volume at `/Volumes/Projects/Tools/rust`
(`RUSTUP_HOME` and `CARGO_HOME` both there; ~600 MB; Rust 1.100.1, minimal
profile, target `armv7-unknown-linux-musleabihf`). Nothing is in `~/.cargo`
or `~/.rustup` and no shell profile was edited: run
`. /Volumes/Projects/Tools/rust/env.sh` or use the repo's build script, which
sources it. Build output stays in the repo, also on the Projects volume. Logic
that doesn't touch hardware (protocol, layout fixtures, recognisers, refresh
scheduler) gets unit tests that run natively on the Mac, plus a framebuffer
simulator that writes PNGs so layouts can be reviewed without the tablet.

Repo layout:

```
host/      TypeScript daemon, layout, ink rasteriser, image pipeline
tablet/    Rust crate: renderer, input, recognisers
proto/     Message schema and golden fixtures shared by both sides' tests
tools/     deploy script, USB re-enumeration helper, test cards
```

---

## 9. Launching and getting back to xochitl

No Toltec, no launcher install, nothing written to the root filesystem.

- **Start** (from the host): `ssh rm1 /home/root/rm1cc/launch`, which runs the
  renderer as a transient unit:

  ```
  systemctl stop xochitl
  systemd-run --unit=rm1cc --pipe --wait \
      -p ExecStopPost='/bin/systemctl start xochitl' \
      /home/root/rm1cc/rm1cc
  ```

  `ExecStopPost` runs however the renderer ends (clean exit, crash, kill), so
  xochitl always comes back. A clean stop also avoids xochitl's 60 s watchdog,
  which rules out simply pausing it.
- **Return**: hold Left+Right for 2 s, type `/quit` on the Mac, end the
  session with Ctrl+C twice, or stop the host.
- **Start-rate limit.** `xochitl.service` allows 4 starts per 10 minutes.
  One more and the start fails, which runs `remarkable-fail.sh`: normally a
  reboot, but right after an OS update that script can switch to the fallback
  partition. The launcher therefore runs `systemctl reset-failed xochitl`
  before every restart. (Found the hard way on 2026-12-12: repeated test
  runs tripped the limit and the tablet rebooted.)
- **If everything hangs**: hold Power to reboot. Nothing of ours starts at
  boot, so the tablet comes up stock.
- **While xochitl is stopped**, the system leaves the Power button alone
  (`HandlePowerKey=ignore`) [measured], so the renderer handles it: a press
  suspends the tablet the way xochitl does (`systemctl suspend`), as does
  20 minutes with nothing happening. The link to the Mac dies during a
  sleep; the Mac keeps trying and starts the renderer afresh once the
  tablet is back, and the woken renderer keeps the screen for it for a
  minute. The battery level is reported every minute and
  shown in the status bar at 20% or below. USB networking is unaffected.
- **If the link drops** (cable pulled, tablet rebooted), the renderer exits
  and xochitl returns; the host keeps the conversation and retries every
  3–15 s, and the tablet comes back showing it. A renderer that dies within
  10 s three times running is given up on rather than restarted in a loop.
- **Launching from the tablet itself**, with the Mac only as a server, needs
  something persistent on the device. Out of scope for the MVP and I'd ask
  before doing it.

---

## 10. Images (phase 2)

Host side:

1. Decode (PNG, JPEG, and SVG via rasterisation) and convert to linear
   greyscale.
2. Scale to the block's rect; cap at the content area (1404 × ~1650).
3. Contrast-stretch, then dither to 16 levels. Start with Floyd–Steinberg;
   compare against blue-noise ordered dithering on the panel, since ordered
   patterns tend to survive partial refreshes with less crawling.
4. Pack to 4 bpp, compress with zstd, and send as a blob (a full-screen image
   is 1.3 MB raw, typically well under 300 kB compressed).

Tablet side: unpack to RGB565 greys, blit, refresh the rect with GC16.

Sources: image files Claude reads, screenshots, and a `/show <path>` command.
An image block always gets its own rect on a page; text never wraps around it.

---

## 11. Milestones

Each ends with something you can see on the device.

| # | Milestone | Demo | Needs from you |
|---|---|---|---|
| M0 | Toolchain and a read-only probe: static Rust binary prints framebuffer info and live pen/touch/button events mapped to screen pixels. xochitl untouched | Draw on the tablet in xochitl; coordinates scroll past in the Mac terminal | — |
| M1 | Take the screen and give it back: launcher, test card with DU / A2 / GL16 / GC16 patches, measured latency per waveform, button-chord exit | Test card appears; numbers printed; xochitl returns | — |
| M2 | Host skeleton: Agent SDK session on the Ultra login, API key verified absent, streamed text and `canUseTool` on the Mac console | Ask a question in the terminal, approve a Bash call | Confirm `claude` is logged in with Ultra |
| M3 | Protocol and static pages: host lays out a canned transcript, tablet renders it, hardware buttons page | Flip through a multi-page transcript | — |
| M4 | Live streaming: Claude's reply appears on the tablet as it is generated (`console.ts --tablet`); one update in flight at a time, changes coalesced until its `ack` | Type a prompt on the Mac, read the answer on e-ink | — |
| M5 | Soft keys and permission prompts on the tablet | Approve, always-allow and deny tool calls by tap; Esc interrupts | — |
| M6 | Handwriting and the input line | Write and send a prompt with no keyboard | — |
| M7 | Drawing, sent to Claude as an image | Sketch something with a note, send it, Claude answers about it | — |
| M8 | Robustness: reconnect, resume (`--continue`), battery, OS-version check, `tools/doctor.sh` | Pull the cable mid-session, replug, carry on | — |

**All of M0–M8 are built.** M5–M8 were built and tested with nobody at the
tablet, using `inject`, a tool that writes finger, pen and button events to
the tablet's input devices. That exercises everything from the kernel's
input layer up, and each of these was seen working on the device that way:
answering permission prompts and questions by tap, writing a prompt by hand,
sending a drawing that Claude then described, page turning, Esc, the exit
chord, and reconnecting after the link was killed.

What that cannot show, and needs a person:

- **Recognition of real handwriting.** The simulated pen draws the
  templates themselves. Shaky versions of them pass in unit tests, but
  whether your strokes match my shapes is untested. The Fix key is there
  for exactly this: each correction teaches it your version.
- **How ink feels**: latency and whether fast strokes keep up.
- **Palm and finger behaviour** around the keys and the writing box.
- **Ghosting** after long use with the panels opening and closing.

Not built: images in the transcript,
a handwritten note with a denial (deny, then write the follow-up), prompt
history.

Phase 2 ideas: images in the transcript, Wi-Fi (already works by pointing
`RM1CC_HOST` at another ssh alias, untested), on-device launch.

---

## 12. Risks

| Risk | Detail | Mitigation |
|---|---|---|
| Refresh latency | Typical rM1 figures are ~250 ms for DU and ~450 ms or more for GC16 [expected]. Claude streams faster than the panel can show it | Batch per line, coalesce in-flight regions, adapt the batch interval from `ack` timings; pen ink and key feedback never wait on the host |
| Ghosting | Many DU partials leave residue, worst around code blocks and dismissed modals | Per-region dirt counters, GC16 on every Nth page turn and when idle, a manual refresh gesture; tune N in M4 |
| Text quality under DU | DU is black/white only, so streaming text is not anti-aliased | 1-bit glyphs at a 28 px cell in Medium / ExtraBold weights; judged good enough on the device, so no grey re-render |
| EPDC interface on kernel 5.4 | Mode numbers and struct layout are from libraries older than this kernel | M1 test card before anything depends on it; FBInk as a cross-check |
| OS updates | Auto-update is off for now. When one is eventually taken it resets `/etc`, may change the kernel or EPDC behaviour, and re-enables password SSH | Static binary in `/home`; host checks OS version, `update-engine` and dropbear config on every connect |
| CPU | One core at ≤ 996 MHz under `ondemand`; glyph rasterising, zstd and SSH share it with input handling | Glyph cache, 1-bit blits, input on its own thread with priority, measure in M3/M4; a `performance` governor is a runtime-only change to ask you about if needed |
| RAM | 477 MB total, no swap. With xochitl stopped there is ample headroom; the framebuffer mapping is ~10.8 MB | Target under 40 MB resident; cap cached pages and images |
| Root filesystem | 12 MB free | Nothing of ours goes on `/` |
| Subscription auth through the SDK | Works through Claude Code's own login but the docs don't describe this case | M2 settles it early; daemon fails closed rather than falling back to an API key |
| Plan usage limits | A long agentic session draws on the same Ultra limits as your other Claude Code use | Show usage/limit errors on the status bar |
| Handwriting accuracy | Graffiti has a learning curve, and the shapes here are mine, untested against a real hand | The Help card; the Fix key teaches it your strokes; the symbol page covers code symbols; drawing sidesteps recognition by sending an image |
| First touch after start misplaced | The kernel reports a touch axis only when it changes, so a touch repeating an old coordinate arrived without it. Found in testing | The renderer reads the current pen and touch positions when it starts |
| Characters the font lacks | Claude writes maths with characters JetBrains Mono does not have (ẋ, subscript letters) | The tablet reports its font's coverage; the host rewrites what is missing (letter + combining mark, `_i`, `^n`) |
| USB link on the Mac | Today the USB network interface did not appear because the Mac was locked when the tablet was plugged in; macOS ignored the new interface | A small helper re-enumerates the USB device (no sudo); the daemon detects the missing interface and says what to do |
| USB recovery mode by accident | Home held during power-on puts the SoC in serial-download mode: blank to the user, stale image on screen, no network. Happened once in M1 | No hold gestures on Home; recover by holding Power ~10 s, then pressing Power once |
| Being stranded outside xochitl | Renderer hang with no host | `ExecStopPost` restart, disconnected-card timeout, Left+Right exit, reboot always returns to stock |

---

## 13. Changes made outside the repo

On the Mac:

- Created `~/.ssh/id_ed25519_rm1` and `.pub`; appended a `Host rm1` block to
  `~/.ssh/config`; the tablet's host key is in `~/.ssh/known_hosts`.
- Installed Rust under `/Volumes/Projects/Tools/rust` (§8).
- Re-enumerated the tablet's USB connection once so macOS would create the
  network interface (same effect as replugging).

On the tablet:

- `/home/root/.ssh/authorized_keys`: the one new key.
- `/etc/default/dropbear`: `-B` replaced by `-s` (password logins off).
  Original saved as `/home/root/rm1cc/dropbear.orig`.
- `/home/root/.config/remarkable/xochitl.conf`: added `AutoUpdate=false`.
  xochitl was restarted once for this and then disabled
  `update-engine.service` on its own.

- `/home/root/rm1cc/` holds our files and nothing else: `rm1cc` (the
  renderer), `launch`, the test tools `probe`, `testcard` and `inject`, and
  `dropbear.orig`. Strokes taught with Fix go in `graffiti-user.txt` there
  (none yet: the one made while testing was removed).

Nothing is installed on the tablet's system and nothing of ours starts at
boot. Testing with `inject` wrote simulated events to the input devices
while the renderer was running; it leaves nothing behind.

Also on the Mac: `~/.bashrc` line 48 was given a guard so `cd ~/Projects`
only runs in interactive shells started in the home folder (backup at
`~/.bashrc.bak-2026-12-13`); the npm cache for this project is at
`/Volumes/Projects/Tools/npm-cache`.
