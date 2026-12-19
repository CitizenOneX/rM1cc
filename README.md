# rM1cc

Claude Code on a reMarkable 1.

Claude runs on a Mac, through the Agent SDK on your own Claude subscription
login. The tablet is its screen, pen and buttons: replies are laid out as
pages of text for e-ink, and you answer by handwriting, drawing, writing one
character per stroke, or tapping an on-screen keyboard. It works over the
USB cable, or over Wi-Fi with Tailscale.

It is a personal project for one tablet and one Mac. It has only been run on
a reMarkable 1 with OS 3.29.1.0 and macOS.

| | | |
|:-:|:-:|:-:|
| <img src="docs/img/conversation.png" width="250"> | <img src="docs/img/diagram.png" width="250"> | <img src="docs/img/photo.png" width="250"> |
| A reply: Markdown set as pages of text, no scrolling | A diagram Claude made, shown in the reply | A photograph from the web, in sixteen greys |
| <img src="docs/img/draw.png" width="250"> | <img src="docs/img/strokes.png" width="250"> | <img src="docs/img/keyboard.png" width="250"> |
| Write and sketch a prompt by hand; Claude reads the picture | One character per stroke, with the reference card | Or tap a keyboard. A slash offers commands to tap |
| <img src="docs/img/sessions.png" width="250"> | <img src="docs/img/permission.png" width="250"> | <img src="docs/img/menu.png" width="250"> |
| Resume any Claude Code session on the Mac, or start one | Permission requests and questions become keys | The `...` menu: permission mode, names, earlier prompts |

The pictures are copies of the tablet's framebuffer, not photographs. Session
names from other projects are blurred.

## What it does

- **Reads well on e-ink.** Replies are parsed from Markdown and paginated;
  nothing scrolls. Prose is set in a handwriting-style proportional font,
  code on a fixed grid. Left and Right turn pages.
- **Pictures.** Images Claude names in a reply are shown in place: line art
  in black and white, photographs and shaded diagrams in sixteen greys.
- **Four ways to write.** A big box for handwriting and sketches (sent to
  Claude as a picture), one-character strokes that can be taught your hand,
  a symbol page, and an on-screen keyboard.
- **Sessions.** Resume a session started here, join one that Remote Control
  has connected (and share it with claude.ai and the phone), follow any
  other read-only, or start a new one in a project folder. Name sessions, change permission mode, recall earlier prompts.
- **Start it from the tablet.** Hold two buttons and the Mac starts a
  session; the same hold hands the screen back to the reMarkable interface.
- **Sleep.** The power button, or 20 idle minutes, puts the tablet to
  sleep. Claude carries on working on the Mac and the page is redrawn on
  waking.

The reMarkable's own software is not modified. Its interface is stopped
while a session runs and started again afterwards; everything rm1cc
installs lives in `/home/root/rm1cc`, plus two optional boot services.
`docs/internals.md` has how it works, what is changed on each machine, and
how to get out of trouble.

## Setting up

You need a reMarkable 1 reachable over SSH with a key, a Mac with Node 24 or
newer and Claude Code signed in (`claude` works in a terminal), and a Rust
toolchain with the `armv7-unknown-linux-musleabihf` target to build the
tablet program.

1. Give the tablet an SSH key and an alias. With the tablet on USB (it is
   `10.11.99.1`; the root password is under Settings > Help > Copyrights
   and licenses), install a key in `/home/root/.ssh/authorized_keys` and add
   to `~/.ssh/config`:

   ```
   Host rm1
     HostName 10.11.99.1
     User root
     IdentityFile ~/.ssh/<your key>
     IdentitiesOnly yes
   ```

2. Install the Mac side: `cd host && npm install`.
3. Build and install the tablet side:

   ```
   tools/build-tablet.sh
   tools/deploy.sh rm1cc
   tools/deploy.sh launch
   ```

4. Check: `tools/doctor.sh`. It changes nothing, and says what is missing.
   It also warns if password logins are still allowed on the tablet or
   automatic updates are on; `docs/internals.md` says how to deal with both.
5. Run `./rm1cc`.

