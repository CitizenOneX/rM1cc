// Wire protocol between the host and the tablet. Mirrors tablet/src/proto.rs.
//
// Frame: u32 LE payload length, u8 kind, u8 flags, u16 reserved, payload.
// Kind 'J' is a UTF-8 JSON message.

export const PROTO_VERSION = 1;
const KIND_JSON = 0x4a;
const MAX_FRAME = 16 * 1024 * 1024;

/** A run of text in one style. Each code point occupies one cell. */
/** `p`: prose, drawn in the proportional font (widths from the tablet's `hello`), not one cell per character. */
export type Run = { s: string; b?: boolean; inv?: boolean; u?: boolean; p?: boolean };
export type Line = Run[];

export type Block =
  | { k: "text"; col: number; row: number; lines: Line[] }
  | { k: "rule"; row: number }
  /** One row of a picture: see `Bits`. */
  | ({ k: "bits"; row: number } & Bits);

/**
 * A strip of a picture, one row tall and `w` pixels wide, starting `x`
 * pixels from the left edge of the grid. `data` is base64 of cell_h lines.
 * Without `depth` a line is ceil(w / 8) bytes, most significant bit first,
 * and a set bit is black. With `depth: 4` (only for a tablet whose hello
 * says `grey: 4`) a line is ceil(w / 2) bytes, high nibble first, and a
 * pixel is a grey level from 0 (black) to 15 (white).
 */
export type Bits = { x: number; w: number; data: string; depth?: 4 };

export type PageWaveform = "du" | "a2" | "gc16";

export type HostMsg =
  | { t: "hello"; proto: number }
  /** Change the text size; the tablet answers with a new hello carrying the new grid. */
  | { t: "config"; cell_w: number }
  | {
      t: "page";
      id: number;
      status_left?: string;
      status_right?: string;
      blocks: Block[];
      wf?: PageWaveform;
      full?: boolean;
    }
  /** Redraw some rows of the page on screen, and optionally the status bar. */
  | { t: "patch"; id: number; rows: PatchRow[]; status?: [string, string]; wf?: PageWaveform }
  /**
   * The bottom panel: soft keys and, for a prompt, text above them. Covers
   * the grid from top_row down until replaced; top_row = grid rows removes it.
   */
  | { t: "panel"; top_row: number; blocks: Block[]; keys: SoftKey[]; ink?: InkArea; card?: boolean }
  /** Redraw some text rows of the panel without touching its keys or writing area. */
  | { t: "panel_rows"; rows: PatchRow[] }
  /** Draw these keys of the panel again (matched by id), and nothing else: a selection moved. */
  | { t: "panel_keys"; keys: SoftKey[] }
  /** Act on the drawing the tablet holds; `fetch` is answered with `strokes`. */
  | { t: "ink"; op: "undo" | "clear" | "fetch" }
  /** The last handwritten stroke was meant to be `name`: remember it. Answered with `learned`. */
  | { t: "learn"; name: string }
  /** The answer to the tablet's `awake`: the link survived the sleep. */
  | { t: "ack" }
  | { t: "bye"; reason?: string };

/** A writing area, `h` rows tall and full width: strokes are read as characters, or kept as a drawing. */
export type InkArea = { row: number; h: number; mode: "graffiti" | "draw" };

/** A touch target on the content grid. */
/**
 * `left`: the label starts at the left edge (list entries) instead of being centred.
 * `sub`: a second, smaller line; the key is then a list entry in the prose font, and the tablet cuts both lines to fit.
 */
/** `icon`: a picture the tablet draws in place of the label: "pen" (free writing and drawing), "strokes" (a pen with a letter stroke: one character per stroke), "backspace", "shift". */
export type SoftKey = { id: string; label: string; col: number; row: number; w: number; h: number; left?: boolean; sub?: string; icon?: string; on?: boolean };

/** New contents for one row: runs, a rule, a strip of a picture, or (with none) blank. */
export type PatchRow = { row: number; line?: Line; rule?: boolean; bits?: Bits };

export type TabletMsg =
  | {
      t: "hello";
      proto: number;
      version: string;
      screen_w: number;
      screen_h: number;
      cell_w: number;
      cell_h: number;
      cols: number;
      rows: number;
      /** The tablet's OS release (IMG_VERSION), or "" if unknown. */
      os?: string;
      /** Characters the font has: start0, end0, start1, end1, ... (inclusive). */
      glyphs?: number[];
      /** The prose font: cp0, advance0, cp1, advance1, ... in pixels. */
      prose?: number[];
      /** Pixels a bold prose character is wider by. */
      prose_bold?: number;
      /** Bits per pixel of the deepest picture strips it understands (4: sixteen greys). */
      grey?: number;
    }
  /** Sent at start and every minute. */
  | { t: "status"; battery: number; charging: boolean }
  | { t: "key"; key: "left" | "right" | "home" }
  /** A soft key was tapped. */
  | { t: "tap"; key: string }
  /** A handwritten stroke: a character, "space", "back", "shift", "tap", or "?" (not recognised). */
  | { t: "glyph"; name: string }
  /** The drawing now has this many strokes. */
  | { t: "learned"; name: string; ok: boolean }
  | { t: "ink"; strokes: number }
  /** The drawing: each stroke is x0,y0,x1,y1,... within a w x h area. */
  | { t: "strokes"; w: number; h: number; strokes: number[][] }
  | { t: "ack"; id: number; draw_ms: number; refresh_ms: number }
  | { t: "log"; msg: string }
  /** The tablet has woken from sleep; answer `ack`. */
  | { t: "awake" }
  | { t: "bye"; reason: string };

export function encodeFrame(msg: HostMsg): Buffer {
  const payload = Buffer.from(JSON.stringify(msg), "utf8");
  const head = Buffer.alloc(8);
  head.writeUInt32LE(payload.length, 0);
  head[4] = KIND_JSON;
  return Buffer.concat([head, payload]);
}

/** Incremental frame parser: feed it chunks, get whole messages back. */
export class FrameDecoder {
  #buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): TabletMsg[] {
    this.#buf = this.#buf.length === 0 ? chunk : Buffer.concat([this.#buf, chunk]);
    const out: TabletMsg[] = [];
    while (this.#buf.length >= 8) {
      const len = this.#buf.readUInt32LE(0);
      if (len > MAX_FRAME) throw new Error(`corrupt stream: frame of ${len} bytes`);
      if (this.#buf.length < 8 + len) break;
      const kind = this.#buf[4];
      const payload = this.#buf.subarray(8, 8 + len);
      this.#buf = this.#buf.subarray(8 + len);
      if (kind === KIND_JSON) out.push(JSON.parse(payload.toString("utf8")) as TabletMsg);
    }
    return out;
  }
}
