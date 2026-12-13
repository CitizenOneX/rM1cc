//! Page geometry and drawing: a status bar on top, then a grid of text cells.

use crate::device::{SCREEN_H, SCREEN_W};
use crate::fb::{grey16, Rect, Surface, BLACK, WHITE};
use crate::graffiti::Recogniser;
use std::sync::OnceLock;
use crate::proto::{base64, Bits, Block, PatchRow, Run, SoftKey};
use crate::text::{Style, TextRenderer};

/// Where things go on the screen for a given cell size.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Grid {
    pub cell_w: i32,
    pub cell_h: i32,
    pub cols: i32,
    pub rows: i32,
    pub margin_x: i32,
    pub status_h: i32,
    pub content_top: i32,
}

const MIN_MARGIN_X: i32 = 24;

impl Grid {
    pub fn new(cell_w: i32, cell_h: i32) -> Self {
        let cols = (SCREEN_W - 2 * MIN_MARGIN_X) / cell_w;
        let status_h = cell_h + cell_h / 2;
        let content_top = status_h + cell_h / 3;
        Grid {
            cell_w,
            cell_h,
            cols,
            rows: (SCREEN_H - content_top - 10) / cell_h,
            margin_x: (SCREEN_W - cols * cell_w) / 2,
            status_h,
            content_top,
        }
    }

    pub fn for_renderer(t: &TextRenderer) -> Self {
        Grid::new(t.cell_w(), t.cell_h())
    }

    pub fn status_rect(&self) -> Rect {
        Rect::new(0, 0, SCREEN_W, self.status_h)
    }

    pub fn content_rect(&self) -> Rect {
        Rect::new(0, self.status_h, SCREEN_W, SCREEN_H - self.status_h)
    }
}

fn truncate(s: &str, cells: usize) -> String {
    s.chars().take(cells).collect()
}

pub fn draw_status<S: Surface>(s: &mut S, t: &mut TextRenderer, left: &str, right: &str, antialias: bool) {
    let g = Grid::for_renderer(t);
    s.fill(g.status_rect(), BLACK);
    let style = Style { bold: true, inverse: true, underline: false };
    let y = (g.status_h - g.cell_h) / 2;
    let right = truncate(right, g.cols as usize / 2);
    let right_cells = right.chars().count() as i32;
    let left = truncate(left, (g.cols - right_cells - 2).max(0) as usize);
    t.draw(s, g.margin_x, y, &left, style, antialias);
    t.draw(s, g.margin_x + (g.cols - right_cells) * g.cell_w, y, &right, style, antialias);
}

fn draw_line<S: Surface>(s: &mut S, t: &mut TextRenderer, g: &Grid, col: i32, row: i32, line: &[Run], antialias: bool) {
    if !(0..g.rows).contains(&row) {
        return;
    }
    // Runs follow one another by pixel: fixed-width ones a cell per
    // character, prose ones as wide as their letters.
    let max_x = g.margin_x + g.cols * g.cell_w;
    let y = g.content_top + row * g.cell_h;
    let mut x = g.margin_x + col * g.cell_w;
    t.set_in_row(true);
    for run in line {
        let style = Style { bold: run.b, inverse: run.inv, underline: run.u };
        if run.p {
            x += t.draw_prose(s, x, y, &run.s, style, max_x);
            continue;
        }
        let room = ((max_x - x) / g.cell_w).max(0) as usize;
        if room == 0 {
            break;
        }
        let text = truncate(&run.s, room);
        x += t.draw(s, x, y, &text, style, antialias) * g.cell_w;
    }
    t.set_in_row(false);
}

fn draw_rule<S: Surface>(s: &mut S, g: &Grid, row: i32) {
    if (0..g.rows).contains(&row) {
        let thick = (g.cell_w / 9).max(2);
        let y = g.content_top + row * g.cell_h + (g.cell_h - thick) / 2;
        s.fill(Rect::new(g.margin_x, y, g.cols * g.cell_w, thick), BLACK);
    }
}

