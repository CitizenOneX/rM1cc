//! M1 test card: draws one patch per waveform, times each refresh, then
//! waits for Left+Right held together for 2 seconds (or a timeout) and exits.
//! Run it through tools/launch so xochitl is stopped first and restarted
//! afterwards.
//!
//! Usage: testcard [timeout-seconds]   (default 60)
//!
//! Rows, top to bottom:
//!   1 DU         black/white bars
//!   2 A2         black/white bars
//!   3 mode 5     16-step grey ramp ("GL16" in the libraries; slow and wrong here)
//!   4 GC16       16-step grey ramp
//!   5 GC16_FAST  16-step grey ramp
//!   6 DU x10     small pen-sized squares (average)
//!   7 A2 x10     small pen-sized squares (average)
//! The number to the right of each row is its refresh time in milliseconds.

use rm1cc::device::*;
use rm1cc::fb::*;
use std::fs::File;
use std::io::Read;
use std::os::fd::AsRawFd;
use std::time::{Duration, Instant};

const PATCH_X: i32 = 60;
const PATCH_W: i32 = 960;
const ROW_H: i32 = 170;
const ROW_GAP: i32 = 50;
const TOP: i32 = 90;
const NUM_X: i32 = 1070;

fn row_y(i: i32) -> i32 {
    TOP + i * (ROW_H + ROW_GAP)
}

fn bars(fb: &mut Framebuffer, r: Rect) {
    fb.fill(r, WHITE);
    let mut x = r.x;
    let mut w = 4;
    let mut black = true;
    while x < r.x + r.w {
        if black {
            fb.fill(Rect::new(x, r.y, w.min(r.x + r.w - x), r.h), BLACK);
        }
        x += w;
        black = !black;
        if !black {
            continue;
        }
        w = (w + 4).min(64);
    }
}

fn ramp(fb: &mut Framebuffer, r: Rect) {
    let step = r.w / 16;
    for i in 0..16 {
        fb.fill(Rect::new(r.x + i * step, r.y, step, r.h), grey16(i as u8));
    }
}

/// Seven-segment digits, since there is no font yet.
fn draw_number(fb: &mut Framebuffer, x: i32, y: i32, value: u32) -> Rect {
    const SEGS: [u8; 10] = [0x3F, 0x06, 0x5B, 0x4F, 0x66, 0x6D, 0x7D, 0x07, 0x7F, 0x6F];
    let (w, h, t) = (44, 88, 10);
    let text = value.to_string();
    let total = Rect::new(x, y, text.len() as i32 * (w + 16), h);
    fb.fill(total, WHITE);
    for (i, ch) in text.bytes().enumerate() {
        let s = SEGS[(ch - b'0') as usize];
        let ox = x + i as i32 * (w + 16);
        let half = h / 2;
        let seg = [
            Rect::new(ox, y, w, t),                 // a top
            Rect::new(ox + w - t, y, t, half),      // b upper right
            Rect::new(ox + w - t, y + half, t, half), // c lower right
            Rect::new(ox, y + h - t, w, t),         // d bottom
            Rect::new(ox, y + half, t, half),       // e lower left
            Rect::new(ox, y, t, half),              // f upper left
            Rect::new(ox, y + half - t / 2, w, t),  // g middle
        ];
        for (bit, rect) in seg.iter().enumerate() {
            if s & (1 << bit) != 0 {
                fb.fill(*rect, BLACK);
            }
        }
    }
    total
}

fn timed(fb: &mut Framebuffer, r: Rect, wf: Waveform, mode: UpdateMode) -> std::io::Result<u32> {
    let start = Instant::now();
    let marker = fb.update(r, wf, mode)?;
    fb.wait(marker)?;
    Ok(start.elapsed().as_millis() as u32)
}

fn show_ms(fb: &mut Framebuffer, row: i32, ms: u32) {
    let r = draw_number(fb, NUM_X, row_y(row) + 40, ms);
    if let Ok(m) = fb.update(r, Waveform::Du, UpdateMode::Partial) {
        let _ = fb.wait(m);
    }
}

