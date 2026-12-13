//! Font test card: the same paragraph set in several candidate fonts, drawn
//! the way the client would draw prose (pure black and white pixels), so
//! they can be compared on the real screen. Run it through tools/launch.
//!
//! Usage: fontcard [font-directory] [timeout-seconds]
//!   font-directory defaults to /home/root/rm1cc/fonts, timeout to 600.
//!
//! Right and Left turn the page; Left+Right held for 2 s (or the timeout)
//! returns to xochitl.
//!
//! Every font is scaled to the same x-height as the client's fixed-width
//! text, so the samples compare at equal apparent size. The label over each
//! sample gives the pixel size that took and how many characters fit a line.

use fontdue::{Font, FontSettings};
use rm1cc::device::*;
use rm1cc::fb::*;
use rm1cc::text::{Style, TextRenderer, DEFAULT_CELL_W};
use std::fs::File;
use std::io::Read;
use std::os::fd::AsRawFd;
use std::time::{Duration, Instant};

/// Label, regular file, bold file (when the family has one).
const CANDIDATES: &[(&str, &str, Option<&str>)] = &[
    ("Atkinson Hyperlegible (plain, for comparison)", "AtkinsonHyperlegible-Regular.ttf", Some("AtkinsonHyperlegible-Bold.ttf")),
    ("Patrick Hand", "PatrickHand-Regular.ttf", None),
    ("Kalam", "Kalam-Regular.ttf", Some("Kalam-Bold.ttf")),
    ("Handlee", "Handlee-Regular.ttf", None),
    ("Architects Daughter", "ArchitectsDaughter-Regular.ttf", None),
    ("Caveat", "Caveat.ttf", None),
    ("Kalam Bold as the body weight", "Kalam-Bold.ttf", None),
];

/// `*` toggles bold.
const SAMPLE: &str = "The tide is the sea *breathing in and out*, twice a day, pulled by the Moon \
and a little by the Sun. At 3:47 pm it turned; by 6 the flats were dry for 1,250 metres. \
\"Why twice?\" asked Quinn. Because the far side bulges too (really!) - gravity is weaker there, \
so the water lags behind: jumpy foxes, lazy dogs, 0O 1lI.";

const MARGIN: i32 = 40;
const THRESHOLD: u8 = 110;

struct Face {
    regular: Font,
    bold: Option<Font>,
    px: f32,
}

impl Face {
    fn font(&self, bold: bool) -> &Font {
        if bold { self.bold.as_ref().unwrap_or(&self.regular) } else { &self.regular }
    }
    /// With no bold in the family, bold is the regular drawn twice, a pixel apart.
    fn smear(&self, bold: bool) -> i32 {
        if bold && self.bold.is_none() { 1 } else { 0 }
    }
    fn advance(&self, ch: char, bold: bool) -> f32 {
        self.font(bold).metrics(ch, self.px).advance_width + self.smear(bold) as f32
    }
    fn width(&self, word: &[(char, bool)]) -> f32 {
        let mut w = 0.0;
        for (i, &(ch, b)) in word.iter().enumerate() {
            w += self.advance(ch, b);
            if i > 0 {
                w += self.font(b).horizontal_kern(word[i - 1].0, ch, self.px).unwrap_or(0.0);
            }
        }
        w
    }
}

fn x_height(font: &Font, px: f32) -> f32 {
    font.metrics('x', px).height as f32
}

/// Draw the sample at (MARGIN, y); returns the y below it and the mean characters per full line.
fn draw_sample(fb: &mut Framebuffer, face: &Face, mut y: i32) -> (i32, usize) {
    let lm = face.regular.horizontal_line_metrics(face.px).expect("line metrics");
    let line_h = (lm.new_line_size.round() as i32).max((face.px * 1.15) as i32);
    let max_w = (SCREEN_W - 2 * MARGIN) as f32;
    // Words, each character tagged bold or not.
    let mut words: Vec<Vec<(char, bool)>> = vec![vec![]];
    let mut bold = false;
    for ch in SAMPLE.chars() {
        match ch {
            '*' => bold = !bold,
            ' ' => words.push(vec![]),
            _ => words.last_mut().unwrap().push((ch, bold)),
        }
    }
    let space = face.advance(' ', false);
    let mut lines: Vec<Vec<&Vec<(char, bool)>>> = vec![vec![]];
    let mut used = 0.0;
    for w in &words {
        let ww = face.width(w);
        if used > 0.0 && used + space + ww > max_w {
            lines.push(vec![]);
            used = 0.0;
        }
        used += if used > 0.0 { space + ww } else { ww };
        lines.last_mut().unwrap().push(w);
    }
    let full = &lines[..lines.len().saturating_sub(1).max(1)];
    let chars: usize = full.iter().map(|l| l.iter().map(|w| w.len() + 1).sum::<usize>() - 1).sum();
    let per_line = chars / full.len();
    for line in &lines {
        let baseline = y + lm.ascent.round() as i32;
        let mut x = MARGIN as f32;
        for w in line {
            let mut prev: Option<char> = None;
            for &(ch, b) in w.iter() {
                let font = face.font(b);
                if let Some(p) = prev {
                    x += font.horizontal_kern(p, ch, face.px).unwrap_or(0.0);
                }
                let (m, bitmap) = font.rasterize(ch, face.px);
                let gx = x.round() as i32 + m.xmin;
                let gy = baseline - m.ymin - m.height as i32;
                for row in 0..m.height {
                    for c in 0..m.width {
                        if bitmap[row * m.width + c] >= THRESHOLD {
                            for dx in 0..=face.smear(b) {
                                fb.set(gx + c as i32 + dx, gy + row as i32, BLACK);
                            }
                        }
                    }
                }
                x += face.advance(ch, b);
                prev = Some(ch);
            }
            x += space;
        }
        y += line_h;
    }
    (y, per_line)
}

