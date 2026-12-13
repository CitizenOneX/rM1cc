//! The handwriting reference card: every stroke the recogniser knows,
//! drawn from the same templates it matches against, so the card can
//! never disagree with the recogniser.

use crate::fb::{Rect, Surface, BLACK};
use crate::graffiti::Recogniser;
use crate::ink;
use crate::text::{Style, TextRenderer};

const COLUMNS: i32 = 9;

fn label(name: &str) -> &str {
    match name {
        "back" => "bksp",
        other => other,
    }
}

/// Draw the card into `area`. A square marks where each stroke starts.
pub fn draw_card<S: Surface>(s: &mut S, t: &mut TextRenderer, r: &Recogniser, area: Rect) {
    // One entry per name: the first way of drawing it.
    let mut shown: Vec<&crate::graffiti::Template> = Vec::new();
    for template in &r.templates {
        if !shown.iter().any(|x| x.name == template.name) {
            shown.push(template);
        }
    }
    let rows = (shown.len() as i32 + COLUMNS - 1) / COLUMNS;
    let (cell_w, cell_h) = (area.w / COLUMNS, area.h / rows.max(1));
    let label_h = t.cell_h();
    let size = (cell_w - 44).min(cell_h - label_h - 28).max(20) as f32;
    for (i, template) in shown.iter().enumerate() {
        let cell = Rect::new(area.x + (i as i32 % COLUMNS) * cell_w, area.y + (i as i32 / COLUMNS) * cell_h, cell_w, cell_h);
        let (mut x0, mut y0, mut x1, mut y1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
        for p in &template.path {
            x0 = x0.min(p.0);
            y0 = y0.min(p.1);
            x1 = x1.max(p.0);
            y1 = y1.max(p.1);
        }
        let scale = size / (x1 - x0).max(y1 - y0).max(0.01);
        let ox = cell.x as f32 + (cell_w as f32 - (x1 - x0) * scale) / 2.0;
        let oy = cell.y as f32 + 14.0 + (size - (y1 - y0) * scale) / 2.0;
        let points: Vec<(i32, i32)> =
            template.path.iter().map(|p| ((ox + (p.0 - x0) * scale) as i32, (oy + (p.1 - y0) * scale) as i32)).collect();
        ink::draw_stroke(s, &points, cell);
        let (sx, sy) = points[0];
        s.fill(Rect::new(sx - 8, sy - 8, 17, 17), BLACK);
        let text = label(template.name);
        let cells = text.chars().count() as i32;
        let style = Style { bold: true, inverse: false, underline: false };
        t.draw(s, cell.x + (cell_w - cells * t.cell_w()) / 2, cell.y + cell_h - label_h - 6, text, style, false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device::{SCREEN_H, SCREEN_W};
    use crate::fb::{MemSurface, WHITE};

    #[test]
    fn the_card_stays_inside_its_area() {
        let mut t = TextRenderer::new(28);
        let mut s = MemSurface::new();
        let area = Rect::new(30, 110, 1344, 960);
        draw_card(&mut s, &mut t, &Recogniser::builtin(), area);
        let mut black = 0;
        for y in 0..SCREEN_H {
            for x in 0..SCREEN_W {
                if s.get(x, y) != WHITE {
                    black += 1;
                    assert!(x >= area.x && x < area.x + area.w && y >= area.y && y < area.y + area.h, "ink at {x},{y}");
                }
            }
        }
        assert!(black > 20_000);
    }
}