/// One row of a picture: black where a bit is set (nothing elsewhere), or sixteen greys.
fn draw_bits<S: Surface>(s: &mut S, g: &Grid, row: i32, bits: &Bits) {
    if !(0..g.rows).contains(&row) || bits.w <= 0 {
        return;
    }
    let data = base64(&bits.data);
    let (left, top) = (g.margin_x + bits.x.max(0), g.content_top + row * g.cell_h);
    let w = bits.w.min(g.margin_x + g.cols * g.cell_w - left);
    if bits.is_grey() {
        let stride = (bits.w as usize + 1) / 2;
        for (y, line) in data.chunks(stride).take(g.cell_h as usize).enumerate() {
            for x in 0..w {
                let Some(b) = line.get(x as usize / 2) else { break };
                let level = if x % 2 == 0 { b >> 4 } else { b & 15 };
                if level < 15 {
                    s.set(left + x, top + y as i32, grey16(level));
                }
            }
        }
        return;
    }
    let stride = (bits.w as usize + 7) / 8;
    for (y, line) in data.chunks(stride).take(g.cell_h as usize).enumerate() {
        for x in 0..w {
            if line.get(x as usize / 8).is_some_and(|b| b & (0x80 >> (x % 8)) != 0) {
                s.set(left + x, top + y as i32, BLACK);
            }
        }
    }
}

pub fn draw_blocks<S: Surface>(s: &mut S, t: &mut TextRenderer, blocks: &[Block], antialias: bool) {
    let g = Grid::for_renderer(t);
    s.fill(g.content_rect(), WHITE);
    draw_blocks_over(s, t, &g, blocks, antialias);
}

fn draw_blocks_over<S: Surface>(s: &mut S, t: &mut TextRenderer, g: &Grid, blocks: &[Block], antialias: bool) {
    let g = *g;
    for block in blocks {
        match block {
            Block::Text { col, row, lines } => {
                for (i, line) in lines.iter().enumerate() {
                    draw_line(s, t, &g, *col, row + i as i32, line, antialias);
                }
            }
            Block::Rule { row } => draw_rule(s, &g, *row),
            Block::Bits { row, bits } => draw_bits(s, &g, *row, bits),
        }
    }
}

/// Screen area of the panel that starts at grid row `top_row`: full width,
/// down to the bottom edge.
pub fn panel_rect(g: &Grid, top_row: i32) -> Rect {
    let y = g.content_top + top_row.clamp(0, g.rows) * g.cell_h;
    Rect::new(0, y, SCREEN_W, SCREEN_H - y)
}

/// Screen area of a soft key (what a tap is tested against).
pub fn key_rect(g: &Grid, key: &SoftKey) -> Rect {
    Rect::new(g.margin_x + key.col * g.cell_w, g.content_top + key.row * g.cell_h, key.w * g.cell_w, key.h * g.cell_h)
}

/// A line `thick` pixels wide through `points`, which are in units of `k` pixels from (ox, oy).
fn polyline<S: Surface>(s: &mut S, points: &[(i32, i32)], ox: i32, oy: i32, k: i32, thick: i32, colour: u16) {
    for pair in points.windows(2) {
        let ((ax, ay), (bx, by)) = ((pair[0].0 * k, pair[0].1 * k), (pair[1].0 * k, pair[1].1 * k));
        let steps = (bx - ax).abs().max((by - ay).abs()).max(1);
        for i in 0..=steps {
            let (x, y) = (ax + (bx - ax) * i / steps, ay + (by - ay) * i / steps);
            s.fill(Rect::new(ox + x - thick / 2, oy + y - thick / 2, thick, thick), colour);
        }
    }
}

