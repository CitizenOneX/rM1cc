//! The tablet renderer. Speaks the wire protocol on stdin/stdout, draws
//! pages, and reports button presses. Run through tools/launch.
//!
//! Hold Left+Right together for 2 seconds to exit.

use rm1cc::device::{pen_to_screen, touch_to_screen, KEYS_PATH, PEN_PATH, TOUCH_PATH};
use rm1cc::fb::{Framebuffer, Rect, Surface, UpdateMode, Waveform, WHITE};
use rm1cc::page::{self, Grid};
use rm1cc::proto::{self, Block, HostMsg, PageWaveform, SoftKey, TabletMsg};
use rm1cc::text::{TextRenderer, DEFAULT_CELL_W};
use std::fs::File;
use std::io::{self, Read};
use std::os::fd::AsRawFd;
use std::sync::mpsc;
use std::time::{Duration, Instant};

enum Event {
    Host(HostMsg),
    HostGone(String),
    Key(&'static str),
    /// Finger or pen touched the screen at this point.
    PointerDown(i32, i32),
    PointerUp,
    ExitChord,
}

/// The panel on screen, kept so page turns can redraw it and taps can be
/// matched to keys.
struct Panel {
    top_row: i32,
    blocks: Vec<Block>,
    keys: Vec<SoftKey>,
}

/// A press held longer than this is dropped without a tap: the way out of
/// a key touched by mistake.
const PRESS_CANCEL: Duration = Duration::from_millis(1500);

fn send(msg: &TabletMsg) {
    // If the host has gone, the stdin reader reports it; nothing to do here.
    let _ = proto::write_json(&mut io::stdout().lock(), msg);
}

fn host_reader(tx: mpsc::Sender<Event>) {
    let mut stdin = io::stdin().lock();
    loop {
        match proto::read_frame(&mut stdin) {
            Ok(Some((proto::KIND_JSON, payload))) => match serde_json::from_slice::<HostMsg>(&payload) {
                Ok(msg) => {
                    if tx.send(Event::Host(msg)).is_err() {
                        return;
                    }
                }
                Err(e) => send(&TabletMsg::Log { msg: format!("unreadable message: {e}") }),
            },
            Ok(Some(_)) => {} // blobs are not used yet
            Ok(None) => {
                let _ = tx.send(Event::HostGone("host closed the connection".into()));
                return;
            }
            Err(e) => {
                let _ = tx.send(Event::HostGone(format!("read error: {e}")));
                return;
            }
        }
    }
}

/// Reports Left/Home/Right on release, and Left+Right held for 2 s as the
/// exit chord. A button that took part in a chord attempt is not reported.
fn key_reader(tx: mpsc::Sender<Event>) {
    const LEFT: u16 = 105;
    const HOME: u16 = 102;
    const RIGHT: u16 = 106;
    let Ok(mut keys) = File::open(KEYS_PATH) else { return };
    let (mut left, mut right, mut chorded) = (false, false, false);
    let mut both_since: Option<Instant> = None;
    let mut buf = [0u8; 16 * 16];
    loop {
        if both_since.is_some_and(|t| t.elapsed() >= Duration::from_secs(2)) {
            let _ = tx.send(Event::ExitChord);
            return;
        }
        let mut pfd = libc::pollfd { fd: keys.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        if unsafe { libc::poll(&mut pfd, 1, 100) } <= 0 {
            continue;
        }
        let Ok(n) = keys.read(&mut buf) else { continue };
        for ev in buf[..n].chunks_exact(16) {
            let kind = u16::from_le_bytes([ev[8], ev[9]]);
            let code = u16::from_le_bytes([ev[10], ev[11]]);
            let value = i32::from_le_bytes([ev[12], ev[13], ev[14], ev[15]]);
            if kind != 1 || value == 2 {
                continue;
            }
            let down = value == 1;
            match code {
                LEFT => left = down,
                RIGHT => right = down,
                HOME if !down => {
                    let _ = tx.send(Event::Key("home"));
                }
                _ => {}
            }
            if left && right {
                chorded = true;
                both_since = both_since.or(Some(Instant::now()));
            } else {
                both_since = None;
            }
            if !down && (code == LEFT || code == RIGHT) {
                if !chorded {
                    let _ = tx.send(Event::Key(if code == LEFT { "left" } else { "right" }));
                }
                if !left && !right {
                    chorded = false;
                }
            }
        }
    }
}

/// Reports where the finger (first touch only) or the pen tip goes down, and
/// when it lifts. Movement in between is not reported.
fn pointer_reader(tx: mpsc::Sender<Event>) {
    const EV_SYN: u16 = 0;
    const EV_KEY: u16 = 1;
    const EV_ABS: u16 = 3;
    const BTN_TOUCH: u16 = 330;
    const ABS_MT_SLOT: i32 = 47;
    let (Ok(mut pen), Ok(mut touch)) = (File::open(PEN_PATH), File::open(TOUCH_PATH)) else {
        send(&TabletMsg::Log { msg: "cannot open the pen or touch device; soft keys will not respond".into() });
        return;
    };
    // Pen: raw position, tip down, down already reported.
    let (mut pen_x, mut pen_y, mut pen_tip, mut pen_sent) = (0, 0, false, false);
    // Touch: current slot, slot 0 position, slot 0 in contact, down reported.
    let (mut slot, mut t_x, mut t_y, mut t_on, mut t_sent) = (0, 0, 0, false, false);
    let mut buf = [0u8; 16 * 64];
    loop {
        let mut pfds = [
            libc::pollfd { fd: pen.as_raw_fd(), events: libc::POLLIN, revents: 0 },
            libc::pollfd { fd: touch.as_raw_fd(), events: libc::POLLIN, revents: 0 },
        ];
        if unsafe { libc::poll(pfds.as_mut_ptr(), 2, -1) } <= 0 {
            continue;
        }
        for (i, pfd) in pfds.iter().enumerate() {
            if pfd.revents & libc::POLLIN == 0 {
                continue;
            }
            let is_pen = i == 0;
            let Ok(n) = (if is_pen { pen.read(&mut buf) } else { touch.read(&mut buf) }) else { continue };
            for ev in buf[..n].chunks_exact(16) {
                let kind = u16::from_le_bytes([ev[8], ev[9]]);
                let code = u16::from_le_bytes([ev[10], ev[11]]) as i32;
                let value = i32::from_le_bytes([ev[12], ev[13], ev[14], ev[15]]);
                let event = if is_pen {
                    match (kind, code) {
                        (EV_ABS, 0) => { pen_x = value; None }
                        (EV_ABS, 1) => { pen_y = value; None }
                        (EV_KEY, c) if c == BTN_TOUCH as i32 => { pen_tip = value == 1; None }
                        (EV_SYN, 0) if pen_tip && !pen_sent => {
                            pen_sent = true;
                            let (x, y) = pen_to_screen(pen_x, pen_y);
                            Some(Event::PointerDown(x, y))
                        }
                        (EV_SYN, 0) if !pen_tip && pen_sent => { pen_sent = false; Some(Event::PointerUp) }
                        _ => None,
                    }
                } else {
                    match (kind, code) {
                        (EV_ABS, ABS_MT_SLOT) => { slot = value; None }
                        (EV_ABS, 57) if slot == 0 => { t_on = value >= 0; None }
                        (EV_ABS, 53) if slot == 0 => { t_x = value; None }
                        (EV_ABS, 54) if slot == 0 => { t_y = value; None }
                        (EV_SYN, 0) if t_on && !t_sent => {
                            t_sent = true;
                            let (x, y) = touch_to_screen(t_x, t_y);
                            Some(Event::PointerDown(x, y))
                        }
                        (EV_SYN, 0) if !t_on && t_sent => { t_sent = false; Some(Event::PointerUp) }
                        _ => None,
                    }
                };
                if let Some(e) = event {
                    if tx.send(e).is_err() {
                        return;
                    }
                }
            }
        }
    }
}

/// Redraw one key and refresh it without waiting, so the press shows at once.
fn show_key(fb: &mut Framebuffer, text: &mut TextRenderer, key: &SoftKey, pressed: bool) {
    page::draw_key(fb, text, key, pressed);
    let _ = fb.update(page::key_rect(&Grid::for_renderer(text), key), Waveform::A2, UpdateMode::Partial);
}

fn refresh(fb: &mut Framebuffer, rect: Rect, wf: Waveform, mode: UpdateMode) -> u32 {
    let start = Instant::now();
    match fb.update(rect, wf, mode) {
        Ok(marker) => {
            let _ = fb.wait(marker);
        }
        Err(e) => send(&TabletMsg::Log { msg: format!("refresh failed: {e}") }),
    }
    start.elapsed().as_millis() as u32
}

fn notice(fb: &mut Framebuffer, text: &mut TextRenderer, left: &str) {
    page::draw_status(fb, text, left, "", false);
    refresh(fb, Grid::for_renderer(text).status_rect(), Waveform::Du, UpdateMode::Partial);
}

fn send_hello(text: &TextRenderer) {
    let g = Grid::for_renderer(text);
    send(&TabletMsg::Hello {
        proto: proto::PROTO_VERSION,
        version: env!("CARGO_PKG_VERSION"),
        screen_w: rm1cc::device::SCREEN_W,
        screen_h: rm1cc::device::SCREEN_H,
        cell_w: g.cell_w,
        cell_h: g.cell_h,
        cols: g.cols,
        rows: g.rows,
    });
}

fn run(cell_w: i32) -> io::Result<&'static str> {
    let mut fb = Framebuffer::open()?;
    let mut text = TextRenderer::new(cell_w);

    fb.fill(Rect::SCREEN, WHITE);
    page::draw_status(&mut fb, &mut text, "rm1cc", "waiting for host", false);
    refresh(&mut fb, Rect::SCREEN, Waveform::Gc16, UpdateMode::Full);

    send_hello(&text);

    let (tx, rx) = mpsc::channel();
    let tx2 = tx.clone();
    let tx3 = tx.clone();
    std::thread::spawn(move || host_reader(tx));
    std::thread::spawn(move || key_reader(tx2));
    std::thread::spawn(move || pointer_reader(tx3));

    let mut panel: Option<Panel> = None;
    // Index of the key being pressed, and when the press began.
    let mut pressed: Option<(usize, Instant)> = None;

    for event in rx {
        match event {
            Event::Host(HostMsg::Hello { proto }) => {
                if proto != proto::PROTO_VERSION {
                    notice(&mut fb, &mut text, "host speaks a different protocol version");
                    send(&TabletMsg::Bye { reason: "protocol mismatch" });
                    return Ok("protocol mismatch");
                }
            }
            Event::Host(HostMsg::Config { cell_w }) => {
                text = TextRenderer::new(cell_w);
                // The host lays the panel out again for the new grid.
                panel = None;
                pressed = None;
                send_hello(&text);
            }
            Event::Host(HostMsg::Page { id, status_left, status_right, blocks, wf, full }) => {
                // Anti-aliased greys only when the page waveform can show
                // them. A cleanup flash on a DU/A2 session must stay pure
                // black and white: A2 cannot clear grey pixels, and the page
                // turn after a grey cleanup left them behind as ghosts.
                let antialias = wf == PageWaveform::Gc16;
                let start = Instant::now();
                page::draw_status(&mut fb, &mut text, &status_left, &status_right, antialias);
                page::draw_blocks(&mut fb, &mut text, &blocks, antialias);
                if let Some(p) = &panel {
                    fb.fill(page::panel_rect(&Grid::for_renderer(&text), p.top_row), WHITE);
                    page::draw_panel(&mut fb, &mut text, &p.blocks, &p.keys);
                    pressed = None;
                }
                let draw_ms = start.elapsed().as_millis() as u32;
                let refresh_ms = if full {
                    refresh(&mut fb, Rect::SCREEN, Waveform::Gc16, UpdateMode::Full)
                } else {
                    // A whole-page change with DU or A2 in partial mode only
                    // drives the pixels whose value changed, and leaves the
                    // old page showing through as grey ghosts. Full mode
                    // drives every pixel. GC16 partial is clean as it is.
                    let (waveform, mode) = match wf {
                        PageWaveform::Du => (Waveform::Du, UpdateMode::Full),
                        PageWaveform::A2 => (Waveform::A2, UpdateMode::Full),
                        PageWaveform::Gc16 => (Waveform::Gc16, UpdateMode::Partial),
                    };
                    refresh(&mut fb, Rect::SCREEN, waveform, mode)
                };
                send(&TabletMsg::Ack { id, draw_ms, refresh_ms });
            }
            Event::Host(HostMsg::Patch { id, mut rows, status, wf }) => {
                // Rows under the panel stay covered.
                if let Some(p) = &panel {
                    rows.retain(|r| r.row < p.top_row);
                }
                let antialias = wf == PageWaveform::Gc16;
                let waveform = match wf {
                    PageWaveform::Du => Waveform::Du,
                    PageWaveform::A2 => Waveform::A2,
                    PageWaveform::Gc16 => Waveform::Gc16,
                };
                let start = Instant::now();
                let mut markers = Vec::new();
                // Partial mode: only the pixels that changed are driven, so
                // text appearing on white does not disturb its neighbours.
                if let Some((left, right)) = &status {
                    page::draw_status(&mut fb, &mut text, left, right, antialias);
                    markers.extend(fb.update(Grid::for_renderer(&text).status_rect(), waveform, UpdateMode::Partial).ok());
                }
                if let Some(rect) = page::draw_patch(&mut fb, &mut text, &rows, antialias) {
                    markers.extend(fb.update(rect, waveform, UpdateMode::Partial).ok());
                }
                let draw_ms = start.elapsed().as_millis() as u32;
                for m in markers {
                    let _ = fb.wait(m);
                }
                send(&TabletMsg::Ack { id, draw_ms, refresh_ms: start.elapsed().as_millis() as u32 - draw_ms });
            }
            Event::Host(HostMsg::Panel { top_row, blocks, keys }) => {
                let g = Grid::for_renderer(&text);
                let top_row = top_row.clamp(0, g.rows);
                // Clear whichever is taller, the old panel or the new one.
                let old_top = panel.as_ref().map_or(g.rows, |p| p.top_row);
                let rect = page::panel_rect(&g, old_top.min(top_row));
                fb.fill(rect, WHITE);
                page::draw_panel(&mut fb, &mut text, &blocks, &keys);
                pressed = None;
                panel = (top_row < g.rows).then_some(Panel { top_row, blocks, keys });
                refresh(&mut fb, rect, Waveform::A2, UpdateMode::Full);
            }
            Event::PointerDown(x, y) => {
                let g = Grid::for_renderer(&text);
                let hit = panel.as_ref().and_then(|p| {
                    p.keys.iter().position(|k| {
                        let r = page::key_rect(&g, k);
                        x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h
                    })
                });
                if let (Some(i), Some(p), None) = (hit, &panel, pressed) {
                    show_key(&mut fb, &mut text, &p.keys[i], true);
                    pressed = Some((i, Instant::now()));
                }
            }
            Event::PointerUp => {
                if let (Some((i, since)), Some(p)) = (pressed.take(), &panel) {
                    if let Some(key) = p.keys.get(i) {
                        if since.elapsed() < PRESS_CANCEL {
                            send(&TabletMsg::Tap { key: &key.id });
                        }
                        show_key(&mut fb, &mut text, key, false);
                    }
                }
            }
            Event::Host(HostMsg::Bye { .. }) => return Ok("host said bye"),
            Event::HostGone(why) => {
                notice(&mut fb, &mut text, "host disconnected - returning to reMarkable");
                send(&TabletMsg::Log { msg: why });
                return Ok("host gone");
            }
            Event::Key(key) => send(&TabletMsg::Key { key }),
            Event::ExitChord => {
                notice(&mut fb, &mut text, "returning to reMarkable");
                send(&TabletMsg::Bye { reason: "exit chord" });
                return Ok("exit chord");
            }
        }
    }
    Ok("event channel closed")
}

fn main() {
    unsafe { libc::signal(libc::SIGPIPE, libc::SIG_IGN) };
    // Usage: rm1cc [cell-width-in-pixels]
    let cell_w = std::env::args().nth(1).and_then(|s| s.parse().ok()).unwrap_or(DEFAULT_CELL_W);
    match run(cell_w) {
        Ok(why) => eprintln!("rm1cc: exiting: {why}"),
        Err(e) => {
            eprintln!("rm1cc: failed: {e}");
            std::process::exit(1);
        }
    }
}