rm1cc never uses an API key: `ANTHROPIC_API_KEY` is removed from Claude's
environment, so the session runs on the subscription login.

## Use

```
./rm1cc                        # choose on the tablet, or in the terminal
./rm1cc [--continue] <folder>  # start in that folder
```

With no folder, a start list appears on the tablet and in the terminal.
The tablet shows recent Claude Code sessions on this Mac to resume, a page
at a time, newest first: **Left** and **Right** (or `<` and `>`) turn the
page. **New session** shows the folders to start one in, paged the same
way. Tap an entry; or in the terminal type its number, or any folder. A
resumed session shows where it left off. The folders offered are, in
order: those listed one per line in `~/.config/rm1cc/folders`; those with a
Remote Control server (`claude rc`) running in them; those of recent
sessions. Claude Code's own agent worktrees (`.claude/worktrees`) are left
out of both lists. Avoid picking up a session that is still open
in another window: both would write to the same conversation.

**Remote Control for sessions run here.** When Claude Code's own setting
for it is on (`/config`, "Enable Remote Control for all sessions"), every
session the tablet starts or picks up on the Mac is connected to Remote
Control as well. It then appears on claude.ai and the phone, which can
follow it, write to it, answer its permission requests (the first answer
counts) and stop a turn. What you write there counts as yours, the same as
what you write on the tablet; a message relayed by another Claude session
is marked as relayed. The terminal prints the session's claude.ai address.
If Remote Control cannot be reached, the session runs without it.

