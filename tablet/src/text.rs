//! Monospaced text on a fixed cell grid.

use crate::fb::{Rect, Surface, BLACK, WHITE};
use fontdue::{Font, FontSettings, Metrics};
use std::collections::HashMap;

/// Smallest and largest supported cell widths, in pixels.
pub const MIN_CELL_W: i32 = 10;
pub const MAX_CELL_W: i32 = 60;
pub const DEFAULT_CELL_W: i32 = 28;

// One step heavier than Regular/Bold: 1-bit glyphs on e-ink lose the grey
// fringe that anti-aliasing adds, and read thin at the lighter weights.
static REGULAR: &[u8] = include_bytes!("../assets/fonts/JetBrainsMono-Medium.ttf");
static BOLD: &[u8] = include_bytes!("../assets/fonts/JetBrainsMono-ExtraBold.ttf");

/// Combining marks: must match `isMark` in host/src/glyphs.ts.
pub fn is_mark(ch: char) -> bool {
    matches!(ch as u32, 0x300..=0x36f | 0x1ab0..=0x1aff | 0x1dc0..=0x1dff | 0x20d0..=0x20ff | 0xfe20..=0xfe2f)
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub struct Style {
    pub bold: bool,
    pub inverse: bool,
    pub underline: bool,
}

pub struct TextRenderer {
    regular: Font,
    bold: Font,
    cell_w: i32,
    cell_h: i32,
    font_px: f32,
    /// Distance from the top of a cell to the text baseline.
    baseline: i32,
    cache: HashMap<(char, bool), (Metrics, Vec<u8>)>,
}

fn grey(level: u8) -> u16 {
    let v = level as u16;
    ((v >> 3) << 11) | ((v >> 2) << 5) | (v >> 3)
}

impl TextRenderer {
    /// `cell_w` is the width of one character cell in pixels; the height
    /// follows from it (15:7).
    pub fn new(cell_w: i32) -> Self {
        let cell_w = cell_w.clamp(MIN_CELL_W, MAX_CELL_W);
        let cell_h = (cell_w * 15 + 3) / 7;
        // JetBrains Mono advances 0.6 em per glyph, so this size fills a cell exactly.
        let font_px = cell_w as f32 / 0.6;
        let load = |bytes: &[u8]| Font::from_bytes(bytes, FontSettings::default()).expect("bundled font");
        let regular = load(REGULAR);
        let bold = load(BOLD);
        let lm = regular.horizontal_line_metrics(font_px).expect("line metrics");
        // Centre the ascent-to-descent span vertically in the cell.
        let span = lm.ascent - lm.descent;
        let baseline = ((cell_h as f32 - span) / 2.0 + lm.ascent).round() as i32;
        TextRenderer { regular, bold, cell_w, cell_h, font_px, baseline, cache: HashMap::new() }
    }

    pub fn cell_w(&self) -> i32 {
        self.cell_w
    }

    pub fn cell_h(&self) -> i32 {
        self.cell_h
    }

    /// The characters the font has, as inclusive ranges: start0, end0,
    /// start1, end1, ... in ascending order.
    pub fn coverage(&self) -> Vec<u32> {
        let mut cps: Vec<u32> = self.regular.chars().keys().map(|c| *c as u32).collect();
        cps.sort_unstable();
        let mut out: Vec<u32> = Vec::new();
        for cp in cps {
            match out.last_mut() {
                Some(end) if *end + 1 == cp => *end = cp,
                _ => out.extend([cp, cp]),
            }
        }
        out
    }

    /// Box-drawing characters are drawn as lines that span the whole cell,
    /// so borders join exactly at every size. Returns false for other
    /// characters.
    fn draw_box_char<S: Surface>(&self, s: &mut S, ch: char, x: i32, y: i32, colour: u16) -> bool {
        let (w, h) = (self.cell_w, self.cell_h);
        let t = (w / 9).max(2);
        let (mx, my) = (x + (w - t) / 2, y + (h - t) / 2);
        let left = Rect::new(x, my, mx - x + t, t);
        let right = Rect::new(mx, my, x + w - mx, t);
        let up = Rect::new(mx, y, t, my - y + t);
        let down = Rect::new(mx, my, t, y + h - my);
        let parts: &[Rect] = match ch {
            '─' => &[left, right],
            '│' => &[up, down],
            '┌' => &[right, down],
            '└' => &[right, up],
            '┼' => &[left, right, up, down],
            '▌' => &[Rect::new(x, y, w / 2, h)],
            _ => return false,
        };
        for r in parts {
            s.fill(*r, colour);
        }
        true
    }

    /// Draw `text` with its first cell's top-left corner at (x, y).
    /// `antialias` false gives pure black/white pixels for the DU and A2
    /// waveforms. Returns the number of cells drawn.
    pub fn draw<S: Surface>(&mut self, s: &mut S, x: i32, y: i32, text: &str, style: Style, antialias: bool) -> i32 {
        let (fg_is_white, bg) = if style.inverse { (true, BLACK) } else { (false, WHITE) };
        let fg = if fg_is_white { WHITE } else { BLACK };
        let (cell_w, cell_h, font_px) = (self.cell_w, self.cell_h, self.font_px);
        let mut col = 0;
        for ch in text.chars() {
            let cx = x + col * cell_w;
            // A combining mark is drawn over the cell before it. The
            // font places it to the left of the pen position, so drawing
            // at this cell's origin without moving on does exactly that.
            let mark = is_mark(ch) && col > 0;
            if style.inverse && !mark {
                s.fill(Rect::new(cx, y, cell_w, cell_h), bg);
            }
            if ch != ' ' && !self.draw_box_char(s, ch, cx, y, fg) {
                let (m, bitmap) = self.cache.entry((ch, style.bold)).or_insert_with(|| {
                    let font = if style.bold { &self.bold } else { &self.regular };
                    font.rasterize(ch, font_px)
                });
                let gx = cx + m.xmin;
                let gy = y + self.baseline - m.ymin - m.height as i32;
                for row in 0..m.height {
                    for c in 0..m.width {
                        let cov = bitmap[row * m.width + c];
                        let colour = if antialias {
                            if cov < 16 {
                                continue;
                            }
                            grey(if fg_is_white { cov } else { 255 - cov })
                        } else {
                            if cov < 110 {
                                continue;
                            }
                            if fg_is_white { WHITE } else { BLACK }
                        };
                        s.set(gx + c as i32, gy + row as i32, colour);
                    }
                }
            }
            if mark {
                continue;
            }
            if style.underline {
                let t = (cell_w / 9).max(2);
                s.fill(Rect::new(cx, y + self.baseline + t + 1, cell_w, t), fg);
            }
            col += 1;
        }
        col
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_combining_mark_shares_the_cell_before_it() {
        let mut t = TextRenderer::new(28);
        let mut s = crate::fb::MemSurface::new();
        // q + combining dot above + x: two cells, not three.
        assert_eq!(t.draw(&mut s, 100, 200, "q\u{307}x", Style::default(), false), 2);
        let ranges = t.coverage();
        assert!(ranges.len() % 2 == 0 && ranges.windows(2).all(|w| w[0] <= w[1]));
        let has = |cp: u32| ranges.chunks(2).any(|r| r[0] <= cp && cp <= r[1]);
        assert!(has('a' as u32) && has(0x307) && !has(0x1e8b));
    }
    use crate::fb::MemSurface;

    #[test]
    fn draws_ink_inside_the_cell_row() {
        let mut t = TextRenderer::new(14);
        let mut s = MemSurface::new();
        let n = t.draw(&mut s, 100, 200, "Hg|", Style::default(), false);
        assert_eq!(n, 3);
        let mut ink = 0;
        for y in 0..crate::device::SCREEN_H {
            for x in 0..crate::device::SCREEN_W {
                if s.get(x, y) != WHITE {
                    ink += 1;
                    assert!((200..200 + t.cell_h()).contains(&y), "ink outside the row at y={y}");
                    assert!((99..100 + 3 * t.cell_w() + 1).contains(&x), "ink outside the run at x={x}");
                    assert_eq!(s.get(x, y), BLACK, "1-bit mode must not produce greys");
                }
            }
        }
        assert!(ink > 100);
    }

    #[test]
    fn cell_height_follows_width() {
        assert_eq!(TextRenderer::new(14).cell_h(), 30);
        assert_eq!(TextRenderer::new(28).cell_h(), 60);
        assert_eq!(TextRenderer::new(42).cell_h(), 90);
    }

    #[test]
    fn box_lines_join_across_cells() {
        let mut t = TextRenderer::new(28);
        let mut s = MemSurface::new();
        t.draw(&mut s, 0, 0, "┌─", Style::default(), false);
        t.draw(&mut s, 0, 60, "│", Style::default(), false);
        // The horizontal stroke is continuous across the cell boundary...
        let y = (0..60).find(|&y| s.get(27, y) == BLACK).expect("stroke");
        assert_eq!(s.get(28, y), BLACK);
        // ...and the corner's vertical stroke lines up with the bar below it.
        let x = (0..28).find(|&x| s.get(x, 59) == BLACK).expect("stroke");
        assert_eq!(s.get(x, 60), BLACK);
    }

    #[test]
    fn inverse_fills_the_cell() {
        let mut t = TextRenderer::new(14);
        let mut s = MemSurface::new();
        t.draw(&mut s, 0, 0, " ", Style { inverse: true, ..Default::default() }, false);
        assert_eq!(s.get(0, 0), BLACK);
        assert_eq!(s.get(t.cell_w() - 1, t.cell_h() - 1), BLACK);
        assert_eq!(s.get(t.cell_w(), 0), WHITE);
    }
}