/// A pencil, point down and to the left, in a box 24 units square.
const PENCIL: [&[(i32, i32)]; 3] = [
    &[(3, 21), (6, 14), (16, 4), (20, 8), (10, 18), (3, 21)],
    &[(6, 14), (10, 18)],
    &[(13, 7), (17, 11)],
];
/// The stroke for "g" exactly as the Help card shows it, in a unit box.
fn letter_stroke() -> &'static [(f32, f32)] {
    static G: OnceLock<Vec<(f32, f32)>> = OnceLock::new();
    G.get_or_init(|| {
        let r = Recogniser::builtin();
        r.templates.iter().find(|t| t.name == "g").map(|t| t.path.clone()).unwrap_or_default()
    })
}

/// A key that takes back the last character: a box pointed at the left, with a cross.
const BACKSPACE: [&[(i32, i32)]; 3] = [
    &[(1, 12), (9, 4), (23, 4), (23, 20), (9, 20), (1, 12)],
    &[(12, 8), (20, 16)],
    &[(20, 8), (12, 16)],
];
/// Shift: an arrow pointing up.
const SHIFT: [&[(i32, i32)]; 1] = [&[(12, 2), (22, 12), (16, 12), (16, 21), (8, 21), (8, 12), (2, 12), (12, 2)]];

/// Draw the icon `name` centred in `r`, `k` pixels to the unit. False if there is no such icon.
fn draw_icon<S: Surface>(s: &mut S, name: &str, r: Rect, k: i32, colour: u16) -> bool {
    let k = k.max(1);
    let thick = k + 1;
    // "strokes": the pencil, and tucked under its slope the letter stroke,
    // standing on the same line, with a square where it starts. In tenths of a unit.
    let (letter_x, letter) = (190, 105);
    let (parts, units): (&[&[(i32, i32)]], i32) = match name {
        "pen" => (&PENCIL, 24),
        "strokes" => (&PENCIL, (letter_x + letter + 9) / 10),
        "backspace" => (&BACKSPACE, 24),
        "shift" => (&SHIFT, 24),
        _ => return false,
    };
    let (ox, oy) = (r.x + (r.w - units * k) / 2, r.y + (r.h - 24 * k) / 2);
    for part in parts {
        polyline(s, part, ox, oy, k, thick, colour);
    }
    if name == "strokes" {
        // Fit the stroke's own extent to the box, so its foot is on the pencil's line.
        let path = letter_stroke();
        let (x0, x1) = path.iter().fold((f32::MAX, f32::MIN), |a, p| (a.0.min(p.0), a.1.max(p.0)));
        let (y0, y1) = path.iter().fold((f32::MAX, f32::MIN), |a, p| (a.0.min(p.1), a.1.max(p.1)));
        let size = (letter * k) as f32 / 10.0;
        let scale = size / (x1 - x0).max(y1 - y0).max(0.01);
        let lx = (ox + letter_x * k / 10) as f32;
        let foot = (oy + 21 * k) as f32;
        let points: Vec<(i32, i32)> = path.iter().map(|p| ((lx + (p.0 - x0) * scale) as i32, (foot - (y1 - p.1) * scale) as i32)).collect();
        polyline(s, &points, 0, 0, 1, thick, colour);
        if let Some(&(sx, sy)) = points.first() {
            let dot = 2 * thick + 1;
            s.fill(Rect::new(sx - dot / 2, sy - dot / 2, dot, dot), colour);
        }
    }
    true
}