**Joining a session someone else runs is different.** In a shared or cloud
session (below), the host is one more client and Claude is told the
tablet's prompts come from "another Claude session". It still acts on
them, but may say so, and will not take a "yes" written on the tablet as
your approval for something it asked about in conversation: give that from
claude.ai, the phone or the terminal. Permission prompts with Allow and
Deny keys are not affected. Why:
[docs/internals.md](docs/internals.md#shared-sessions).

**Cloud sessions.** "Cloud", first on the new-session page, starts a
session that runs at Anthropic (Claude Code on the web) instead of on the
Mac. It cannot see the Mac's files or tools, which suits questions and
learning; the Mac is still needed, as it carries the conversation to the
tablet. The session also appears on claude.ai and the phone, and open cloud
sessions from the last 7 days are on the start list, marked **cloud**.
Opening one of those shows its earlier messages (the last 30), read from
the service. A new one is named for when it began (`cloud-14dec-0312`); "Name this session"
renames it, on claude.ai too. It
needs a cloud environment on the account (claude.ai/code makes one the
first time it is used).

An entry marked **shared** is a session running on this Mac with Remote
Control connected (one started from claude.ai or the phone through
`claude rc`, or a terminal session with `/remote-control` on). Opening it
joins it as one more client: what you write runs there, and you see what
the other clients write and Claude's replies as they happen. Permission
requests go to every client and the first answer counts. Leaving it does
not end it. Two things differ from a session started here: Claude has not
been told it is being read on a tablet, so ask it to show pictures as
Markdown images if it does not; and a drawing is sent the same way but has
not been tried yet. `--join=<id>` in the terminal joins a session by the
id at the end of its claude.ai address. See
[docs/internals.md](docs/internals.md#shared-sessions) for how this works
and what it depends on.

`folder` is a folder on this Mac: Claude runs here, and the tablet is its
screen, pen and buttons. `--continue`
picks up the last conversation there. The tablet's own interface stops while
this runs and comes back when you leave.

To leave: type `/quit` in the terminal, or hold **Left + Right** on the
tablet for two seconds. Never hold Home while the tablet powers on: that
puts it in a recovery mode (blank, no network; hold Power ten seconds, then
press it once).

To sleep: press the **Power** button once; press it again to wake. While
asleep the screen shows the reMarkable's own sleep picture. It also sleeps
after 20 minutes with no touch, stroke or button and nothing new from Claude
(put another number of minutes in `/home/root/rm1cc/idle-minutes` on the
tablet; `0` for never). Claude carries on working on the Mac meanwhile.
On waking the screen is blank under "awake - connecting to the Mac": the
page comes back once the Mac has found the tablet again, which over Wi-Fi
takes up to half a minute.

Check the setup at any time, without changing anything:

```
tools/doctor.sh
```

## On the tablet

| | |
|---|---|
| Left / Right buttons | Turn pages. `2/5 ▶` in the corner means there is more to read |
| **Input**, or the Home button | Open or close the writing panel (it opens ready for drawing) |
| **Stop** | Shown only while Claude is working: stop it. During a prompt, dismiss it (denies a permission request) |
| **...** | Refresh the screen if it has ghosting; find an earlier prompt; name the session; go back to the session list; change the permission mode: Auto, Manual, Accept edits, Plan |

These keys appear once a session is open (not on the start list). A new
session opens with the writing panel already up.

While a panel is open over the bottom of the page, the rows left in view
show the end of the page (the newest text), and the whole page comes back
when the panel closes. A session opened read-only keeps its two keys,
**Back to list** and **Take over**, in the bottom row so nothing is hidden.

The status bar shows the session's name (Claude's summary until you name
it, the repository before that) and the permission mode.

**Earlier prompts** lists the prompts sent before, from any session, newest
first (Left and Right turn the page). Tap one to put it in the writing
panel, where it can be changed or sent as it is. Only typed text is kept
(in `~/.config/rm1cc/prompts` on the Mac): a prompt that was a drawing
alone is not there.

**Name this session** offers `machine-repository-topic` built from Claude's
summary, or a box to write your own with `machine-repository-` already in
it; spaces become hyphens. The machine part is the one line of
`~/.config/rm1cc/machine`, or else the host name. The name is stored the way
`/rename` stores it, so it shows in the list and in other Claude clients.

Written (not drawn) text that starts with a slash is a command: `/rename
[name]`, `/sessions` (back to the list), `/mode`, `/stop`, `/quit`, and any
command the session itself knows, such as a skill or `/compact`.

Sessions start in Auto; `RM1CC_MODE=default` starts them in Manual.

When Claude asks permission or asks a question, the answers appear as keys.
You can also answer in the terminal; whichever comes first counts. A
question's **Other** key lets you write your own answer.

Keys act when you lift off. Hold one for over a second and a half to cancel.

### Writing

- Write one character per stroke in the box: letters on the left (under
  `abc`), digits on the right of the dashed line (under `123`). **Help**
  shows every stroke; the square is where it starts.
- Stroke right for a space, left for backspace, up for shift (twice for caps
  lock). A tap is a full stop. Sending is always the **Send** key, so a
  misread stroke can never send a half-written prompt.
- **Fix**: when a stroke is misread or not read, tap Fix and then the
  character you meant. The text is corrected and the tablet remembers your
  way of drawing it.
- **?123** gives a page of digit and symbol keys.
- **ABC** gives an on-screen keyboard to tap instead. Its keys show
  capitals, as a real keyboard's do; what they type follows **Shift** (once
  for one capital, twice for caps lock, shown at the right of the header).
  Whichever of strokes and keyboard you used last is what opens the next
  time there is text to write.
- The panel opens on a big box for handwriting or a sketch. The key with a
  pencil and a letter stroke switches to one-character strokes; the key with
  a pencil alone switches back. **Send** shows it to Claude along
  with anything you wrote, and the sketch appears in the conversation under
  your prompt.
- Only the pen writes in the box, so you can rest your hand.

The built-in stroke shapes are in `tablet/assets/graffiti.txt`, one line
each. What you teach with Fix is kept on the tablet in
`/home/root/rm1cc/graffiti-user.txt` in the same format; delete a line (or
the file) there to forget it.

### Pictures

Claude is told to show an image by naming it in its reply
(`![what it shows](path or https address)`). The Mac fits it to the page
width and at most 16 rows high and sends it as ordinary rows, so it pages
like text; a picture is kept whole on one page where it fits. PNG, JPEG and
anything else macOS `sips` reads will do, and an image on the web is
downloaded.