enum Key {
    Left,
    Right,
    Exit(&'static str),
}

/// The next page turn, or the exit chord / timeout.
fn next_key(keys: &mut File, deadline: Instant) -> Key {
    const KEY_LEFT: u16 = 105;
    const KEY_RIGHT: u16 = 106;
    let (mut left, mut right) = (false, false);
    let mut both_since: Option<Instant> = None;
    let mut chorded = false;
    let mut buf = [0u8; 16 * 16];
    loop {
        if both_since.is_some_and(|t| t.elapsed() >= Duration::from_secs(2)) {
            return Key::Exit("left+right held");
        }
        if Instant::now() >= deadline {
            return Key::Exit("timeout");
        }
        let mut pfd = libc::pollfd { fd: keys.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        if unsafe { libc::poll(&mut pfd, 1, 100) } <= 0 {
            continue;
        }
        let Ok(n) = keys.read(&mut buf) else { continue };
        for ev in buf[..n].chunks_exact(16) {
            let kind = u16::from_le_bytes([ev[8], ev[9]]);
            let code = u16::from_le_bytes([ev[10], ev[11]]);
            let down = i32::from_le_bytes([ev[12], ev[13], ev[14], ev[15]]) != 0;
            if kind != 1 || (code != KEY_LEFT && code != KEY_RIGHT) {
                continue;
            }
            if code == KEY_LEFT { left = down } else { right = down }
            if left && right {
                both_since = both_since.or(Some(Instant::now()));
                chorded = true;
            } else {
                both_since = None;
            }
            // A page turns when a button pressed on its own is let go.
            if !down && !left && !right {
                if !chorded {
                    return if code == KEY_LEFT { Key::Left } else { Key::Right };
                }
                chorded = false;
            }
        }
    }
}

fn run(dir: &str, timeout: u64) -> std::io::Result<()> {
    let mut fb = Framebuffer::open()?;
    let mut mono = TextRenderer::new(DEFAULT_CELL_W);
    let mut label = TextRenderer::new(18);
    // The fixed-width text's x-height, which every candidate is scaled to match.
    let jbm = Font::from_bytes(include_bytes!("../../assets/fonts/JetBrainsMono-Medium.ttf") as &[u8], FontSettings::default()).unwrap();
    let target = x_height(&jbm, DEFAULT_CELL_W as f32 / 0.6);

    let load = |name: &str| -> Option<Font> {
        let bytes = std::fs::read(format!("{dir}/{name}")).ok()?;
        Font::from_bytes(bytes, FontSettings::default()).ok()
    };
    let mut faces: Vec<(&str, Face)> = Vec::new();
    for &(name, regular, bold) in CANDIDATES {
        let Some(regular) = load(regular) else {
            println!("missing or unreadable: {name}");
            continue;
        };
        let px = (100.0 * target / x_height(&regular, 100.0)).round();
        faces.push((name, Face { regular, bold: bold.and_then(load), px }));
    }
    if faces.is_empty() {
        return Err(std::io::Error::other(format!("no fonts found in {dir}")));
    }

    const PER_PAGE: usize = 3;
    let pages = faces.len().div_ceil(PER_PAGE);
    let mut page = 0;
    let mut keys = File::open(KEYS_PATH)?;
    let deadline = Instant::now() + Duration::from_secs(timeout);
    loop {
        fb.fill(Rect::SCREEN, WHITE);
        let head = format!("Font card {}/{}   Right/Left: turn   hold both 2 s: leave", page + 1, pages);
        label.draw(&mut fb, MARGIN, 24, &head, Style { bold: true, ..Style::default() }, false);
        let mut y = 100;
        if page == 0 {
            label.draw(&mut fb, MARGIN, y, "Fixed width, as now (48 to a line)", Style { underline: true, ..Style::default() }, false);
            y += label.cell_h() + 10;
            for line in ["The tide is the sea breathing in and out, twice", "a day, pulled by the Moon: 0O 1lI, 3:47 pm."] {
                mono.draw(&mut fb, MARGIN, y, line, Style::default(), false);
                y += mono.cell_h();
            }
            y += 40;
        }
        for (name, face) in faces.iter().skip(page * PER_PAGE).take(PER_PAGE) {
            let top = y + label.cell_h() + 10;
            let (bottom, per_line) = draw_sample(&mut fb, face, top);
            let text = format!("{name}: {} px, about {per_line} to a line", face.px);
            label.draw(&mut fb, MARGIN, y, &text, Style { underline: true, ..Style::default() }, false);
            if page == 0 {
                println!("{text}");
            }
            y = bottom + 40;
        }
        let m = fb.update(Rect::SCREEN, Waveform::Gc16, UpdateMode::Full)?;
        let _ = fb.wait(m);
        match next_key(&mut keys, deadline) {
            Key::Right => page = (page + 1) % pages,
            Key::Left => page = (page + pages - 1) % pages,
            Key::Exit(why) => {
                println!("exiting: {why}");
                return Ok(());
            }
        }
    }
}

fn main() {
    unsafe { libc::signal(libc::SIGPIPE, libc::SIG_DFL) };
    let mut args = std::env::args().skip(1);
    let dir = args.next().unwrap_or_else(|| "/home/root/rm1cc/fonts".into());
    let timeout: u64 = args.next().and_then(|s| s.parse().ok()).unwrap_or(600);
    if let Err(e) = run(&dir, timeout) {
        println!("fontcard failed: {e}");
        std::process::exit(1);
    }
}
