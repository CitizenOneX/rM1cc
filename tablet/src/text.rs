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
/// The proportional font for prose. It has one weight; bold is the regular
/// drawn several times, a pixel apart.
static PROSE: &[u8] = include_bytes!("../assets/fonts/PatrickHand-Regular.ttf");
/// Extra pixels of width a bold prose glyph is smeared over (and advances by).
pub const PROSE_BOLD_EXTRA: i32 = 2;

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
    prose: Font,
    prose_px: f32,
    prose_baseline: i32,
    /// Baseline for fixed-width text in a row of the page (see `in_row`).
    row_baseline: i32,
    in_row: bool,
    prose_cache: HashMap<(char, bool), (Metrics, Vec<u8>)>,
    /// A smaller prose size for secondary lines: its pixel size, row height and baseline.
    small_px: f32,
    small_h: i32,
    small_baseline: i32,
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
        // Prose is sized so its lower-case letters are as tall as the
        // fixed-width ones, then shrunk if need be until its tallest and
        // deepest letters fit in a row: rows are redrawn one at a time, and
        // ink that strayed into a neighbour would be wiped with it.
        let prose = load(PROSE);
        let x_height = |f: &Font, px: f32| f.metrics('x', px).height as f32;
        let mut prose_px = (100.0 * x_height(&regular, font_px) / x_height(&prose, 100.0)).round();
        let extent = |px: f32| {
            let (mut top, mut bottom) = (0, 0);
            for ch in "bdfhklQgjpqy()[]{}|/".chars() {
                let m = prose.metrics(ch, px);
                top = top.max(m.ymin + m.height as i32);
                bottom = bottom.min(m.ymin);
            }
            (top, bottom)
        };
        while prose_px > 8.0 && extent(prose_px).0 - extent(prose_px).1 > cell_h {
            prose_px -= 1.0;
        }
        let (top, bottom) = extent(prose_px);
        // Prose letters are centred in the row by their ink. Fixed-width
        // text in the same row (code within a sentence, list numbers) is
        // moved onto that baseline, as long as its own letters still fit.
        let prose_baseline = (cell_h - (top - bottom)) / 2 + top;
        let (mut mono_top, mut mono_bottom) = (0, 0);
        for ch in "bdfhklgjpqy()[]{}|/".chars() {
            let m = regular.metrics(ch, font_px);
            mono_top = mono_top.max(m.ymin + m.height as i32);
            mono_bottom = mono_bottom.min(m.ymin);
        }
        let row_baseline = if mono_top <= prose_baseline && prose_baseline - mono_bottom <= cell_h { prose_baseline } else { baseline };
        // The small size: two thirds of a row.
        let small_h = cell_h * 2 / 3;
        let mut small_px = (prose_px * 2.0 / 3.0).round();
        while small_px > 6.0 && extent(small_px).0 - extent(small_px).1 > small_h {
            small_px -= 1.0;
        }
        let (small_top, small_bottom) = extent(small_px);
        let small_baseline = (small_h - (small_top - small_bottom)) / 2 + small_top;
        TextRenderer {
            small_px,
            small_h,
            small_baseline,
            regular,
            bold,
            cell_w,
            cell_h,
            font_px,
            baseline,
            cache: HashMap::new(),
            prose,
            prose_px,
            prose_baseline,
            row_baseline,
            in_row: false,
            prose_cache: HashMap::new(),
        }
    }

    /// While set, fixed-width text is drawn on the baseline prose uses, so
    /// the two line up within a row. Elsewhere (the status bar, keys) it
    /// stays centred in its cell.
    pub fn set_in_row(&mut self, in_row: bool) {
        self.in_row = in_row;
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

    /// How far a prose character moves the pen, in pixels; None if the
    /// prose font lacks it (it is then drawn fixed-width, one cell wide).
    pub fn prose_advance(&self, ch: char) -> Option<i32> {
        (self.prose.lookup_glyph_index(ch) != 0).then(|| self.prose.metrics(ch, self.prose_px).advance_width.round() as i32)
    }

    /// Every character the prose font has with its advance: cp0, adv0, cp1,
    /// adv1, ... in ascending order. The host wraps prose with these.
    pub fn prose_advances(&self) -> Vec<u32> {
        let mut cps: Vec<char> = self.prose.chars().keys().copied().collect();
        cps.sort_unstable();
        cps.into_iter().flat_map(|c| [c as u32, self.prose_advance(c).unwrap_or(0).max(0) as u32]).collect()
    }

    /// Draw `text` in the prose font from pixel (x, y), y being the top of
    /// its row, stopping before `max_x`. Always pure black and white.
    /// Returns how far the pen moved. Must agree with the host's measuring:
    /// marks do not advance, bold adds PROSE_BOLD_EXTRA per character, and
    /// characters the font lacks take one fixed-width cell.
    pub fn draw_prose<S: Surface>(&mut self, s: &mut S, x: i32, y: i32, text: &str, style: Style, max_x: i32) -> i32 {
        self.draw_prose_sized(s, x, y, text, style, max_x, false)
    }

    /// Height of a row of small prose.
    pub fn small_h(&self) -> i32 {
        self.small_h
    }

    /// How far a prose character moves the pen at the normal or the small
    /// size. A character the font lacks takes a cell at the normal size
    /// and is left out at the small one.
    fn advance_sized(&self, ch: char, bold: bool, small: bool) -> i32 {
        if is_mark(ch) {
            return 0;
        }
        let extra = if bold { PROSE_BOLD_EXTRA } else { 0 };
        if self.prose.lookup_glyph_index(ch) == 0 {
            return if small { 0 } else { self.cell_w };
        }
        let px = if small { self.small_px } else { self.prose_px };
        self.prose.metrics(ch, px).advance_width.round() as i32 + extra
    }

    /// `text` cut to fit `room` pixels, ending in an ellipsis if anything was cut.
    pub fn fit_prose(&self, text: &str, bold: bool, small: bool, room: i32) -> String {
        let width = |t: &str| t.chars().map(|c| self.advance_sized(c, bold, small)).sum::<i32>();
        if width(text) <= room {
            return text.to_string();
        }
        let dots = self.advance_sized('.', bold, small) * 3;
        let mut out = String::new();
        let mut used = 0;
        for ch in text.chars() {
            let adv = self.advance_sized(ch, bold, small);
            if used + adv + dots > room {
                break;
            }
            out.push(ch);
            used += adv;
        }
        format!("{}...", out.trim_end())
    }

    /// `draw_prose`, at the normal size or (`small`) the smaller one, whose
    /// rows are `small_h` tall.
    pub fn draw_prose_sized<S: Surface>(&mut self, s: &mut S, x: i32, y: i32, text: &str, style: Style, max_x: i32, small: bool) -> i32 {
        let fg = if style.inverse { WHITE } else { BLACK };
        let extra = if style.bold { PROSE_BOLD_EXTRA } else { 0 };
        let cell_w = self.cell_w;
        let (cell_h, px, base) = if small { (self.small_h, self.small_px, self.small_baseline) } else { (self.cell_h, self.prose_px, self.prose_baseline) };
        let mut pen = x;
        // Width of the letter just drawn, for placing a mark over it.
        let mut last_adv = cell_w;
        for ch in text.chars() {
            let mark = is_mark(ch);
            let Some(adv) = (self.prose.lookup_glyph_index(ch) != 0).then(|| self.prose.metrics(ch, px).advance_width.round() as i32) else {
                if small {
                    continue; // left out: see advance_sized
                }
                // Not in the prose font: the fixed-width one draws it.
                if mark {
                    // Centred over the letter before, which ends at the pen.
                    // (The fixed-width font draws a mark over the cell to
                    // the left of where it is asked to put it.)
                    let only_mark = Style { inverse: false, underline: false, ..style };
                    self.draw(s, pen - (cell_w + last_adv) / 2, y, &format!(" {ch}"), only_mark, false);
                    continue;
                }
                if pen + cell_w > max_x {
                    break;
                }
                let mut buf = [0u8; 4];
                self.draw(s, pen, y, ch.encode_utf8(&mut buf), style, false);
                pen += cell_w;
                last_adv = cell_w;
                continue;
            };
            let adv = if mark { 0 } else { adv + extra };
            if pen + adv > max_x {
                break;
            }
            if style.inverse && adv > 0 {
                s.fill(Rect::new(pen, y, adv, cell_h), BLACK);
            }
            if ch != ' ' {
                let (m, bitmap) = self.prose_cache.entry((ch, small)).or_insert_with(|| self.prose.rasterize(ch, px));
                let gx = pen + m.xmin;
                let gy = y + base - m.ymin - m.height as i32;
                for row in 0..m.height {
                    let py = gy + row as i32;
                    if py < y || py >= y + cell_h {
                        continue;
                    }
                    for c in 0..m.width {
                        if bitmap[row * m.width + c] >= 110 {
                            for dx in 0..=extra {
                                s.set(gx + c as i32 + dx, py, fg);
                            }
                        }
                    }
                }
            }
            if style.underline && adv > 0 {
                let t = (cell_w / 9).max(2);
                s.fill(Rect::new(pen, y + base + t + 1, adv, t), fg);
            }
            pen += adv;
            if !mark {
                last_adv = adv;
            }
        }
        pen - x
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
        let baseline = if self.in_row { self.row_baseline } else { self.baseline };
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
                let gy = y + baseline - m.ymin - m.height as i32;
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
                s.fill(Rect::new(cx, y + baseline + t + 1, cell_w, t), fg);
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
    fn prose_fits_its_row_and_advances_as_reported() {
        for cell_w in [18, 28, 40] {
            let mut t = TextRenderer::new(cell_w);
            let mut s = MemSurface::new();
            let text = "Quick (jumpy) fox: 0O 1lI [ok] {y}|";
            let plain = Style::default();
            let moved = t.draw_prose(&mut s, 40, 200, text, plain, 1400);
            let sum: i32 = text.chars().map(|c| t.prose_advance(c).unwrap()).sum();
            assert_eq!(moved, sum);
            let bold = t.draw_prose(&mut s, 40, 200, text, Style { bold: true, ..plain }, 1400);
            assert_eq!(bold, sum + PROSE_BOLD_EXTRA * text.chars().count() as i32);
            // Nothing strays above or below the row.
            for x in 0..1404 {
                assert_eq!(s.get(x, 199), WHITE);
                assert_eq!(s.get(x, 200 + t.cell_h()), WHITE);
            }
            // Fixed-width text in a row sits on the prose baseline.
            let mut two = MemSurface::new();
            t.draw_prose(&mut two, 0, 100, "x", plain, 1400);
            t.set_in_row(true);
            t.draw(&mut two, 200, 100, "x", plain, false);
            t.set_in_row(false);
            let lowest = |s: &MemSurface, x0: i32| (100..100 + t.cell_h()).rev().find(|&y| (x0..x0 + 60).any(|x| s.get(x, y) == BLACK));
            let (p, m) = (lowest(&two, 0).unwrap(), lowest(&two, 200).unwrap());
            assert!((p - m).abs() <= 1, "prose x ends at {p}, fixed-width x at {m}");
            // A character the prose font lacks takes one cell; a mark, none.
            assert_eq!(t.prose_advance('─'), None);
            assert_eq!(t.draw_prose(&mut s, 40, 400, "─", plain, 1400), cell_w);
            assert_eq!(t.draw_prose(&mut s, 40, 400, "x\u{307}", plain, 1400), t.prose_advance('x').unwrap());
            // Stops at the edge instead of drawing past it.
            assert!(t.draw_prose(&mut s, 40, 600, text, plain, 100) <= 60);
            let table = t.prose_advances();
            assert!(table.len() > 200 && table.chunks(2).all(|p| p[1] < 200));
        }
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
