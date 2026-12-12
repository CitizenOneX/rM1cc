//! The writing area: where the pen leaves ink. Geometry and drawing only;
//! the renderer owns the strokes.

use crate::fb::{Rect, Surface, BLACK};
use crate::page::Grid;
use crate::proto::{InkArea, InkMode};

/// Pen line thickness in pixels.
pub const PEN_W: i32 = 5;
const FRAME_W: i32 = 3;

/// Screen area of the writing box, frame included.
pub fn ink_rect(g: &Grid, a: &InkArea) -> Rect {
    Rect::new(g.margin_x, g.content_top + a.row * g.cell_h + 4, g.cols * g.cell_w, a.h * g.cell_h - 8)
}

/// Where ink may go: inside the frame.
pub fn ink_inner(g: &Grid, a: &InkArea) -> Rect {
    let r = ink_rect(g, a);
    Rect::new(r.x + FRAME_W, r.y + FRAME_W, r.w - 2 * FRAME_W, r.h - 2 * FRAME_W)
}

/// X of the line between the letters area (left two thirds) and digits.
pub fn divider_x(g: &Grid, a: &InkArea) -> i32 {
    let r = ink_rect(g, a);
    r.x + r.w * 2 / 3
}

/// The frame and, for handwriting, the letters/digits divider. Does not
/// clear the inside.
pub fn draw_frame<S: Surface>(s: &mut S, g: &Grid, a: &InkArea) {
    let r = ink_rect(g, a);
    s.fill(Rect::new(r.x, r.y, r.w, FRAME_W), BLACK);
    s.fill(Rect::new(r.x, r.y + r.h - FRAME_W, r.w, FRAME_W), BLACK);
    s.fill(Rect::new(r.x, r.y, FRAME_W, r.h), BLACK);
    s.fill(Rect::new(r.x + r.w - FRAME_W, r.y, FRAME_W, r.h), BLACK);
    if a.mode == InkMode::Graffiti {
        // Dashed, so it reads as a guide rather than a wall.
        let x = divider_x(g, a);
        let mut y = r.y;
        while y < r.y + r.h {
            s.fill(Rect::new(x, y, 2, 14.min(r.y + r.h - y)), BLACK);
            y += 28;
        }
    }
}

fn intersect(a: Rect, b: Rect) -> Option<Rect> {
    let (x0, y0) = (a.x.max(b.x), a.y.max(b.y));
    let (x1, y1) = ((a.x + a.w).min(b.x + b.w), (a.y + a.h).min(b.y + b.h));
    (x1 > x0 && y1 > y0).then(|| Rect::new(x0, y0, x1 - x0, y1 - y0))
}

/// Draw a pen segment, clipped to `clip`. Returns the area touched.
pub fn draw_segment<S: Surface>(s: &mut S, from: (i32, i32), to: (i32, i32), clip: Rect) -> Option<Rect> {
    let steps = (to.0 - from.0).abs().max((to.1 - from.1).abs()).max(1);
    let half = PEN_W / 2;
    for i in 0..=steps {
        let x = from.0 + (to.0 - from.0) * i / steps;
        let y = from.1 + (to.1 - from.1) * i / steps;
        if let Some(dab) = intersect(Rect::new(x - half, y - half, PEN_W, PEN_W), clip) {
            s.fill(dab, BLACK);
        }
    }
    let (x0, y0) = (from.0.min(to.0) - half, from.1.min(to.1) - half);
    let (x1, y1) = (from.0.max(to.0) + half + 1, from.1.max(to.1) + half + 1);
    intersect(Rect::new(x0, y0, x1 - x0, y1 - y0), clip)
}

/// Draw a whole stroke. Returns the area touched.
pub fn draw_stroke<S: Surface>(s: &mut S, points: &[(i32, i32)], clip: Rect) -> Option<Rect> {
    let mut area: Option<Rect> = None;
    for i in 0..points.len() {
        let r = draw_segment(s, points[i.saturating_sub(1)], points[i], clip);
        area = union(area, r);
    }
    area
}

pub fn union(a: Option<Rect>, b: Option<Rect>) -> Option<Rect> {
    match (a, b) {
        (Some(a), Some(b)) => {
            let (x0, y0) = (a.x.min(b.x), a.y.min(b.y));
            let (x1, y1) = ((a.x + a.w).max(b.x + b.w), (a.y + a.h).max(b.y + b.h));
            Some(Rect::new(x0, y0, x1 - x0, y1 - y0))
        }
        (a, b) => a.or(b),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device::{SCREEN_H, SCREEN_W};
    use crate::fb::{MemSurface, WHITE};

    #[test]
    fn ink_stays_inside_the_clip() {
        let g = Grid::new(28, 60);
        let a = InkArea { row: 18, h: 7, mode: InkMode::Graffiti };
        let inner = ink_inner(&g, &a);
        let mut s = MemSurface::new();
        // A stroke that starts inside and runs well outside.
        let touched = draw_stroke(&mut s, &[(inner.x + 50, inner.y + 50), (inner.x + 400, inner.y - 300), (-50, 5000)], inner).unwrap();
        let mut black = 0;
        for y in 0..SCREEN_H {
            for x in 0..SCREEN_W {
                if s.get(x, y) != WHITE {
                    black += 1;
                    assert!(x >= inner.x && x < inner.x + inner.w && y >= inner.y && y < inner.y + inner.h);
                    assert!(x >= touched.x && x < touched.x + touched.w && y >= touched.y && y < touched.y + touched.h);
                }
            }
        }
        assert!(black > 1000);
        assert_eq!(divider_x(&g, &a), g.margin_x + 48 * 28 * 2 / 3);
    }
}
