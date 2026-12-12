//! Monospaced text on a fixed cell grid.

use crate::fb::{Rect, Surface, BLACK, WHITE};
use fontdue::{Font, FontSettings, Metrics};
use std::collections::HashMap;

pub const CELL_W: i32 = 14;
pub const CELL_H: i32 = 30;
/// JetBrains Mono advances 0.6 em per glyph, so this size fills a cell exactly.
const FONT_PX: f32 = CELL_W as f32 / 0.6;

static REGULAR: &[u8] = include_bytes!("../assets/fonts/JetBrainsMono-Regular.ttf");
static BOLD: &[u8] = include_bytes!("../assets/fonts/JetBrainsMono-Bold.ttf");

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub struct Style {
    pub bold: bool,
    pub inverse: bool,
    pub underline: bool,
}

pub struct TextRenderer {
    regular: Font,
    bold: Font,
    /// Distance from the top of a cell to the text baseline.
    baseline: i32,
    cache: HashMap<(char, bool), (Metrics, Vec<u8>)>,
}

fn grey(level: u8) -> u16 {
    let v = level as u16;
    ((v >> 3) << 11) | ((v >> 2) << 5) | (v >> 3)
}

impl TextRenderer {
    pub fn new() -> Self {
        let load = |bytes: &[u8]| Font::from_bytes(bytes, FontSettings::default()).expect("bundled font");
        let regular = load(REGULAR);
        let bold = load(BOLD);
        let lm = regular.horizontal_line_metrics(FONT_PX).expect("line metrics");
        // Centre the ascent-to-descent span vertically in the cell.
        let span = lm.ascent - lm.descent;
        let baseline = ((CELL_H as f32 - span) / 2.0 + lm.ascent).round() as i32;
        TextRenderer { regular, bold, baseline, cache: HashMap::new() }
    }

    /// Draw `text` with its first cell's top-left corner at (x, y).
    /// `antialias` false gives pure black/white pixels for the DU and A2
    /// waveforms. Returns the number of cells drawn.
    pub fn draw<S: Surface>(&mut self, s: &mut S, x: i32, y: i32, text: &str, style: Style, antialias: bool) -> i32 {
        let (fg_is_white, bg) = if style.inverse { (true, BLACK) } else { (false, WHITE) };
        let mut col = 0;
        for ch in text.chars() {
            let cx = x + col * CELL_W;
            if style.inverse {
                s.fill(Rect::new(cx, y, CELL_W, CELL_H), bg);
            }
            if ch != ' ' {
                let (m, bitmap) = self.cache.entry((ch, style.bold)).or_insert_with(|| {
                    let font = if style.bold { &self.bold } else { &self.regular };
                    font.rasterize(ch, FONT_PX)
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
            if style.underline {
                let colour = if fg_is_white { WHITE } else { BLACK };
                s.fill(Rect::new(cx, y + self.baseline + 3, CELL_W, 2), colour);
            }
            col += 1;
        }
        col
    }
}

impl Default for TextRenderer {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fb::MemSurface;

    #[test]
    fn draws_ink_inside_the_cell_row() {
        let mut t = TextRenderer::new();
        let mut s = MemSurface::new();
        let n = t.draw(&mut s, 100, 200, "Hg|", Style::default(), false);
        assert_eq!(n, 3);
        let mut ink = 0;
        for y in 0..crate::device::SCREEN_H {
            for x in 0..crate::device::SCREEN_W {
                if s.get(x, y) != WHITE {
                    ink += 1;
                    assert!((200..200 + CELL_H).contains(&y), "ink outside the row at y={y}");
                    assert!((99..100 + 3 * CELL_W + 1).contains(&x), "ink outside the run at x={x}");
                    assert_eq!(s.get(x, y), BLACK, "1-bit mode must not produce greys");
                }
            }
        }
        assert!(ink > 100);
    }

    #[test]
    fn inverse_fills_the_cell() {
        let mut t = TextRenderer::new();
        let mut s = MemSurface::new();
        t.draw(&mut s, 0, 0, " ", Style { inverse: true, ..Default::default() }, false);
        assert_eq!(s.get(0, 0), BLACK);
        assert_eq!(s.get(CELL_W - 1, CELL_H - 1), BLACK);
        assert_eq!(s.get(CELL_W, 0), WHITE);
    }
}
