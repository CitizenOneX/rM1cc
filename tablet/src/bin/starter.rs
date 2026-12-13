//! Runs on the tablet all the time (a systemd service) while the tablet's own
//! interface has the screen. Holding Left+Right for 2 seconds, the same
//! gesture that leaves the client, asks the Mac to start a session here by
//! running /home/root/rm1cc/nudge. A line at the top of the screen says what
//! is happening, since the Mac takes a few seconds to answer.
//!
//! It only reads the buttons; the tablet's own interface still sees them.

use rm1cc::device::*;
use rm1cc::fb::*;
use rm1cc::text::{Style, TextRenderer};
use std::fs::File;
use std::io::Read;
use std::os::fd::AsRawFd;
use std::process::Command;
use std::time::{Duration, Instant};

const NUDGE: &str = "/home/root/rm1cc/nudge";
const HOLD: Duration = Duration::from_secs(2);

fn client_running() -> bool {
    Command::new("systemctl").args(["is-active", "--quiet", "rm1cc"]).status().is_ok_and(|s| s.success())
}

/// A line of white-on-black text across the top of the screen.
fn banner(text: &str) {
    let Ok(mut fb) = Framebuffer::open() else { return };
    let mut t = TextRenderer::new(24);
    let bar = Rect::new(0, 0, SCREEN_W, t.cell_h() + 16);
    fb.fill(bar, BLACK);
    t.draw(&mut fb, 20, 8, text, Style { bold: true, inverse: true, ..Style::default() }, false);
    let _ = fb.update(bar, Waveform::Du, UpdateMode::Partial);
}

/// Asks the Mac for a session. Just after power-on the tablet's network may
/// not be up yet (the nudge exits 3): keep asking for a while.
fn start() {
    const NOT_READY: i32 = 3;
    const WAIT: Duration = Duration::from_secs(90);
    let began = Instant::now();
    banner("Asking the Mac for a Claude session...");
    loop {
        match Command::new(NUDGE).output() {
            Ok(out) if out.status.success() => {
                println!("starter: {}", String::from_utf8_lossy(&out.stdout).trim());
                banner("The Mac is starting a session...");
            }
            Ok(out) if out.status.code() == Some(NOT_READY) && began.elapsed() < WAIT => {
                banner("Waiting for the tablet's network to come up...");
                std::thread::sleep(Duration::from_secs(3));
                continue;
            }
            Ok(out) => {
                eprintln!("starter: nudge failed: {}", String::from_utf8_lossy(&out.stderr).trim());
                banner("Could not reach the Mac.");
            }
            Err(e) => {
                eprintln!("starter: {NUDGE}: {e}");
                banner("Claude start is not set up (no nudge script).");
            }
        }
        return;
    }
}

fn main() {
    const LEFT: u16 = 105;
    const RIGHT: u16 = 106;
    let mut keys = match File::open(KEYS_PATH) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("starter: {KEYS_PATH}: {e}");
            std::process::exit(1);
        }
    };
    let (mut left, mut right) = (false, false);
    // When both buttons went down, if the client was not running at that
    // moment: holding on after leaving the client must not start it again.
    let mut both_since: Option<Instant> = None;
    let mut buf = [0u8; 16 * 16];
    loop {
        if both_since.is_some_and(|t| t.elapsed() >= HOLD) {
            both_since = None;
            if !client_running() {
                start();
            }
        }
        // Block while nothing is held; tick while timing a hold.
        let wait = if both_since.is_some() { 100 } else { -1 };
        let mut pfd = libc::pollfd { fd: keys.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        if unsafe { libc::poll(&mut pfd, 1, wait) } <= 0 {
            continue;
        }
        let Ok(n) = keys.read(&mut buf) else {
            std::thread::sleep(Duration::from_secs(1));
            continue;
        };
        for ev in buf[..n].chunks_exact(16) {
            let kind = u16::from_le_bytes([ev[8], ev[9]]);
            let code = u16::from_le_bytes([ev[10], ev[11]]);
            let value = i32::from_le_bytes([ev[12], ev[13], ev[14], ev[15]]);
            if kind != 1 || value == 2 {
                continue;
            }
            match code {
                LEFT => left = value == 1,
                RIGHT => right = value == 1,
                _ => continue,
            }
            if !(left && right) {
                both_since = None;
            } else if both_since.is_none() && !client_running() {
                both_since = Some(Instant::now());
            }
        }
    }
}