fn small_squares(fb: &mut Framebuffer, row: i32, wf: Waveform) -> std::io::Result<u32> {
    let mut total = 0;
    for i in 0..10 {
        let r = Rect::new(PATCH_X + i * 96, row_y(row) + 50, 64, 64);
        fb.fill(r, BLACK);
        total += timed(fb, r, wf, UpdateMode::Partial)?;
    }
    Ok(total / 10)
}

/// Wait for Left and Right held together for 2 seconds, or the timeout.
///
/// Home is deliberately not part of the exit gesture: Home held while the
/// tablet powers on selects the SoC's USB recovery mode, so nobody should be
/// holding it if anything goes wrong and the device restarts.
fn wait_for_exit_chord(timeout: Duration) -> &'static str {
    const KEY_LEFT: u16 = 105;
    const KEY_RIGHT: u16 = 106;
    let Ok(mut keys) = File::open(KEYS_PATH) else { return "no key device" };
    let deadline = Instant::now() + timeout;
    let (mut left, mut right) = (false, false);
    let mut both_since: Option<Instant> = None;
    let mut buf = [0u8; 16 * 16];
    loop {
        if let Some(t) = both_since {
            if t.elapsed() >= Duration::from_secs(2) {
                return "left+right held";
            }
        }
        if Instant::now() >= deadline {
            return "timeout";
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
            if kind != 1 {
                continue;
            }
            match code {
                KEY_LEFT => left = value != 0,
                KEY_RIGHT => right = value != 0,
                _ => {}
            }
            both_since = if left && right { both_since.or(Some(Instant::now())) } else { None };
        }
    }
}

fn run(timeout: u64) -> std::io::Result<()> {
    let mut fb = Framebuffer::open()?;

    fb.fill(Rect::SCREEN, WHITE);
    let ms = timed(&mut fb, Rect::SCREEN, Waveform::Gc16, UpdateMode::Full)?;
    println!("update ioctl layout: {:?}", fb.update_abi().unwrap());
    println!("GC16 full-screen clear: {ms} ms");

    let rows: [(&str, Waveform, bool); 5] = [
        ("DU bars", Waveform::Du, false),
        ("A2 bars", Waveform::A2, false),
        ("mode 5 ramp", Waveform::Gl16, true),
        ("GC16 ramp", Waveform::Gc16, true),
        ("GC16_FAST ramp", Waveform::Gc16Fast, true),
    ];
    for (i, (name, wf, is_ramp)) in rows.iter().enumerate() {
        let r = Rect::new(PATCH_X, row_y(i as i32), PATCH_W, ROW_H);
        if *is_ramp { ramp(&mut fb, r) } else { bars(&mut fb, r) }
        match timed(&mut fb, r, *wf, UpdateMode::Partial) {
            Ok(ms) => {
                println!("row {}: {name:<15} {PATCH_W}x{ROW_H} partial: {ms} ms", i + 1);
                show_ms(&mut fb, i as i32, ms);
            }
            Err(e) => println!("row {}: {name:<15} FAILED: {e}", i + 1),
        }
    }
    for (row, name, wf) in [(5, "DU 64x64 x10", Waveform::Du), (6, "A2 64x64 x10", Waveform::A2)] {
        match small_squares(&mut fb, row, wf) {
            Ok(ms) => {
                println!("row {}: {name:<15} average: {ms} ms", row + 1);
                show_ms(&mut fb, row, ms);
            }
            Err(e) => println!("row {}: {name:<15} FAILED: {e}", row + 1),
        }
    }

    println!("card drawn. Hold Left+Right together for 2 s to return to xochitl (auto-exit after {timeout} s).");
    let why = wait_for_exit_chord(Duration::from_secs(timeout));
    println!("exiting: {why}");
    Ok(())
}

fn main() {
    unsafe { libc::signal(libc::SIGPIPE, libc::SIG_DFL) };
    let timeout: u64 = std::env::args().nth(1).and_then(|s| s.parse().ok()).unwrap_or(60);
    if let Err(e) = run(timeout) {
        println!("testcard failed: {e}");
        std::process::exit(1);
    }
}
