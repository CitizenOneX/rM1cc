//! Device constants and raw-coordinate mapping for the reMarkable 1.
//!
//! Screen coordinates are portrait pixels: x 0..1404 left to right,
//! y 0..1872 top to bottom, origin at the top-left with the buttons at the
//! bottom.

pub const SCREEN_W: i32 = 1404;
pub const SCREEN_H: i32 = 1872;

pub const FB_PATH: &str = "/dev/fb0";
pub const PEN_PATH: &str = "/dev/input/event0";
pub const KEYS_PATH: &str = "/dev/input/event1";
pub const TOUCH_PATH: &str = "/dev/input/event2";

/// Wacom digitizer raw ranges (measured with evtest on OS 3.29.1.0).
pub const PEN_RAW_X_MAX: i32 = 20967;
pub const PEN_RAW_Y_MAX: i32 = 15725;
pub const PEN_PRESSURE_MAX: i32 = 4095;

/// Capacitive touch raw ranges (measured with evtest on OS 3.29.1.0).
pub const TOUCH_RAW_X_MAX: i32 = 767;
pub const TOUCH_RAW_Y_MAX: i32 = 1023;

/// The digitizer is mounted landscape: raw X runs up the long edge and raw Y
/// across the short edge.
pub fn pen_to_screen(raw_x: i32, raw_y: i32) -> (i32, i32) {
    let x = raw_y * (SCREEN_W - 1) / PEN_RAW_Y_MAX;
    let y = (PEN_RAW_X_MAX - raw_x) * (SCREEN_H - 1) / PEN_RAW_X_MAX;
    (x, y)
}

/// The touch panel is mounted rotated 180 degrees relative to the screen.
pub fn touch_to_screen(raw_x: i32, raw_y: i32) -> (i32, i32) {
    let x = (TOUCH_RAW_X_MAX - raw_x) * (SCREEN_W - 1) / TOUCH_RAW_X_MAX;
    let y = (TOUCH_RAW_Y_MAX - raw_y) * (SCREEN_H - 1) / TOUCH_RAW_Y_MAX;
    (x, y)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pen_corners_map_to_screen_corners() {
        assert_eq!(pen_to_screen(PEN_RAW_X_MAX, 0), (0, 0));
        assert_eq!(pen_to_screen(0, PEN_RAW_Y_MAX), (SCREEN_W - 1, SCREEN_H - 1));
    }

    #[test]
    fn touch_corners_map_to_screen_corners() {
        assert_eq!(touch_to_screen(TOUCH_RAW_X_MAX, TOUCH_RAW_Y_MAX), (0, 0));
        assert_eq!(touch_to_screen(0, 0), (SCREEN_W - 1, SCREEN_H - 1));
    }
}