/// A bordered box with a centred bold label; filled black while pressed.
pub fn draw_key<S: Surface>(s: &mut S, t: &mut TextRenderer, key: &SoftKey, pressed: bool) {
    let g = Grid::for_renderer(t);
    let r = key_rect(&g, key);
    // A selected key is black at rest, and turns white under the finger.
    let pressed = pressed != key.on;
    let (gap, border) = (5, 4);
    let outer = Rect::new(r.x + gap, r.y + gap, r.w - 2 * gap, r.h - 2 * gap);
    s.fill(r, WHITE);
    s.fill(outer, BLACK);
    if !pressed {
        s.fill(Rect::new(outer.x + border, outer.y + border, outer.w - 2 * border, outer.h - 2 * border), WHITE);
    }
    if let Some(sub) = &key.sub {
        // Two lines of prose: the name, and smaller beneath it the detail.
        let (x, max_x) = (r.x + g.cell_w, r.x + r.w - g.cell_w);
        let top = r.y + (r.h - g.cell_h - t.small_h()) / 2;
        let name = Style { bold: true, inverse: pressed, underline: false };
        let label = t.fit_prose(&key.label, true, false, max_x - x);
        t.draw_prose_sized(s, x, top, &label, name, max_x, false);
        let detail = Style { bold: false, inverse: pressed, underline: false };
        let sub = t.fit_prose(sub, false, true, max_x - x);
        t.draw_prose_sized(s, x, top + g.cell_h, &sub, detail, max_x, true);
        return;
    }
    if key.icon.as_deref().is_some_and(|name| draw_icon(s, name, r, g.cell_h / 20, if pressed { WHITE } else { BLACK })) {
        return;
    }
    let label = truncate(&key.label, (key.w - if key.left { 2 } else { 1 }).max(0) as usize);
    let cells = label.chars().count() as i32;
    let style = Style { bold: true, inverse: pressed, underline: false };
    let x = if key.left { r.x + g.cell_w } else { r.x + (r.w - cells * g.cell_w) / 2 };
    t.draw(s, x, r.y + (r.h - g.cell_h) / 2, &label, style, false);
}

/// Draw the panel's text and keys over whatever is there (the caller
/// clears). Always 1-bit: the panel is refreshed with A2.
pub fn draw_panel<S: Surface>(s: &mut S, t: &mut TextRenderer, blocks: &[Block], keys: &[SoftKey]) {
    let g = Grid::for_renderer(t);
    draw_blocks_over(s, t, &g, blocks, false);
    for key in keys {
        draw_key(s, t, key, false);
    }
}

