//! M0 read-only probe: prints framebuffer geometry, then live pen, touch and
//! button events mapped to screen pixels. Opens everything read-only and
//! never draws, so it is safe to run while xochitl owns the display.
//!
//! Usage: probe [seconds]   (default 20)

use rm1cc::device::*;
use std::fs::File;
use std::io::Read;
use std::os::fd::AsRawFd;
use std::time::{Duration, Instant};

const FBIOGET_VSCREENINFO: u32 = 0x4600;
const FBIOGET_FSCREENINFO: u32 = 0x4602;

#[repr(C)]
#[derive(Default, Debug)]
struct Bitfield {
    offset: u32,
    length: u32,
    msb_right: u32,
}

#[repr(C)]
#[derive(Default)]
struct VarScreenInfo {
    xres: u32,
    yres: u32,
    xres_virtual: u32,
    yres_virtual: u32,
    xoffset: u32,
    yoffset: u32,
    bits_per_pixel: u32,
    grayscale: u32,
    red: Bitfield,
    green: Bitfield,
    blue: Bitfield,
    transp: Bitfield,
    nonstd: u32,
    activate: u32,
    height: u32,
    width: u32,
    accel_flags: u32,
    pixclock: u32,
    left_margin: u32,
    right_margin: u32,
    upper_margin: u32,
    lower_margin: u32,
    hsync_len: u32,
    vsync_len: u32,
    sync: u32,
    vmode: u32,
    rotate: u32,
    colorspace: u32,
    reserved: [u32; 4],
}

/// 32-bit ARM layout of `struct fb_fix_screeninfo` (68 bytes).
#[repr(C)]
struct FixScreenInfo {
    id: [u8; 16],
    smem_start: u32,
    smem_len: u32,
    type_: u32,
    type_aux: u32,
    visual: u32,
    xpanstep: u16,
    ypanstep: u16,
    ywrapstep: u16,
    line_length: u32,
    mmio_start: u32,
    mmio_len: u32,
    accel: u32,
    capabilities: u16,
    reserved: [u16; 2],
}

fn print_fb() {
    let fb = match File::open(FB_PATH) {
        Ok(f) => f,
        Err(e) => {
            println!("fb: cannot open {FB_PATH}: {e}");
            return;
        }
    };
    let mut var = VarScreenInfo::default();
    let mut fix: FixScreenInfo = unsafe { std::mem::zeroed() };
    let rv = unsafe { libc::ioctl(fb.as_raw_fd(), FBIOGET_VSCREENINFO as _, &mut var) };
    let rf = unsafe { libc::ioctl(fb.as_raw_fd(), FBIOGET_FSCREENINFO as _, &mut fix) };
    if rv != 0 || rf != 0 {
        println!("fb: ioctl failed: {}", std::io::Error::last_os_error());
        return;
    }
    let id = String::from_utf8_lossy(&fix.id);
    println!("fb: id={}", id.trim_end_matches('\0'));
    println!(
        "fb: visible {}x{}  virtual {}x{}  offset {},{}",
        var.xres, var.yres, var.xres_virtual, var.yres_virtual, var.xoffset, var.yoffset
    );
    println!(
        "fb: {} bpp  grayscale={}  rotate={}  r={}/{} g={}/{} b={}/{}",
        var.bits_per_pixel,
        var.grayscale,
        var.rotate,
        var.red.length,
        var.red.offset,
        var.green.length,
        var.green.offset,
        var.blue.length,
        var.blue.offset
    );
    // The driver reports the physical size as -1 (unset), so it is not printed.
    println!(
        "fb: line_length={} bytes  smem_len={} bytes ({:.1} MB)",
        fix.line_length,
        fix.smem_len,
        fix.smem_len as f64 / 1048576.0
    );
}

const EV_SYN: u16 = 0;
const EV_KEY: u16 = 1;
const EV_ABS: u16 = 3;
const SYN_REPORT: u16 = 0;

const ABS_X: u16 = 0;
const ABS_Y: u16 = 1;
const ABS_PRESSURE: u16 = 24;
const ABS_MT_SLOT: u16 = 47;
const ABS_MT_POSITION_X: u16 = 53;
const ABS_MT_POSITION_Y: u16 = 54;
const ABS_MT_TRACKING_ID: u16 = 57;

const BTN_TOOL_PEN: u16 = 320;
const BTN_TOOL_RUBBER: u16 = 321;
const BTN_TOUCH: u16 = 330;

/// The kernel's `struct input_event` on 32-bit ARM is 16 bytes: two 32-bit
/// time fields, then type, code, value. musl's libc struct uses 64-bit time
/// and does not match, so events are decoded by hand.
const EVENT_SIZE: usize = 16;

struct Event {
    kind: u16,
    code: u16,
    value: i32,
}

fn decode(b: &[u8]) -> Event {
    Event {
        kind: u16::from_le_bytes([b[8], b[9]]),
        code: u16::from_le_bytes([b[10], b[11]]),
        value: i32::from_le_bytes([b[12], b[13], b[14], b[15]]),
    }
}

#[derive(Default)]
struct Pen {
    x: i32,
    y: i32,
    pressure: i32,
    tool: &'static str,
    touching: bool,
    dirty: bool,
}

