// Text the tablet's font can actually show.
//
// The tablet draws one character per cell, except combining marks (the dot
// in q̇), which it draws over the previous cell. So width is counted in
// "clusters": a character plus the marks that follow it.
//
// The font has no glyph for many characters Claude likes to use in maths:
// ẋ, subscript letters, and so on. Given the font's coverage (sent by the
// tablet when it connects), `tidy` rewrites those into something the font
// has: x + combining dot, "_i", and the like.

/** Combining marks: must match `is_mark` in tablet/src/text.rs. */
export function isMark(cp: number): boolean {
  return (
    (cp >= 0x300 && cp <= 0x36f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe20 && cp <= 0xfe2f)
  );
}

/** Split into cells' worth of text: each character with the marks that follow it. */
export function clusters(s: string): string[] {
  const out: string[] = [];
  for (const ch of s) {
    if (out.length > 0 && isMark(ch.codePointAt(0)!)) out[out.length - 1] += ch;
    else out.push(ch);
  }
  return out;
}

/** How many cells the text occupies on the tablet. */
export function cells(s: string): number {
  let n = 0;
  for (const ch of s) if (n === 0 || !isMark(ch.codePointAt(0)!)) n++;
  return n;
}

/** Characters the tablet draws itself, whatever the font has. */
const DRAWN = new Set([..."─│┌└┼▌"].map((c) => c.codePointAt(0)!));

const isSubscript = (cp: number) => (cp >= 0x2080 && cp <= 0x209c) || (cp >= 0x1d62 && cp <= 0x1d6a);
const isSuperscript = (cp: number) =>
  (cp >= 0x2070 && cp <= 0x207f) || (cp >= 0x1d2c && cp <= 0x1d61) || (cp >= 0x1d9b && cp <= 0x1dbf);

export class Coverage {
  #ranges: number[];

  /** `ranges` is start0, end0, start1, end1, ... (inclusive, ascending). */
  constructor(ranges: number[]) {
    this.#ranges = ranges;
  }

  has(cp: number): boolean {
    if (cp <= 0x20 || DRAWN.has(cp)) return true;
    let [lo, hi] = [0, this.#ranges.length / 2 - 1];
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cp < this.#ranges[2 * mid]!) hi = mid - 1;
      else if (cp > this.#ranges[2 * mid + 1]!) lo = mid + 1;
      else return true;
    }
    return false;
  }

  #all(s: string): boolean {
    for (const ch of s) if (!this.has(ch.codePointAt(0)!)) return false;
    return true;
  }

  /** Rewrite characters the font lacks into ones it has, where there is a sensible way. */
  tidy(text: string): string {
    let out = "";
    for (const ch of text.normalize("NFC")) {
      const cp = ch.codePointAt(0)!;
      if (this.has(cp)) {
        out += ch;
        continue;
      }
      // ẋ -> x + combining dot above
      const split = ch.normalize("NFD");
      if (split !== ch && this.#all(split)) {
        out += split;
        continue;
      }
      // ᵢ -> _i, ⁿ -> ^n, ℒ -> L, ﬁ -> fi
      const plain = ch.normalize("NFKD");
      if (plain !== ch && this.#all(plain)) {
        out += (isSubscript(cp) ? "_" : isSuperscript(cp) ? "^" : "") + plain;
        continue;
      }
      out += ch; // the tablet shows a box
    }
    return out;
  }
}

/**
 * How wide text comes out on the tablet. Fixed-width text is one cell per
 * character; prose (a run with `p`) is as wide as its letters, from the
 * table the tablet sends. This must agree with the tablet's drawing: marks
 * take no room, bold adds a fixed amount per character, and a character
 * the prose font lacks takes one cell.
 */
export class Measure {
  /** Width of a cell, in the units everything is measured in. */
  readonly cellW: number;
  /** True when prose has its own font; false when everything is on the cell grid. */
  readonly proportional: boolean;
  #adv: Map<number, number>;
  #bold: number;

  /** `prose` is cp0, advance0, cp1, advance1, ... in pixels. */
  constructor(cellW: number, prose: number[] = [], boldExtra = 0) {
    this.cellW = cellW;
    this.#adv = new Map();
    for (let i = 0; i + 1 < prose.length; i += 2) this.#adv.set(prose[i]!, prose[i + 1]!);
    this.proportional = this.#adv.size > 0;
    this.#bold = boldExtra;
  }

  /** Everything fixed-width, measured in cells. */
  static cells(): Measure {
    return new Measure(1);
  }

  /** Width of one cluster (a character with its marks). */
  cluster(cl: string, style: { b?: boolean; p?: boolean }): number {
    if (!style.p || !this.proportional) return this.cellW;
    let w = 0;
    for (const ch of cl) {
      const cp = ch.codePointAt(0)!;
      if (isMark(cp)) continue;
      const adv = this.#adv.get(cp);
      w += adv === undefined ? this.cellW : adv + (style.b ? this.#bold : 0);
    }
    return w;
  }

  text(s: string, style: { b?: boolean; p?: boolean }): number {
    let w = 0;
    for (const cl of clusters(s)) w += this.cluster(cl, style);
    return w;
  }
}