/// Redraw individual rows. Returns the screen area that changed, if any.
pub fn draw_patch<S: Surface>(s: &mut S, t: &mut TextRenderer, rows: &[PatchRow], antialias: bool) -> Option<Rect> {
    let g = Grid::for_renderer(t);
    let (mut top, mut bottom) = (i32::MAX, i32::MIN);
    for pr in rows {
        if !(0..g.rows).contains(&pr.row) {
            continue;
        }
        let y = g.content_top + pr.row * g.cell_h;
        s.fill(Rect::new(0, y, SCREEN_W, g.cell_h), WHITE);
        if pr.rule {
            draw_rule(s, &g, pr.row);
        } else if let Some(bits) = &pr.bits {
            draw_bits(s, &g, pr.row, bits);
        } else {
            draw_line(s, t, &g, 0, pr.row, &pr.line, antialias);
        }
        top = top.min(y);
        bottom = bottom.max(y + g.cell_h);
    }
    (top < bottom).then(|| Rect::new(0, top, SCREEN_W, bottom - top))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fb::MemSurface;

    #[test]
    fn patch_touches_only_its_rows() {
        let mut t = TextRenderer::new(28);
        let g = Grid::for_renderer(&t);
        let mut s = MemSurface::new();
        let run = |text: &str| Run { s: text.into(), b: false, inv: false, u: false, p: false };
        let rows = [
            PatchRow { row: 2, line: vec![run("hello")], rule: false, bits: None },
            PatchRow { row: 3, line: vec![], rule: true, bits: None },
        ];
        let rect = draw_patch(&mut s, &mut t, &rows, false).unwrap();
        assert_eq!(rect, Rect::new(0, g.content_top + 2 * g.cell_h, SCREEN_W, 2 * g.cell_h));
        for y in 0..SCREEN_H {
            for x in 0..SCREEN_W {
                if s.get(x, y) != WHITE {
                    assert!((rect.y..rect.y + rect.h).contains(&y), "ink outside the patched rows");
                }
            }
        }
        assert_eq!(draw_patch(&mut s, &mut t, &[PatchRow { row: 999, line: vec![], rule: false, bits: None }], false), None);
    }

    #[test]
    fn picture_strips_draw_set_bits_inside_their_row() {
        let mut t = TextRenderer::new(28);
        let g = Grid::for_renderer(&t);
        let mut s = MemSurface::new();
        // Two lines of 10 pixels: 1000000001, then 0100000000; x offset 5.
        let bits = Bits { x: 5, w: 10, data: "gEBAAA==".into(), depth: 1 };
        draw_patch(&mut s, &mut t, &[PatchRow { row: 1, line: vec![], rule: false, bits: Some(bits) }], false).unwrap();
        let (left, top) = (g.margin_x + 5, g.content_top + g.cell_h);
        let ink: Vec<(i32, i32)> =
            (0..SCREEN_H).flat_map(|y| (0..SCREEN_W).map(move |x| (x, y))).filter(|&(x, y)| s.get(x, y) != WHITE).collect();
        assert_eq!(ink, vec![(left, top), (left + 9, top), (left + 1, top + 1)]);
    }

    #[test]
    fn grey_strips_draw_their_levels() {
        let mut t = TextRenderer::new(28);
        let g = Grid::for_renderer(&t);
        let mut s = MemSurface::new();
        // One line of three pixels: black, mid grey (level 8), white.
        let bits = Bits { x: 0, w: 3, data: "CPA=".into(), depth: 4 };
        draw_patch(&mut s, &mut t, &[PatchRow { row: 0, line: vec![], rule: false, bits: Some(bits) }], false).unwrap();
        let (left, top) = (g.margin_x, g.content_top);
        assert_eq!([s.get(left, top), s.get(left + 1, top), s.get(left + 2, top)], [grey16(0), grey16(8), WHITE]);
    }

    #[test]
    fn keys_draw_inside_their_rect_and_invert_when_pressed() {
        let mut t = TextRenderer::new(28);
        let g = Grid::for_renderer(&t);
        let key = SoftKey { id: "a".into(), label: "Deny".into(), col: 32, row: 24, w: 16, h: 3, left: false, sub: None, icon: None, on: false };
        let r = key_rect(&g, &key);
        assert_eq!((r.w, r.h), (16 * 28, 3 * 60));
        let count = |s: &MemSurface| {
            let mut black = 0;
            for y in 0..SCREEN_H {
                for x in 0..SCREEN_W {
                    if s.get(x, y) != WHITE {
                        assert!(x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h, "ink outside the key");
                        black += 1;
                    }
                }
            }
            black
        };
        let mut up = MemSurface::new();
        draw_key(&mut up, &mut t, &key, false);
        let mut down = MemSurface::new();
        draw_key(&mut down, &mut t, &key, true);
        assert!(count(&up) > 0);
        assert!(count(&down) > (r.w * r.h / 2) as usize);
        assert_eq!(panel_rect(&g, g.rows - 2).h, SCREEN_H - (g.content_top + (g.rows - 2) * g.cell_h));
    }

    #[test]
    fn grids_fit_the_screen() {
        for (cell_w, cell_h, cols, rows) in [(14, 30, 96, 60), (21, 45, 64, 39), (28, 60, 48, 29), (42, 90, 32, 18)] {
            let g = Grid::new(cell_w, cell_h);
            assert_eq!((g.cols, g.rows), (cols, rows), "cell {cell_w}");
            assert!(g.margin_x >= MIN_MARGIN_X);
            assert!(g.margin_x * 2 + g.cols * g.cell_w == SCREEN_W || g.margin_x * 2 + g.cols * g.cell_w == SCREEN_W - 1);
            assert!(g.content_top + g.rows * g.cell_h <= SCREEN_H);
        }
    }
}
