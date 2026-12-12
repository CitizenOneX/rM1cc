//! Page geometry and drawing: a status bar on top, then a grid of text cells.

use crate::device::{SCREEN_H, SCREEN_W};
use crate::fb::{Rect, Surface, BLACK, WHITE};
use crate::proto::Block;
use crate::text::{Style, TextRenderer, CELL_H, CELL_W};

pub const STATUS_H: i32 = 50;
pub const CONTENT_TOP: i32 = STATUS_H + 12;
pub const COLS: i32 = 96;
pub const MARGIN_X: i32 = (SCREEN_W - COLS * CELL_W) / 2;
pub const ROWS: i32 = (SCREEN_H - CONTENT_TOP - 10) / CELL_H;

pub const STATUS_RECT: Rect = Rect::new(0, 0, SCREEN_W, STATUS_H);
pub const CONTENT_RECT: Rect = Rect::new(0, STATUS_H, SCREEN_W, SCREEN_H - STATUS_H);

fn truncate(s: &str, cells: usize) -> String {
    s.chars().take(cells).collect()
}

pub fn draw_status<S: Surface>(s: &mut S, t: &mut TextRenderer, left: &str, right: &str, antialias: bool) {
    s.fill(STATUS_RECT, BLACK);
    let style = Style { bold: true, inverse: true, underline: false };
    let y = (STATUS_H - CELL_H) / 2;
    let right = truncate(right, COLS as usize / 2);
    let right_cells = right.chars().count() as i32;
    let left = truncate(left, (COLS - right_cells - 2).max(0) as usize);
    t.draw(s, MARGIN_X, y, &left, style, antialias);
    t.draw(s, MARGIN_X + (COLS - right_cells) * CELL_W, y, &right, style, antialias);
}

pub fn draw_blocks<S: Surface>(s: &mut S, t: &mut TextRenderer, blocks: &[Block], antialias: bool) {
    s.fill(CONTENT_RECT, WHITE);
    for block in blocks {
        match block {
            Block::Text { col, row, lines } => {
                for (i, line) in lines.iter().enumerate() {
                    let r = row + i as i32;
                    if !(0..ROWS).contains(&r) {
                        continue;
                    }
                    let mut c = *col;
                    for run in line {
                        let room = (COLS - c).max(0) as usize;
                        if room == 0 {
                            break;
                        }
                        let text = truncate(&run.s, room);
                        let style = Style { bold: run.b, inverse: run.inv, underline: run.u };
                        c += t.draw(s, MARGIN_X + c * CELL_W, CONTENT_TOP + r * CELL_H, &text, style, antialias);
                    }
                }
            }
            Block::Rule { row } => {
                if (0..ROWS).contains(row) {
                    let y = CONTENT_TOP + row * CELL_H + CELL_H / 2 - 1;
                    s.fill(Rect::new(MARGIN_X, y, COLS * CELL_W, 2), BLACK);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grid_fits_the_screen() {
        assert_eq!(MARGIN_X, 30);
        assert!(CONTENT_TOP + ROWS * CELL_H <= SCREEN_H);
        assert!(ROWS >= 59);
    }
}