#[derive(Default, Clone, Copy)]
struct Slot {
    x: i32,
    y: i32,
    id: i32,
    dirty: bool,
}

fn key_name(code: u16) -> String {
    match code {
        102 => "HOME".into(),
        105 => "LEFT".into(),
        106 => "RIGHT".into(),
        116 => "POWER".into(),
        143 => "WAKEUP".into(),
        other => format!("KEY_{other}"),
    }
}

fn main() {
    // Die quietly if the reader goes away (for example `probe | head`).
    unsafe { libc::signal(libc::SIGPIPE, libc::SIG_DFL) };
    let seconds: u64 = std::env::args().nth(1).and_then(|s| s.parse().ok()).unwrap_or(20);

    print_fb();

    let paths = [PEN_PATH, KEYS_PATH, TOUCH_PATH];
    let mut files = Vec::new();
    for p in paths {
        match File::open(p) {
            Ok(f) => files.push(f),
            Err(e) => {
                println!("input: cannot open {p}: {e}");
                return;
            }
        }
    }
    println!("input: listening for {seconds}s. Use the pen, touch the screen, press the buttons.");

    let mut pen = Pen { tool: "pen", ..Default::default() };
    let mut slots = [Slot { id: -1, ..Default::default() }; 32];
    let mut slot = 0usize;
    let (mut n_pen, mut n_touch, mut n_key) = (0u32, 0u32, 0u32);

    let deadline = Instant::now() + Duration::from_secs(seconds);
    let mut buf = [0u8; EVENT_SIZE * 64];
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        let mut fds: Vec<libc::pollfd> = files
            .iter()
            .map(|f| libc::pollfd { fd: f.as_raw_fd(), events: libc::POLLIN, revents: 0 })
            .collect();
        let r = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as _, left.as_millis().min(1000) as i32) };
        if r <= 0 {
            continue;
        }
        for (i, pfd) in fds.iter().enumerate() {
            if pfd.revents & libc::POLLIN == 0 {
                continue;
            }
            let n = match (&files[i]).read(&mut buf) {
                Ok(n) => n,
                Err(_) => continue,
            };
            for chunk in buf[..n].chunks_exact(EVENT_SIZE) {
                let ev = decode(chunk);
                match i {
                    0 => match (ev.kind, ev.code) {
                        (EV_ABS, ABS_X) => { pen.x = ev.value; pen.dirty = true; }
                        (EV_ABS, ABS_Y) => { pen.y = ev.value; pen.dirty = true; }
                        (EV_ABS, ABS_PRESSURE) => { pen.pressure = ev.value; pen.dirty = true; }
                        (EV_KEY, BTN_TOOL_PEN) if ev.value == 1 => pen.tool = "pen",
                        (EV_KEY, BTN_TOOL_RUBBER) if ev.value == 1 => pen.tool = "eraser",
                        (EV_KEY, BTN_TOUCH) => {
                            pen.touching = ev.value == 1;
                            println!("pen: {} {}", pen.tool, if pen.touching { "down" } else { "up" });
                        }
                        (EV_SYN, SYN_REPORT) => {
                            // Print contact samples only; hover would flood the output.
                            if pen.dirty && pen.touching {
                                let (sx, sy) = pen_to_screen(pen.x, pen.y);
                                println!(
                                    "pen: {:<6} screen {:4},{:4}  raw {:5},{:5}  pressure {:4}",
                                    pen.tool, sx, sy, pen.x, pen.y, pen.pressure
                                );
                                n_pen += 1;
                            }
                            pen.dirty = false;
                        }
                        _ => {}
                    },
                    1 => {
                        if ev.kind == EV_KEY {
                            let state = match ev.value { 0 => "up", 1 => "down", _ => "repeat" };
                            println!("key: {} {}", key_name(ev.code), state);
                            n_key += 1;
                        }
                    }
                    _ => match (ev.kind, ev.code) {
                        (EV_ABS, ABS_MT_SLOT) => slot = (ev.value.max(0) as usize).min(31),
                        (EV_ABS, ABS_MT_TRACKING_ID) => {
                            slots[slot].id = ev.value;
                            if ev.value < 0 {
                                println!("touch: slot {slot} up");
                            }
                        }
                        (EV_ABS, ABS_MT_POSITION_X) => { slots[slot].x = ev.value; slots[slot].dirty = true; }
                        (EV_ABS, ABS_MT_POSITION_Y) => { slots[slot].y = ev.value; slots[slot].dirty = true; }
                        (EV_SYN, SYN_REPORT) => {
                            for (k, s) in slots.iter_mut().enumerate() {
                                if s.dirty && s.id >= 0 {
                                    let (sx, sy) = touch_to_screen(s.x, s.y);
                                    println!(
                                        "touch: slot {k}  screen {:4},{:4}  raw {:3},{:4}",
                                        sx, sy, s.x, s.y
                                    );
                                    n_touch += 1;
                                }
                                s.dirty = false;
                            }
                        }
                        _ => {}
                    },
                }
            }
        }
    }
    println!("done: {n_pen} pen samples, {n_touch} touch samples, {n_key} key events");
}
