//! Wire protocol between the host daemon and the tablet.
//!
//! Frame: u32 LE payload length, u8 kind, u8 flags, u16 reserved, payload.
//! Kind b'J' is a UTF-8 JSON message. Kind b'B' (binary blob) is reserved
//! for images and ink and is skipped for now.

use serde::{Deserialize, Serialize};
use std::io::{self, Read, Write};

pub const PROTO_VERSION: u32 = 1;
pub const KIND_JSON: u8 = b'J';
/// Largest frame accepted; anything bigger means the stream is corrupt.
pub const MAX_FRAME: u32 = 16 * 1024 * 1024;

/// A run of text in one style. Each character occupies one cell.
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct Run {
    pub s: String,
    /// Bold.
    #[serde(default)]
    pub b: bool,
    /// Inverse: white on black.
    #[serde(default)]
    pub inv: bool,
    /// Underline.
    #[serde(default)]
    pub u: bool,
    /// Prose: drawn in the proportional font, each character as wide as
    /// the `prose` table in `hello` says, instead of one cell each.
    #[serde(default)]
    pub p: bool,
}

/// A block on a page, positioned on the cell grid of the content area.
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(tag = "k", rename_all = "snake_case")]
pub enum Block {
    /// Lines of text starting at (col, row); one inner list of runs per line.
    Text { col: i32, row: i32, lines: Vec<Vec<Run>> },
    /// A horizontal rule across the content width, centred in `row`.
    Rule { row: i32 },
    /// One row of a picture.
    Bits {
        row: i32,
        #[serde(flatten)]
        bits: Bits,
    },
}

/// A strip of a picture, one row tall and `w` pixels wide, starting `x`
/// pixels from the left edge of the grid. `data` is base64 of cell_h lines.
/// At depth 1 a line is ceil(w / 8) bytes, most significant bit first, and
/// a set bit is black. At depth 4 a line is ceil(w / 2) bytes, high nibble
/// first, and a pixel is a grey level from 0 (black) to 15 (white).
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct Bits {
    pub x: i32,
    pub w: i32,
    pub data: String,
    #[serde(default = "one")]
    pub depth: u8,
}

fn one() -> u8 {
    1
}

impl Bits {
    /// Grey levels need the slow 16-level refresh; black and white does not.
    pub fn is_grey(&self) -> bool {
        self.depth == 4
    }
}