A picture with mid-tones (a photograph, a shaded or coloured diagram) is
shown in the screen's sixteen greys. Any refresh that touches a grey
picture uses the slower 16-level waveform, with a flash when the page
turns. Black-on-white line work, and your own drawings, stay pure black
and white and refresh as fast as text. `RM1CC_NO_GREY=1` turns greys off.

## Starting from the tablet

Set up once with `tools/setup-remote-start.sh`, and turn on Remote Login on
the Mac (System Settings > General > Sharing). Then, while the tablet shows
its own interface, hold **Left + Right** for two seconds: a line at the top
says it is asking the Mac, and a few seconds later the start list appears.
Just after power-on the tablet's Wi-Fi and Tailscale take a minute or so to
come up; the line then says it is waiting for the network, and the start
goes ahead when it is ready. The line is drawn over the tablet's own
interface, which keeps working underneath until the session takes the
screen; if the start fails, carry on as usual and the line goes at the next
redraw.
The same hold leaves again, which also ends the program on the Mac. Its
output goes to `~/Library/Logs/rm1cc.log`.

How it works: a small service on the tablet watches the buttons and calls
the Mac over SSH with a key that is allowed to run one command there and
nothing else. The Mac then connects back to the tablet as usual.

Away from the cable, both ends need to be on the same Tailscale network:
`tools/setup-tailscale.sh` installs it on the tablet and prints how to sign
in. Then add the Mac's Tailscale name to `MAC_ADDRS` in
`/home/root/rm1cc/mac.conf` on the tablet as `ts:NAME`, for example
`MAC_ADDRS="10.11.99.2 ts:mac-mini"`.

The tools on the Mac (`doctor.sh`, `deploy.sh`, `use-checkout.sh`, the
setup scripts) find the tablet the same way: the cable first, then the
address it last asked for a session from, then its Tailscale name (`rm1`,
or `RM1CC_TAILNET`). The tablet must be awake.

Both scripts take `--remove`. A reMarkable system update may delete the two
unit files from `/etc/systemd/system`; run the scripts again afterwards.

## In the terminal

Type a prompt and press Enter. Commands: `/mode <default|acceptEdits|plan>`,
`/stop`, `/tablet` (connect the tablet again), `/quit`. Ctrl+C stops Claude;
twice quits.

Without a tablet: `node host/src/console.ts [folder]`.

## Build and deploy

```
tools/build-tablet.sh            # cross-compile the tablet binaries
tools/deploy.sh rm1cc            # copy the renderer to the tablet
tools/deploy.sh launch           # copy the launch script (if it changed)
cd host && npm install           # once
```

Tests: `cd host && npm test`, and in `tablet/`:
`cargo test --lib --target "$(rustc -vV | sed -n 's/host: //p')"`.

### Trying a branch before it is merged

Sessions started from the tablet run the `main` checkout. To try a branch
on the tablet first:

```
tools/use-checkout.sh ../my-branch   # the tablet now runs that worktree
tools/use-checkout.sh --main         # after merging: update main and use it
tools/use-checkout.sh                # which checkout is in use
```

It installs the host's packages if needed, and builds and installs the
tablet program when the checkout's differs from the one on the tablet. It
refuses while a session is open on the tablet.

Useful when something looks wrong:

- `RM1CC_TRACE=1 ./rm1cc` prints every message between Mac and tablet.
- `RM1CC_KEEP_DRAWINGS=<folder>` keeps a copy of each drawing sent.
- `RM1CC_HOST=<ssh alias>` uses a different ssh host (the tablet over Wi-Fi,
  say; untested).
- On the tablet, `/home/root/rm1cc/inject` simulates a finger, the pen or a
  button (`inject touch X Y`, `inject glyph a X Y SIZE`, `inject key right`).

## Layout

```
host/     TypeScript: the Claude session, layout, panels, the link to the tablet
tablet/   Rust: the renderer, handwriting recognition, test tools
tools/    build, deploy, launch (runs on the tablet), doctor, setup scripts
docs/     internals.md, and the pictures above
```

## Licence

MIT; see [LICENSE](LICENSE). The fonts in `tablet/assets/fonts/` are under
the SIL Open Font License; their notices are beside them.

This is a personal project. It is not made or endorsed by Anthropic or by
reMarkable.
