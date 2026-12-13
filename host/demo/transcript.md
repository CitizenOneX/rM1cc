<!-- user -->
Why does my Rust build for the tablet need musl, and what does the launcher do?

<!-- assistant -->
## Short answer

A **static musl binary** carries its own C library, so it keeps working when a reMarkable OS update replaces *everything* on the root partition. A binary linked against the tablet's glibc could break after any update.

### What the launcher does

1. Stops `xochitl`, the stock interface, so it releases the display.
2. Runs our renderer as a *transient* systemd unit: nothing is written to the root filesystem.
3. Restarts `xochitl` however the renderer ends: clean exit, crash or kill.

> Hold **Left + Right** for two seconds to leave. Home is never part of a hold gesture, because Home held at power-on selects USB recovery mode.

### The important line

```sh
systemd-run --unit=rm1cc --pipe --wait --collect \
    -p ExecStopPost='/bin/sh -c "systemctl reset-failed xochitl; systemctl --no-block start xochitl"' \
    /home/root/rm1cc/rm1cc
```

The `reset-failed` matters. `xochitl.service` allows only 4 starts per 10 minutes; one more and its failure handler reboots the tablet.

### Waveforms measured on this panel

| Waveform | Time | Use |
|---|---|---|
| A2 | 147 ms | Ink, key feedback |
| DU | 325 ms | Streaming text |
| GC16 | 865 ms | Images, cleanup |
| Mode 5 | 3400 ms | Never |

---

Things still to build:

- Soft keys and permission prompts
  - Allow once
  - Always allow
  - Deny, with an optional note
- The Graffiti zone
- The free-writing box, sent to Claude as an image

<!-- user -->
Show me how input events are decoded.

<!-- assistant -->
The kernel's `struct input_event` on 32-bit ARM is **16 bytes**: two 32-bit time fields, then `type`, `code` and `value`. musl's own struct uses 64-bit time and does not match, so the bytes are decoded by hand:

```rust
fn decode(b: &[u8]) -> Event {
    Event {
        kind: u16::from_le_bytes([b[8], b[9]]),
        code: u16::from_le_bytes([b[10], b[11]]),
        value: i32::from_le_bytes([b[12], b[13], b[14], b[15]]),
    }
}
```

Pen coordinates arrive in digitizer units and are rotated into portrait pixels:

```rust
pub fn pen_to_screen(raw_x: i32, raw_y: i32) -> (i32, i32) {
    let x = raw_y * (SCREEN_W - 1) / PEN_RAW_Y_MAX;
    let y = (PEN_RAW_X_MAX - raw_x) * (SCREEN_H - 1) / PEN_RAW_X_MAX;
    (x, y)
}
```

A few details worth knowing:

1. The digitizer is mounted landscape, so raw X runs *up* the long edge.
2. The touch panel is rotated 180° relative to the screen.
3. Hover samples arrive before the pen touches; `BTN_TOUCH` marks real contact.

That is everything the probe from milestone M0 prints. The mapping was checked by hand at three corners of the screen with both the pen and a finger, and the three hardware buttons report as `LEFT`, `HOME` and `RIGHT`.

## Longer reference text

This paragraph exists to push the demo onto another page and to show how ordinary prose wraps on a 96-column grid. E-ink rewards restraint: every refresh costs between a seventh of a second and most of a second, and partial refreshes leave faint ghosts that only a full flash removes. So the client never scrolls. It lays the conversation out as fixed pages, fills the last page as the reply streams in, and starts a new page when the current one is full.

Paging is done with the hardware buttons. The left button goes back, the right button goes forward, and the status bar at the top always shows which page you are on. Every few page turns the whole screen flashes once to clear accumulated ghosting; the rest of the time a page turn is a single quiet update.

The same layout engine will serve live sessions. As text arrives from Claude it is parsed as Markdown, wrapped to the grid and sent to the tablet as styled rows, so asterisks, pound signs and backticks never appear on screen. An unfinished marker in a half-arrived reply is treated as if it were closed at the end of the text so far.

- Bold text is drawn with the bold face.
- *Emphasis* is underlined, because the MVP ships one font family.
- `inline code` is drawn inverted.
- Links such as [the plan](PLAN.md) are underlined and the address is dropped.

End of the demo transcript.