/// Decode standard base64; padding and anything that is not base64 is skipped.
pub fn base64(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    let (mut acc, mut bits) = (0u32, 0);
    for c in text.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => continue,
        };
        acc = (acc << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    out
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum PageWaveform {
    /// 1-bit text, DU waveform: no flash, ~325 ms.
    #[default]
    Du,
    /// 1-bit text, A2 waveform: ~150 ms.
    A2,
    /// Anti-aliased text, GC16 waveform: ~865 ms.
    Gc16,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum HostMsg {
    Hello { proto: u32 },
    /// Change the text size. The tablet answers with a fresh `hello`
    /// carrying the new grid; pages sent before that are laid out wrong.
    Config { cell_w: i32 },
    Page {
        id: u32,
        /// Left and right halves of the status bar.
        #[serde(default)]
        status_left: String,
        #[serde(default)]
        status_right: String,
        blocks: Vec<Block>,
        #[serde(default)]
        wf: PageWaveform,
        /// Flash the whole screen with GC16 to clear ghosting. The text is
        /// still drawn for `wf` (1-bit for DU/A2).
        #[serde(default)]
        full: bool,
    },
    /// Redraw some rows of the page that is already on screen, and
    /// optionally the status bar. Only those areas are refreshed.
    Patch {
        id: u32,
        rows: Vec<PatchRow>,
        #[serde(default)]
        status: Option<(String, String)>,
        #[serde(default)]
        wf: PageWaveform,
    },
    /// The panel at the bottom of the screen: soft keys, and above them
    /// (when a prompt is open) some text. It covers the content grid from
    /// `top_row` down and stays there across page turns until replaced.
    /// `top_row` equal to the grid's row count removes it. No ack is sent.
    Panel {
        top_row: i32,
        #[serde(default)]
        blocks: Vec<Block>,
        #[serde(default)]
        keys: Vec<SoftKey>,
        /// A writing area for the pen, if the panel has one.
        #[serde(default)]
        ink: Option<InkArea>,
        /// Show the handwriting reference card in place of the page, in
        /// the whole area above the panel.
        #[serde(default)]
        card: bool,
    },
    /// Redraw some text rows of the panel (the line being written, say)
    /// without touching its keys or the writing area. No ack is sent.
    PanelRows { rows: Vec<PatchRow> },
    /// Replace these keys of the panel (matched by id) and draw only
    /// them: a selection moved. No ack is sent.
    PanelKeys { keys: Vec<SoftKey> },
    /// Act on the drawing held by the tablet. `fetch` is answered with
    /// `strokes`; `undo` and `clear` with `ink`.
    Ink { op: InkOp },
    /// The last handwritten stroke was meant to be `name`: remember it as
    /// another way of drawing that. Answered with `learned`.
    Learn { name: String },
    /// The answer to the tablet's `awake`: the link survived the sleep.
    Ack,
    Bye {
        #[serde(default)]
        reason: String,
    },
}

/// A writing area on the content grid, `h` rows tall and full width.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
pub struct InkArea {
    pub row: i32,
    pub h: i32,
    pub mode: InkMode,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InkMode {
    /// Each stroke is recognised as a character, reported and erased.
    Graffiti,
    /// Strokes stay: a drawing, kept until cleared.
    Draw,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InkOp {
    Undo,
    Clear,
    Fetch,
}

/// A touch target, positioned on the content grid like a block.
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct SoftKey {
    pub id: String,
    pub label: String,
    pub col: i32,
    pub row: i32,
    pub w: i32,
    pub h: i32,
    /// Label starts at the left edge (list entries) instead of being centred.
    #[serde(default)]
    pub left: bool,
    /// A second, smaller line under the label. With it the key is a list
    /// entry set in the prose font: label bold on top, this beneath; each
    /// is cut to fit by the tablet.
    #[serde(default)]
    pub sub: Option<String>,
    /// A picture drawn in place of the label: "pen" or "strokes". A name
    /// this renderer does not know falls back to the label.
    #[serde(default)]
    pub icon: Option<String>,
    /// The one of a set that is in force: drawn inverted.
    #[serde(default)]
    pub on: bool,
}

/// New contents for one row of the content grid: runs of text, a rule, a
/// strip of a picture, or (with none) blank.
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct PatchRow {
    pub row: i32,
    #[serde(default)]
    pub line: Vec<Run>,
    #[serde(default)]
    pub rule: bool,
    #[serde(default)]
    pub bits: Option<Bits>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum TabletMsg<'a> {
    Hello {
        proto: u32,
        version: &'a str,
        screen_w: i32,
        screen_h: i32,
        cell_w: i32,
        cell_h: i32,
        cols: i32,
        rows: i32,
        /// The OS release (IMG_VERSION in /etc/os-release), "" if unknown.
        os: &'a str,
        /// The characters the font has: start0, end0, start1, end1, ...
        glyphs: &'a [u32],
        /// The prose font: cp0, advance0, cp1, advance1, ... in pixels.
        prose: &'a [u32],
        /// Pixels a bold prose character is wider by.
        prose_bold: i32,
        /// Bits per pixel of the deepest picture strips understood (4: sixteen greys).
        grey: u8,
    },
    /// Sent at start and every minute.
    Status { battery: u8, charging: bool },
    /// A hardware button was pressed and released.
    Key { key: &'a str },
    /// A soft key was tapped (finger or pen); `key` is its id.
    Tap { key: &'a str },
    /// A handwritten stroke was read: a character, or "space", "back",
    /// "shift", "tap", or "?" when it matched nothing.
    Glyph { name: &'a str },
    /// Answer to `learn`: whether the stroke was stored.
    Learned { name: &'a str, ok: bool },
    /// The drawing changed; it now has this many strokes.
    Ink { strokes: usize },
    /// The drawing, in answer to `fetch`: the writing area's size and each
    /// stroke as x0,y0,x1,y1,... relative to its top-left corner.
    Strokes { w: i32, h: i32, strokes: &'a [Vec<i32>] },
    /// A page was drawn; `ms` is request-to-refresh-complete.
    Ack { id: u32, draw_ms: u32, refresh_ms: u32 },
    Log { msg: String },
    /// The tablet has woken from sleep. A host that hears it answers `ack`.
    Awake,
    Bye { reason: &'a str },
}

pub fn write_json<W: Write, T: Serialize>(w: &mut W, msg: &T) -> io::Result<()> {
    let payload = serde_json::to_vec(msg).map_err(io::Error::other)?;
    let mut head = [0u8; 8];
    head[..4].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    head[4] = KIND_JSON;
    w.write_all(&head)?;
    w.write_all(&payload)?;
    w.flush()
}

/// Read one frame. Returns `Ok(None)` on a clean end of stream.
pub fn read_frame<R: Read>(r: &mut R) -> io::Result<Option<(u8, Vec<u8>)>> {
    let mut head = [0u8; 8];
    match r.read_exact(&mut head) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_le_bytes([head[0], head[1], head[2], head[3]]);
    if len > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidData, format!("frame of {len} bytes")));
    }
    let mut payload = vec![0u8; len as usize];
    r.read_exact(&mut payload)?;
    Ok(Some((head[4], payload)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_round_trip() {
        let mut buf = Vec::new();
        write_json(&mut buf, &TabletMsg::Key { key: "left" }).unwrap();
        assert_eq!(&buf[..8], &[24, 0, 0, 0, b'J', 0, 0, 0]);
        let (kind, payload) = read_frame(&mut &buf[..]).unwrap().unwrap();
        assert_eq!(kind, KIND_JSON);
        assert_eq!(payload, br#"{"t":"key","key":"left"}"#);
        assert!(read_frame(&mut &buf[..0]).unwrap().is_none());
    }

    #[test]
    fn parses_page() {
        let json = r#"{"t":"page","id":3,"status_left":"a","blocks":[
            {"k":"text","col":0,"row":1,"lines":[[{"s":"hi","b":true},{"s":" there"}]]},
            {"k":"rule","row":2}],"wf":"gc16"}"#;
        let HostMsg::Page { id, blocks, wf, full, status_right, .. } = serde_json::from_str(json).unwrap() else {
            panic!("not a page")
        };
        assert_eq!((id, wf, full, status_right.as_str()), (3, PageWaveform::Gc16, false, ""));
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[1], Block::Rule { row: 2 });
    }

    #[test]
    fn parses_patch() {
        let json = r#"{"t":"patch","id":9,"rows":[{"row":4,"line":[{"s":"x"}]},{"row":5},{"row":6,"rule":true}],
            "status":["left","right"],"wf":"a2"}"#;
        let HostMsg::Patch { id, rows, status, wf } = serde_json::from_str(json).unwrap() else { panic!("not a patch") };
        assert_eq!((id, wf), (9, PageWaveform::A2));
        assert_eq!(status, Some(("left".into(), "right".into())));
        assert_eq!(rows[1], PatchRow { row: 5, line: vec![], rule: false, bits: None });
        assert!(rows[2].rule);
        let json = r#"{"t":"patch","id":9,"rows":[{"row":4,"bits":{"x":3,"w":16,"data":"/wA="}}]}"#;
        let HostMsg::Patch { rows, .. } = serde_json::from_str(json).unwrap() else { panic!() };
        assert_eq!(rows[0].bits, Some(Bits { x: 3, w: 16, data: "/wA=".into(), depth: 1 }));
        let json = r#"{"t":"page","id":1,"blocks":[{"k":"bits","row":2,"x":0,"w":8,"data":"gA=="}]}"#;
        let HostMsg::Page { blocks, .. } = serde_json::from_str(json).unwrap() else { panic!() };
        assert_eq!(blocks[0], Block::Bits { row: 2, bits: Bits { x: 0, w: 8, data: "gA==".into(), depth: 1 } });
        let json = r#"{"t":"patch","id":9,"rows":[{"row":4,"bits":{"x":0,"w":2,"data":"8A==","depth":4}}]}"#;
        let HostMsg::Patch { rows, .. } = serde_json::from_str(json).unwrap() else { panic!() };
        assert!(rows[0].bits.as_ref().unwrap().is_grey());
        assert_eq!(base64("/wA="), vec![0xff, 0x00]);
        assert_eq!(base64("aGVsbG8="), b"hello");
    }
}
