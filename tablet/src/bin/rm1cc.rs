//! The tablet renderer. Speaks the wire protocol on stdin/stdout, draws
//! pages, and reports button presses. Run through tools/launch.
//!
//! Hold Left+Right together for 2 seconds to exit.

use rm1cc::device::{pen_to_screen, touch_to_screen, KEYS_PATH, PEN_PATH, SCREEN_H, SCREEN_W, TOUCH_PATH};
use rm1cc::fb::{Framebuffer, Rect, Surface, UpdateMode, Waiter, Waveform, WHITE};
use rm1cc::graffiti::{Glyph, Recogniser, Zone};
use rm1cc::ink;
use rm1cc::page::{self, Grid};
use rm1cc::proto::{self, Block, HostMsg, InkArea, InkMode, InkOp, PageWaveform, PatchRow, SoftKey, TabletMsg};
use rm1cc::text::{TextRenderer, DEFAULT_CELL_W};
use std::fs::File;
use std::collections::BTreeSet;
use std::io::{self, Read};
use std::os::fd::AsRawFd;
use std::sync::mpsc;
use std::time::{Duration, Instant};

enum Event {
    Host(HostMsg),
    HostGone(String),
    Key(&'static str),
    /// A finger touched the screen at this point, and lifted.
    TouchDown(i32, i32),
    TouchUp,
    /// The pen tip went down, moved while down, and lifted.
    PenDown(i32, i32),
    PenMove(i32, i32),
    PenUp,
    ExitChord,
    /// The power button was pressed and let go, at this moment.
    Power(Instant),
}

/// The panel on screen, kept so page turns can redraw it and taps can be
/// matched to keys.
struct Panel {
    top_row: i32,
    blocks: Vec<Block>,
    keys: Vec<SoftKey>,
    ink: Option<InkArea>,
    card: bool,
    /// Text rows replaced since the panel was sent (`panel_rows`).
    rows: Vec<PatchRow>,
}

/// A page or patch whose refreshes are still running; the waiter thread
/// acknowledges it when they finish.
struct Pending {
    id: u32,
    draw_ms: u32,
    since: Instant,
    markers: Vec<u32>,
}

fn waiter_thread(waiter: Waiter, rx: mpsc::Receiver<Pending>) {
    for p in rx {
        for m in p.markers {
            let _ = waiter.wait(m);
        }
        send(&TabletMsg::Ack { id: p.id, draw_ms: p.draw_ms, refresh_ms: p.since.elapsed().as_millis() as u32 });
    }
}

/// Where taught strokes are kept on the tablet.
const USER_TEMPLATES: &str = "/home/root/rm1cc/graffiti-user.txt";

/// Ink updates are sent to the panel at most this often while the pen moves.
const INK_FLUSH: Duration = Duration::from_millis(16);

/// A press held longer than this is dropped without a tap: the way out of
/// a key touched by mistake.
const PRESS_CANCEL: Duration = Duration::from_millis(1500);
/// A finger touching the keys this soon after the pen wrote is taken for the writing hand.
const PALM_GUARD: Duration = Duration::from_millis(400);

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
    const POWER: u16 = 116;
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
                POWER if !down => {
                    let _ = tx.send(Event::Power(Instant::now()));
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

/// Reports where the finger (first touch only) goes down and when it lifts,
/// and the pen tip going down, every position while it is down, and lifting.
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
    // The kernel only reports an axis when its value changes, so a touch
    // that repeats a coordinate from before we started would arrive
    // without it. Start from the values the kernel already holds.
    let current = |f: &File, axis: u32| -> i32 {
        // EVIOCGABS(axis): read a 24-byte input_absinfo; the value comes first.
        let mut info = [0i32; 6];
        let request = (2u32 << 30) | (24 << 16) | ((b'E' as u32) << 8) | (0x40 + axis);
        unsafe { libc::ioctl(f.as_raw_fd(), request as _, info.as_mut_ptr()) };
        info[0]
    };
    // Pen: raw position, tip down, down already reported.
    let (mut pen_x, mut pen_y, mut pen_tip, mut pen_sent) = (current(&pen, 0), current(&pen, 1), false, false);
    // Touch: current slot, slot 0 position, slot 0 in contact, down reported.
    // Multi-touch positions are kept per slot and need their own query.
    let slot0 = |f: &File, axis: u32| -> i32 {
        // EVIOCGMTSLOTS: the axis code, then one value per slot.
        let mut buf = [0i32; 33];
        buf[0] = axis as i32;
        let request = (2u32 << 30) | ((33 * 4) << 16) | ((b'E' as u32) << 8) | 0x0a;
        unsafe { libc::ioctl(f.as_raw_fd(), request as _, buf.as_mut_ptr()) };
        buf[1]
    };
    let (mut slot, mut t_x, mut t_y, mut t_on, mut t_sent) = (current(&touch, 47), slot0(&touch, 53), slot0(&touch, 54), false, false);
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
                        (EV_SYN, 0) if pen_tip => {
                            let (x, y) = pen_to_screen(pen_x, pen_y);
                            let first = !pen_sent;
                            pen_sent = true;
                            Some(if first { Event::PenDown(x, y) } else { Event::PenMove(x, y) })
                        }
                        (EV_SYN, 0) if !pen_tip && pen_sent => { pen_sent = false; Some(Event::PenUp) }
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
                            Some(Event::TouchDown(x, y))
                        }
                        (EV_SYN, 0) if !t_on && t_sent => { t_sent = false; Some(Event::TouchUp) }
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

/// Draw the panel: text, replaced rows, keys, the writing frame and any
/// drawing. The caller clears the area first.
fn paint_panel(fb: &mut Framebuffer, text: &mut TextRenderer, p: &Panel, drawing: &[Vec<(i32, i32)>], recogniser: &Recogniser) {
    if p.card {
        let g = Grid::for_renderer(text);
        let area = Rect::new(g.margin_x, g.content_top, g.cols * g.cell_w, p.top_row * g.cell_h);
        fb.fill(Rect::new(0, g.status_h, rm1cc::device::SCREEN_W, g.content_top - g.status_h + area.h), WHITE);
        rm1cc::card::draw_card(fb, text, recogniser, area);
    }
    page::draw_panel(fb, text, &p.blocks, &p.keys);
    page::draw_patch(fb, text, &p.rows, false);
    if let Some(area) = &p.ink {
        let g = Grid::for_renderer(text);
        ink::draw_frame(fb, &g, area);
        if area.mode == InkMode::Draw {
            let clip = ink::ink_inner(&g, area);
            for stroke in drawing {
                ink::draw_stroke(fb, stroke, clip);
            }
        }
    }
}

/// Clear and repaint the writing area (after erasing or undoing ink).
fn repaint_ink(fb: &mut Framebuffer, text: &TextRenderer, area: &InkArea, drawing: &[Vec<(i32, i32)>], only: Option<Rect>) {
    let g = Grid::for_renderer(text);
    let clip = ink::ink_inner(&g, area);
    let rect = only.unwrap_or(clip);
    fb.fill(rect, WHITE);
    ink::draw_frame(fb, &g, area);
    if area.mode == InkMode::Draw {
        for stroke in drawing {
            ink::draw_stroke(fb, stroke, clip);
        }
    }
    let _ = fb.update(rect, Waveform::A2, UpdateMode::Partial);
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

/// Minutes without a touch, a stroke, a button or anything new from the Mac
/// before the tablet sleeps. The file holds a number; 0 means never.
const IDLE_FILE: &str = "/home/root/rm1cc/idle-minutes";
const IDLE_MINUTES: u64 = 20;
/// After waking with the link to the Mac gone, how long to keep the screen
/// for the Mac to come back and take it over again.
const REJOIN: Duration = Duration::from_secs(60);

fn idle_limit() -> Option<Duration> {
    let minutes = std::fs::read_to_string(IDLE_FILE).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(IDLE_MINUTES);
    (minutes > 0).then(|| Duration::from_secs(minutes * 60))
}

/// The picture the tablet's own interface shows while asleep.
const SLEEP_PICTURE: &str = "/usr/share/remarkable/suspended.png";

/// Fill the screen with the tablet's own sleep picture. False if it cannot be read.
fn draw_sleep_picture(fb: &mut Framebuffer) -> bool {
    let Ok(file) = File::open(SLEEP_PICTURE) else { return false };
    let mut decoder = png::Decoder::new(file);
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let Ok(mut reader) = decoder.read_info() else { return false };
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let Ok(info) = reader.next_frame(&mut buf) else { return false };
    let n = info.color_type.samples();
    let (w, h) = (info.width as i32, info.height as i32);
    fb.fill(Rect::new(0, 0, SCREEN_W, SCREEN_H), WHITE);
    let (ox, oy) = ((SCREEN_W - w) / 2, (SCREEN_H - h) / 2);
    for y in 0..h {
        let line = &buf[y as usize * info.line_size..];
        for x in 0..w {
            let px = &line[x as usize * n..x as usize * n + n];
            let grey = if n >= 3 { (px[0] as u32 * 30 + px[1] as u32 * 59 + px[2] as u32 * 11) / 100 } else { px[0] as u32 };
            // Over white, where the picture is see-through.
            let alpha = if n == 2 || n == 4 { px[n - 1] as u32 } else { 255 };
            let shown = (grey * alpha + 255 * (255 - alpha)) / 255;
            fb.set(ox + x, oy + y, rm1cc::fb::grey16((shown / 17) as u8));
        }
    }
    true
}

/// How many times the tablet has tried to sleep, whether or not it got
/// there (a second press of the button can turn it back within a second).
fn sleep_attempts() -> u64 {
    let read = |name: &str| std::fs::read_to_string(format!("/sys/power/suspend_stats/{name}")).ok().and_then(|s| s.trim().parse::<u64>().ok()).unwrap_or(0);
    read("success") + read("fail")
}

/// Put the tablet to sleep, as its own interface does, and return when it
/// wakes (the power button). The screen shows the tablet's sleep picture
/// meanwhile. Afterwards the screen is blank but for a status line saying
/// the Mac is being looked for: nothing on the page would answer a tap
/// until the Mac is back. The returned pixels are the page as it was, to
/// show again if the link turns out to have survived.
fn sleep(fb: &mut Framebuffer, text: &mut TextRenderer) -> Vec<u8> {
    let screen = Rect::new(0, 0, SCREEN_W, SCREEN_H);
    let saved = fb.copy(screen);
    let picture = draw_sleep_picture(fb);
    if !picture {
        fb.fill(screen, WHITE);
        page::draw_status(fb, text, "asleep - press the power button to wake", "", false);
    }
    refresh(fb, screen, Waveform::Gc16, UpdateMode::Full);
    send(&TabletMsg::Log { msg: format!("going to sleep{}", if picture { "" } else { " (the tablet's sleep picture could not be read)" }) });
    // For checking by hand what the screen showed while asleep.
    if std::path::Path::new("/tmp/rm1cc-keep-sleep-screen").exists() {
        let _ = std::fs::write("/tmp/rm1cc-asleep.raw", fb.copy(screen));
    }
    // The request returns at once; the sleep itself starts a moment later.
    // It is over when the kernel has counted one more attempt.
    let before = sleep_attempts();
    let asked = std::process::Command::new("systemctl").arg("suspend").status().is_ok_and(|s| s.success());
    let started = Instant::now();
    while asked && sleep_attempts() == before && started.elapsed() < Duration::from_secs(20) {
        std::thread::sleep(Duration::from_millis(100));
    }
    if sleep_attempts() == before {
        send(&TabletMsg::Log { msg: "the tablet did not go to sleep".into() });
    }
    fb.fill(screen, WHITE);
    page::draw_status(fb, text, "awake - connecting to the Mac...", "", false);
    refresh(fb, screen, Waveform::Gc16, UpdateMode::Full);
    send(&TabletMsg::Awake);
    saved
}

fn notice(fb: &mut Framebuffer, text: &mut TextRenderer, left: &str) {
    page::draw_status(fb, text, left, "", false);
    refresh(fb, Grid::for_renderer(text).status_rect(), Waveform::Du, UpdateMode::Partial);
}

fn os_release() -> String {
    std::fs::read_to_string("/etc/os-release")
        .ok()
        .and_then(|s| s.lines().find_map(|l| l.strip_prefix("IMG_VERSION=").map(|v| v.trim_matches('"').to_string())))
        .unwrap_or_default()
}

/// Reports the battery level now and every minute.
fn battery_reporter() {
    let read = |name: &str| std::fs::read_to_string(format!("/sys/class/power_supply/bq27441-0/{name}")).unwrap_or_default();
    loop {
        if let Ok(battery) = read("capacity").trim().parse::<u8>() {
            send(&TabletMsg::Status { battery, charging: read("status").trim() != "Discharging" });
        }
        std::thread::sleep(Duration::from_secs(60));
    }
}

fn send_hello(text: &TextRenderer) {
    let g = Grid::for_renderer(text);
    let os = os_release();
    send(&TabletMsg::Hello {
        proto: proto::PROTO_VERSION,
        version: env!("CARGO_PKG_VERSION"),
        screen_w: rm1cc::device::SCREEN_W,
        screen_h: rm1cc::device::SCREEN_H,
        cell_w: g.cell_w,
        cell_h: g.cell_h,
        cols: g.cols,
        rows: g.rows,
        os: &os,
        glyphs: &text.coverage(),
        prose: &text.prose_advances(),
        prose_bold: rm1cc::text::PROSE_BOLD_EXTRA,
        grey: 4,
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
    std::thread::spawn(battery_reporter);
    let (pending_tx, pending_rx) = mpsc::channel::<Pending>();
    let waiter = fb.waiter()?;
    std::thread::spawn(move || waiter_thread(waiter, pending_rx));

    let mut recogniser = Recogniser::builtin();
    // Strokes the user has taught it (the Fix key), kept across runs.
    match std::fs::read_to_string(USER_TEMPLATES) {
        Ok(text) => {
            // Line by line, so one damaged line does not lose the rest.
            let text: &'static str = Box::leak(text.into_boxed_str());
            for (n, line) in text.lines().enumerate() {
                if let Err(e) = recogniser.add(line) {
                    send(&TabletMsg::Log { msg: format!("{USER_TEMPLATES} line {} ignored: {e}", n + 1) });
                }
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => send(&TabletMsg::Log { msg: format!("{USER_TEMPLATES}: {e}") }),
    }
    // The last stroke that was read, in case the host says what it should have been.
    let mut last_stroke: Option<(Vec<(f32, f32)>, Zone)> = None;
    let mut panel: Option<Panel> = None;
    // Index of the key being pressed, when the press began, and whether the pen (not a finger) did it.
    let mut pressed: Option<(usize, Instant, bool)> = None;
    // When the pen last touched the writing box: a palm landing on the keys just then is not a tap.
    let mut pen_wrote = Instant::now() - PALM_GUARD;
    // The stroke being drawn, the area not yet sent to the panel, and when
    // the last piece was sent.
    let mut stroke: Option<Vec<(i32, i32)>> = None;
    let mut ink_dirty: Option<Rect> = None;
    // The last refresh queued for pen ink, which may still be under way.
    let mut ink_marker: Option<u32> = None;
    let mut ink_flushed = Instant::now();
    // The drawing (draw mode), in screen pixels. Kept until cleared, even
    // while the panel shows something else.
    let mut drawing: Vec<Vec<(i32, i32)>> = Vec::new();
    // Grid rows that show a picture in greys. A2 and DU can neither show
    // greys nor clear them, so any refresh that touches one of these rows
    // uses the 16-level waveform instead.
    let mut grey_rows: BTreeSet<i32> = BTreeSet::new();

    let idle = idle_limit();
    let mut active = Instant::now();
    // When the tablet last woke: button presses from before that are stale
    // (the press that woke it among them).
    let mut woke: Option<Instant> = None;
    // After waking: the screen from before the sleep, shown again as soon
    // as the Mac says anything (the link is alive).
    let mut before_sleep: Option<Vec<u8>> = None;
    loop {
        let event = match rx.recv_timeout(Duration::from_secs(15)) {
            Ok(event) => event,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if idle.is_some_and(|limit| active.elapsed() >= limit) {
                    before_sleep = Some(sleep(&mut fb, &mut text));
                    woke = Some(Instant::now());
                    active = Instant::now();
                }
                continue;
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        };
        active = Instant::now();
        if matches!(event, Event::Host(_)) {
            if let Some(pixels) = before_sleep.take() {
                let screen = Rect::new(0, 0, SCREEN_W, SCREEN_H);
                fb.paste(screen, &pixels);
                refresh(&mut fb, screen, Waveform::Gc16, UpdateMode::Full);
            }
        }
        match event {
            Event::Power(at) => {
                if woke.is_some_and(|w| at < w + Duration::from_secs(1)) {
                    continue;
                }
                before_sleep = Some(sleep(&mut fb, &mut text));
                woke = Some(Instant::now());
                active = Instant::now();
            }
            Event::Host(HostMsg::Ack) => {}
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
                stroke = None;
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
                // Greys leaving the screen need the 16-level refresh as much as greys arriving.
                let had_grey = !grey_rows.is_empty();
                let top_row = panel.as_ref().map_or(i32::MAX, |p| p.top_row);
                grey_rows = blocks
                    .iter()
                    .filter_map(|b| match b {
                        Block::Bits { row, bits } if bits.is_grey() && *row < top_row => Some(*row),
                        _ => None,
                    })
                    .collect();
                let full = full || had_grey || !grey_rows.is_empty();
                if let Some(p) = &panel {
                    fb.fill(page::panel_rect(&Grid::for_renderer(&text), p.top_row), WHITE);
                    paint_panel(&mut fb, &mut text, p, &drawing, &recogniser);
                    pressed = None;
                    stroke = None;
                }
                let draw_ms = start.elapsed().as_millis() as u32;
                let marker = if full {
                    fb.update(Rect::SCREEN, Waveform::Gc16, UpdateMode::Full)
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
                    fb.update(Rect::SCREEN, waveform, mode)
                };
                // The waiter thread acknowledges when the panel has caught
                // up, so the pen and keys stay live during the refresh.
                let _ = pending_tx.send(Pending { id, draw_ms, since: Instant::now(), markers: marker.ok().into_iter().collect() });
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
                // The refreshed area runs from the first changed row to the
                // last: with a grey row anywhere in it, before or after, greys it is.
                let span = rows.iter().map(|r| r.row).min().zip(rows.iter().map(|r| r.row).max());
                let was_grey = span.is_some_and(|(a, b)| grey_rows.range(a..=b).next().is_some());
                for r in &rows {
                    if r.bits.as_ref().is_some_and(|b| b.is_grey()) {
                        grey_rows.insert(r.row);
                    } else {
                        grey_rows.remove(&r.row);
                    }
                }
                let is_grey = span.is_some_and(|(a, b)| grey_rows.range(a..=b).next().is_some());
                let waveform = if was_grey || is_grey { Waveform::Gc16 } else { waveform };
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
                let _ = pending_tx.send(Pending { id, draw_ms, since: Instant::now(), markers });
            }
            Event::Host(HostMsg::Panel { top_row, blocks, keys, ink, card }) => {
                let g = Grid::for_renderer(&text);
                let top_row = top_row.clamp(0, g.rows);
                // Clear whichever is taller, the old panel or the new one.
                let old_top = panel.as_ref().map_or(g.rows, |p| p.top_row);
                // The card fills the page area, so showing or removing it
                // repaints everything below the status bar; the host then
                // sends the page's rows again.
                let had_card = panel.as_ref().is_some_and(|p| p.card);
                let rect = if card || had_card { g.content_rect() } else { page::panel_rect(&g, old_top.min(top_row)) };
                fb.fill(rect, WHITE);
                let new = Panel { top_row, blocks, keys, ink, card, rows: Vec::new() };
                paint_panel(&mut fb, &mut text, &new, &drawing, &recogniser);
                pressed = None;
                stroke = None;
                panel = (top_row < g.rows).then_some(new);
                // A panel drawn over a grey picture: A2 would leave it showing through.
                let first = old_top.min(top_row);
                let over_grey = if card || had_card { !grey_rows.is_empty() } else { grey_rows.range(first..).next().is_some() };
                if card || had_card {
                    grey_rows.clear();
                } else {
                    grey_rows.retain(|&r| r < first);
                }
                let _ = fb.update(rect, if over_grey { Waveform::Gc16 } else { Waveform::A2 }, UpdateMode::Full);
            }
            Event::Host(HostMsg::PanelRows { rows }) => {
                if let Some(p) = &mut panel {
                    if let Some(rect) = page::draw_patch(&mut fb, &mut text, &rows, false) {
                        let _ = fb.update(rect, Waveform::A2, UpdateMode::Partial);
                    }
                    for row in rows {
                        p.rows.retain(|r| r.row != row.row);
                        p.rows.push(row);
                    }
                }
            }
            Event::Host(HostMsg::PanelKeys { keys }) => {
                if let Some(p) = &mut panel {
                    let g = Grid::for_renderer(&text);
                    for key in keys {
                        if let Some(old) = p.keys.iter_mut().find(|k| k.id == key.id) {
                            page::draw_key(&mut fb, &mut text, &key, false);
                            let _ = fb.update(page::key_rect(&g, &key), Waveform::A2, UpdateMode::Partial);
                            *old = key;
                        }
                    }
                }
            }
            Event::Host(HostMsg::Learn { name }) => {
                let line = last_stroke.take().and_then(|(points, zone)| Recogniser::template_line(&name, zone, &points));
                let ok = line.is_some_and(|line| {
                    use std::io::Write;
                    let stored = std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(USER_TEMPLATES)
                        .and_then(|mut f| writeln!(f, "{line}"));
                    if let Err(e) = &stored {
                        send(&TabletMsg::Log { msg: format!("could not save to {USER_TEMPLATES}: {e}") });
                    }
                    // Usable at once even if it could not be saved.
                    recogniser.add(Box::leak(line.into_boxed_str())).is_ok()
                });
                send(&TabletMsg::Learned { name: &name, ok });
            }
            Event::Host(HostMsg::Ink { op }) => {
                let area = panel.as_ref().and_then(|p| p.ink).filter(|a| a.mode == InkMode::Draw);
                match op {
                    InkOp::Fetch => {
                        // Relative to the drawing's own area if it is on
                        // screen, otherwise to the whole screen.
                        let r = area.map_or(Rect::SCREEN, |a| ink::ink_inner(&Grid::for_renderer(&text), &a));
                        let flat: Vec<Vec<i32>> =
                            drawing
                                .iter()
                                // Clamped to the box: ink dragged outside it was never shown.
                                .map(|s| s.iter().flat_map(|p| [(p.0 - r.x).clamp(0, r.w - 1), (p.1 - r.y).clamp(0, r.h - 1)]).collect())
                                .collect();
                        send(&TabletMsg::Strokes { w: r.w, h: r.h, strokes: &flat });
                    }
                    InkOp::Undo | InkOp::Clear => {
                        if op == InkOp::Undo {
                            drawing.pop();
                        } else {
                            drawing.clear();
                        }
                        stroke = None;
                        if let Some(a) = area {
                            repaint_ink(&mut fb, &text, &a, &drawing, None);
                        }
                        send(&TabletMsg::Ink { strokes: drawing.len() });
                    }
                }
            }
            Event::PenDown(x, y) | Event::TouchDown(x, y) => {
                let g = Grid::for_renderer(&text);
                let is_pen = matches!(event, Event::PenDown(..));
                let inside = |r: Rect| x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
                let area = panel.as_ref().and_then(|p| p.ink);
                if area.is_some_and(|a| inside(ink::ink_rect(&g, &a))) {
                    // Only the pen writes; a finger or palm here is ignored.
                    if is_pen {
                        stroke = Some(vec![(x, y)]);
                        pen_wrote = Instant::now();
                        ink_dirty = ink::draw_segment(&mut fb, (x, y), (x, y), ink::ink_inner(&g, &area.unwrap()));
                        ink_flushed = Instant::now() - INK_FLUSH;
                    }
                    continue;
                }
                if !is_pen && (stroke.is_some() || pen_wrote.elapsed() < PALM_GUARD) {
                    continue; // the hand that is writing, not a tap
                }
                let hit = panel.as_ref().and_then(|p| p.keys.iter().position(|k| inside(page::key_rect(&g, k))));
                if let (Some(i), Some(p), None) = (hit, &panel, pressed) {
                    show_key(&mut fb, &mut text, &p.keys[i], true);
                    pressed = Some((i, Instant::now(), is_pen));
                }
            }
            Event::PenMove(x, y) => {
                let (Some(points), Some(area)) = (&mut stroke, panel.as_ref().and_then(|p| p.ink)) else { continue };
                let last = *points.last().unwrap();
                if last == (x, y) {
                    continue;
                }
                points.push((x, y));
                let g = Grid::for_renderer(&text);
                let touched = ink::draw_segment(&mut fb, last, (x, y), ink::ink_inner(&g, &area));
                ink_dirty = ink::union(ink_dirty, touched);
                if ink_flushed.elapsed() >= INK_FLUSH {
                    if let Some(r) = ink_dirty.take() {
                        ink_marker = fb.update(r, Waveform::A2, UpdateMode::Partial).ok().or(ink_marker);
                    }
                    ink_flushed = Instant::now();
                }
            }
            Event::PenUp | Event::TouchUp => {
                let is_pen = matches!(event, Event::PenUp);
                // A finger or palm lifting must not end (or lose) the pen's stroke.
                let finished = if is_pen { stroke.take() } else { None };
                if is_pen && finished.is_some() {
                    pen_wrote = Instant::now();
                }
                if let (Some(points), Some(area)) = (finished, panel.as_ref().and_then(|p| p.ink)) {
                    let unshown = ink_dirty.take();
                    let g = Grid::for_renderer(&text);
                    if area.mode == InkMode::Draw {
                        if let Some(r) = unshown {
                            let _ = fb.update(r, Waveform::A2, UpdateMode::Partial);
                        }
                        drawing.push(points);
                        send(&TabletMsg::Ink { strokes: drawing.len() });
                        continue;
                    }
                    let zone = if points[0].0 < ink::divider_x(&g, &area) { Zone::Letters } else { Zone::Digits };
                    let as_f32: Vec<(f32, f32)> = points.iter().map(|p| (p.0 as f32, p.1 as f32)).collect();
                    let name = match recogniser.recognise(&as_f32, zone) {
                        Glyph::Named(name) => name,
                        Glyph::Tap => "tap",
                        Glyph::Unknown => "?",
                    };
                    send(&TabletMsg::Glyph { name });
                    last_stroke = Some((as_f32, zone));
                    // Rub the stroke out: just the part of the box it crossed.
                    // Its last piece is not shown first, and the refresh of
                    // the piece before is let finish: a refresh over one
                    // still under way is held back where they overlap, and
                    // the stroke would go in two steps.
                    if let Some(m) = ink_marker.take() {
                        let _ = fb.wait(m);
                    }
                    let clip = ink::ink_inner(&g, &area);
                    let mut scratch = rm1cc::fb::NullSurface;
                    if let Some(r) = ink::draw_stroke(&mut scratch, &points, clip) {
                        repaint_ink(&mut fb, &text, &area, &drawing, Some(r));
                    }
                    continue;
                }
                // Only whatever pressed a key (pen or finger) releases it.
                if pressed.is_some_and(|(_, _, by_pen)| by_pen != is_pen) {
                    continue;
                }
                if let (Some((i, since, _)), Some(p)) = (pressed.take(), &panel) {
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
                // After a sleep the link is usually gone, and the Mac is
                // already trying to come back: it starts this program
                // afresh, which ends this one. Keep the screen for it.
                if before_sleep.is_some() {
                    let until = Instant::now() + REJOIN;
                    while let Some(left) = until.checked_duration_since(Instant::now()) {
                        if let Ok(Event::ExitChord) = rx.recv_timeout(left) {
                            notice(&mut fb, &mut text, "returning to reMarkable");
                            return Ok("exit chord");
                        }
                    }
                }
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
