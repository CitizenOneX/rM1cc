//! The tablet renderer. Speaks the wire protocol on stdin/stdout, draws
//! pages, and reports button presses. Run through tools/launch.
//!
//! Hold Left+Right together for 2 seconds to exit.

use rm1cc::device::KEYS_PATH;
use rm1cc::fb::{Framebuffer, Rect, Surface, UpdateMode, Waveform, WHITE};
use rm1cc::page::{self, COLS, ROWS};
use rm1cc::proto::{self, HostMsg, PageWaveform, TabletMsg};
use rm1cc::text::{TextRenderer, CELL_H, CELL_W};
use std::fs::File;
use std::io::{self, Read};
use std::os::fd::AsRawFd;
use std::sync::mpsc;
use std::time::{Duration, Instant};

enum Event {
    Host(HostMsg),
    HostGone(String),
    Key(&'static str),
    ExitChord,
}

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
    refresh(fb, page::STATUS_RECT, Waveform::Du, UpdateMode::Partial);
}

fn run() -> io::Result<&'static str> {
    let mut fb = Framebuffer::open()?;
    let mut text = TextRenderer::new();

    fb.fill(Rect::SCREEN, WHITE);
    page::draw_status(&mut fb, &mut text, "rm1cc", "waiting for host", false);
    refresh(&mut fb, Rect::SCREEN, Waveform::Gc16, UpdateMode::Full);

    send(&TabletMsg::Hello {
        proto: proto::PROTO_VERSION,
        version: env!("CARGO_PKG_VERSION"),
        screen_w: rm1cc::device::SCREEN_W,
        screen_h: rm1cc::device::SCREEN_H,
        cell_w: CELL_W,
        cell_h: CELL_H,
        cols: COLS,
        rows: ROWS,
    });

    let (tx, rx) = mpsc::channel();
    let tx2 = tx.clone();
    std::thread::spawn(move || host_reader(tx));
    std::thread::spawn(move || key_reader(tx2));

    for event in rx {
        match event {
            Event::Host(HostMsg::Hello { proto }) => {
                if proto != proto::PROTO_VERSION {
                    notice(&mut fb, &mut text, "host speaks a different protocol version");
                    send(&TabletMsg::Bye { reason: "protocol mismatch" });
                    return Ok("protocol mismatch");
                }
            }
            Event::Host(HostMsg::Page { id, status_left, status_right, blocks, wf, full }) => {
                let antialias = full || wf == PageWaveform::Gc16;
                let start = Instant::now();
                page::draw_status(&mut fb, &mut text, &status_left, &status_right, antialias);
                page::draw_blocks(&mut fb, &mut text, &blocks, antialias);
                let draw_ms = start.elapsed().as_millis() as u32;
                let refresh_ms = if full {
                    refresh(&mut fb, Rect::SCREEN, Waveform::Gc16, UpdateMode::Full)
                } else {
                    let waveform = match wf {
                        PageWaveform::Du => Waveform::Du,
                        PageWaveform::A2 => Waveform::A2,
                        PageWaveform::Gc16 => Waveform::Gc16,
                    };
                    refresh(&mut fb, Rect::SCREEN, waveform, UpdateMode::Partial)
                };
                send(&TabletMsg::Ack { id, draw_ms, refresh_ms });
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
    match run() {
        Ok(why) => eprintln!("rm1cc: exiting: {why}"),
        Err(e) => {
            eprintln!("rm1cc: failed: {e}");
            std::process::exit(1);
        }
    }
}
