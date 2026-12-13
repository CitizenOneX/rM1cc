//! Test tool: pretends to be a finger or the pen by writing input events to
//! the kernel's input devices, so soft keys and handwriting can be tested
//! with nobody at the tablet. Coordinates are screen pixels.
//!
//!   inject touch X Y [HOLD_MS]
//!   inject pen X,Y X,Y ... [--step-ms N]     one stroke through the points
//!   inject key left|right|home [HOLD_MS]    a hardware button
//!   inject chord HOLD_MS                     Left and Right held together
//!   inject glyph NAME X Y SIZE               a handwriting template (e.g. a, 7,
//!                                            space) drawn in a SIZE box at X,Y
//!
//! Nothing is installed or changed; the events are indistinguishable from
//! real ones while this runs.

use rm1cc::device::{KEYS_PATH, PEN_PATH, PEN_RAW_X_MAX, PEN_RAW_Y_MAX, SCREEN_H, SCREEN_W, TOUCH_PATH, TOUCH_RAW_X_MAX, TOUCH_RAW_Y_MAX};
use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::time::Duration;

const EV_SYN: u16 = 0;
const EV_KEY: u16 = 1;
const EV_ABS: u16 = 3;

fn emit(f: &mut File, events: &[(u16, u16, i32)]) -> io::Result<()> {
    let mut buf = Vec::with_capacity(events.len() * 16);
    for &(kind, code, value) in events {
        buf.extend_from_slice(&[0u8; 8]); // timestamp: the kernel fills it in
        buf.extend_from_slice(&kind.to_le_bytes());
        buf.extend_from_slice(&code.to_le_bytes());
        buf.extend_from_slice(&value.to_le_bytes());
    }
    f.write_all(&buf)
}

fn touch(x: i32, y: i32, hold_ms: u64) -> io::Result<()> {
    let mut f = OpenOptions::new().write(true).open(TOUCH_PATH)?;
    let raw_x = TOUCH_RAW_X_MAX - x * TOUCH_RAW_X_MAX / (SCREEN_W - 1);
    let raw_y = TOUCH_RAW_Y_MAX - y * TOUCH_RAW_Y_MAX / (SCREEN_H - 1);
    // Multi-touch protocol B: slot, tracking id, position, sync.
    emit(&mut f, &[(EV_ABS, 47, 0), (EV_ABS, 57, 4242), (EV_ABS, 53, raw_x), (EV_ABS, 54, raw_y), (EV_SYN, 0, 0)])?;
    std::thread::sleep(Duration::from_millis(hold_ms));
    emit(&mut f, &[(EV_ABS, 47, 0), (EV_ABS, 57, -1), (EV_SYN, 0, 0)])
}

fn pen(points: &[(i32, i32)], step_ms: u64) -> io::Result<()> {
    let mut f = OpenOptions::new().write(true).open(PEN_PATH)?;
    let raw = |(x, y): (i32, i32)| (PEN_RAW_X_MAX - y * PEN_RAW_X_MAX / (SCREEN_H - 1), x * PEN_RAW_Y_MAX / (SCREEN_W - 1));
    // Interpolate so a stroke given by a few corners arrives as many samples.
    let mut path = vec![points[0]];
    for w in points.windows(2) {
        let (a, b) = (w[0], w[1]);
        let steps = (((b.0 - a.0).abs().max((b.1 - a.1).abs())) / 6).max(1);
        for i in 1..=steps {
            path.push((a.0 + (b.0 - a.0) * i / steps, a.1 + (b.1 - a.1) * i / steps));
        }
    }
    let (rx, ry) = raw(path[0]);
    // Tool in range (BTN_TOOL_PEN), position, then tip down (BTN_TOUCH).
    emit(&mut f, &[(EV_KEY, 320, 1), (EV_ABS, 0, rx), (EV_ABS, 1, ry), (EV_ABS, 24, 0), (EV_SYN, 0, 0)])?;
    emit(&mut f, &[(EV_KEY, 330, 1), (EV_ABS, 24, 2000), (EV_SYN, 0, 0)])?;
    for &p in &path[1..] {
        std::thread::sleep(Duration::from_millis(step_ms));
        let (rx, ry) = raw(p);
        emit(&mut f, &[(EV_ABS, 0, rx), (EV_ABS, 1, ry), (EV_SYN, 0, 0)])?;
    }
    std::thread::sleep(Duration::from_millis(step_ms));
    emit(&mut f, &[(EV_KEY, 330, 0), (EV_ABS, 24, 0), (EV_SYN, 0, 0)])?;
    emit(&mut f, &[(EV_KEY, 320, 0), (EV_SYN, 0, 0)])
}

fn keys(codes: &[u16], hold_ms: u64) -> io::Result<()> {
    let mut f = OpenOptions::new().write(true).open(KEYS_PATH)?;
    for &c in codes {
        emit(&mut f, &[(EV_KEY, c, 1), (EV_SYN, 0, 0)])?;
    }
    std::thread::sleep(Duration::from_millis(hold_ms));
    for &c in codes {
        emit(&mut f, &[(EV_KEY, c, 0), (EV_SYN, 0, 0)])?;
    }
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let num = |s: &String| s.parse::<i32>().expect("a number");
    let result = match args.first().map(String::as_str) {
        Some("touch") if args.len() >= 3 => touch(num(&args[1]), num(&args[2]), args.get(3).map_or(80, |s| num(s) as u64)),
        Some("pen") if args.len() >= 2 => {
            let mut step_ms = 4;
            let mut points = Vec::new();
            let mut it = args[1..].iter();
            while let Some(a) = it.next() {
                if a == "--step-ms" {
                    step_ms = it.next().map_or(4, |s| num(s) as u64);
                } else {
                    let (x, y) = a.split_once(',').expect("points are X,Y");
                    points.push((x.parse().expect("X"), y.parse().expect("Y")));
                }
            }
            pen(&points, step_ms)
        }
        Some("key") if args.len() >= 2 => {
            let code = match args[1].as_str() {
                "left" => 105,
                "right" => 106,
                "home" => 102,
                "power" => 116,
                other => {
                    eprintln!("inject: no key named {other}");
                    std::process::exit(2);
                }
            };
            keys(&[code], args.get(2).map_or(80, |s| num(s) as u64))
        }
        Some("chord") if args.len() == 2 => keys(&[105, 106], num(&args[1]) as u64),
        Some("glyph") if args.len() == 5 => {
            let (x, y, size) = (num(&args[2]) as f32, num(&args[3]) as f32, num(&args[4]) as f32);
            let r = rm1cc::graffiti::Recogniser::builtin();
            match r.templates.iter().find(|t| t.name == args[1]) {
                Some(t) => {
                    let points: Vec<(i32, i32)> = t.path.iter().map(|p| ((x + p.0 * size) as i32, (y + p.1 * size) as i32)).collect();
                    pen(&points, 3)
                }
                None => Err(io::Error::new(io::ErrorKind::NotFound, format!("no template named {}", args[1]))),
            }
        }
        _ => {
            eprintln!("usage: inject touch X Y [HOLD_MS] | inject pen X,Y X,Y ... [--step-ms N] | inject glyph NAME X Y SIZE");
            std::process::exit(2);
        }
    };
    if let Err(e) = result {
        eprintln!("inject: {e}");
        std::process::exit(1);
    }
}
