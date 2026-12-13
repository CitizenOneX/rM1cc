//! Page geometry and drawing: a status bar on top, then a grid of text cells.

use crate::device::{SCREEN_H, SCREEN_W};
use crate::fb::{Rect, Surface, BLACK, WHITE};
use crate::proto::Block;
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

pub fn draw_blocks<S: Surface>(s: &mut S, t: &mut TextRenderer, blocks: &[Block], antialias: bool) {
    let g = Grid::for_renderer(t);
    s.fill(g.content_rect(), WHITE);
    for block in blocks {
        match block {
            Block::Text { col, row, lines } => {
                for (i, line) in lines.iter().enumerate() {
                    let r = row + i as i32;
                    if !(0..g.rows).contains(&r) {
                        continue;
                    }
                    let mut c = *col;
                    for run in line {
                        let room = (g.cols - c).max(0) as usize;
                        if room == 0 {
                            break;
                        }
                        let text = truncate(&run.s, room);
                        let style = Style { bold: run.b, inverse: run.inv, underline: run.u };
                        c += t.draw(s, g.margin_x + c * g.cell_w, g.content_top + r * g.cell_h, &text, style, antialias);
                    }
                }
            }
            Block::Rule { row } => {
                if (0..g.rows).contains(row) {
                    let thick = (g.cell_w / 9).max(2);
                    let y = g.content_top + row * g.cell_h + (g.cell_h - thick) / 2;
                    s.fill(Rect::new(g.margin_x, y, g.cols * g.cell_w, thick), BLACK);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
